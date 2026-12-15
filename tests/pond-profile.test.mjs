import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { emptyProfile, validateProfile } from "../pond_diary/pond-profile.mjs";
import { createHomeAssistantClient, pondReadings } from "../pond_diary/home-assistant.mjs";

const profileExample = () => ({
  schemaVersion: 1, volumeLitres: 12500, volumeEstimated: true,
  fish: [{ species: "Karp koi", count: 8, size: "20–35 cm" }, { species: "Karaś ozdobny", count: null, size: "" }],
  filtration: { details: "Filtr bębnowy + złoże biologiczne", pumpFlowLitresPerHour: 9000 },
  uv: { installed: true, wattage: 36 }, aeration: { installed: true, schedule: "Całodobowo" },
  notes: "Lilie wodne, półcień. Karmienie raz dziennie.",
  entities: { temperature: "sensor.pond_temperature", filtration: "switch.pond_filter", aeration: "fan.pond_aerator", uv: "switch.pond_uv" }
});

test("profile preserves optional unknown values, Polish text, and numeric types", () => {
  assert.deepEqual(validateProfile({}), emptyProfile());
  assert.deepEqual(validateProfile(profileExample()), profileExample());
  const p = profileExample();
  p.fish[0].species = "  Karp koi  ";
  p.entities.uv = "  switch.pond_uv  ";
  const normalized = validateProfile(p);
  assert.equal(normalized.fish[0].species, "Karp koi");
  assert.equal(normalized.entities.uv, "switch.pond_uv");
  assert.equal(validateProfile({ filtration: { pumpFlowLitresPerHour: 0 } }).filtration.pumpFlowLitresPerHour, 0);
});

test("invalid numbers, fish rows, booleans, and unsafe or wrong-domain mappings are rejected", () => {
  const invalid = [
    null, [], { schemaVersion: 2 }, { volumeLitres: 0 }, { volumeLitres: -5 }, { volumeLitres: "500" },
    { volumeLitres: Infinity }, { volumeLitres: NaN }, { volumeEstimated: "true" }, { notes: 1 }, { notes: "x".repeat(4001) },
    { fish: null }, { fish: {} }, { fish: [null] }, { fish: [{ species: "" }] }, { fish: [{ species: "Koi", count: 1.5 }] },
    { fish: [{ species: "Koi", count: 0 }] }, { fish: Array.from({ length: 51 }, () => ({ species: "Koi" })) },
    { filtration: [] }, { filtration: { pumpFlowLitresPerHour: -1 } }, { uv: { installed: "yes" } },
    { uv: { wattage: 0 } }, { aeration: { installed: 1 } }, { entities: [] },
    { entities: { temperature: "switch.temperature" } }, { entities: { temperature: "sensor.temp/../../secrets" } },
    { entities: { uv: "https://example.com" } }, { entities: { filtration: "script.pond" } },
    { entities: { uv: "switch.pond?token=value" } }
  ];
  for (const value of invalid) assert.throws(() => validateProfile(value), { status: 400 });
});

const rawEntity = (entity_id, state, attributes = {}) => ({
  entity_id, state, attributes,
  last_updated: "2026-12-15T08:30:00Z", last_reported: "2026-12-15T08:59:00Z"
});

test("HA client sends its credential only to the Core proxy and returns a limited selector response", async () => {
  let requests = 0;
  const source = await createHomeAssistantClient({ token: "test-supervisor-secret", fetch: async (url, options) => {
    requests++;
    assert.equal(url, "http://supervisor/core/api/states");
    assert.equal(options.headers.Authorization, "Bearer test-supervisor-secret");
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    return Response.json([
      rawEntity("sensor.pond_temperature", "18.4", { friendly_name: "Pond temperature", device_class: "temperature", unit_of_measurement: "°C", private_attribute: "not-for-the-browser" }),
      rawEntity("switch.pond_filter", "on"), rawEntity("fan.pond_aerator", "off"), rawEntity("switch.pond_uv", "unavailable"),
      rawEntity("sensor.pond_unknown", "unknown"), rawEntity("sensor.pond_power", "100", { unit_of_measurement: "W" }),
      rawEntity("sensor.pond_binary", "off"), rawEntity("camera.private", "idle"), null, {}
    ]);
  } }).entities();
  assert.equal(requests, 1);
  assert.equal(source.available, true);
  assert.equal(source.entities.length, 7);
  const temperature = source.entities.find(e => e.entityId === "sensor.pond_temperature");
  assert.deepEqual(temperature.roles, ["temperature"]);
  assert.equal(temperature.unit, "°C");
  assert.equal(temperature.lastReported, "2026-12-15T08:59:00.000Z");
  const text = JSON.stringify(source);
  assert.ok(!text.includes("test-supervisor-secret"));
  assert.ok(!text.includes("not-for-the-browser"));
  assert.ok(!text.includes("camera.private"));
  const readings = pondReadings(profileExample(), source);
  assert.equal(readings.temperature.valueCelsius, 18.4);
  assert.equal(readings.filtration.value, true);
  assert.equal(readings.aeration.value, false);
  assert.equal(readings.uv.status, "unavailable");
  assert.equal(readings.uv.value, null);
});

test("HA missing credentials, errors, timeouts, and malformed responses degrade without leaking credentials", async () => {
  const local = await createHomeAssistantClient({ token: "", fetch: () => assert.fail("No request without a credential") }).entities();
  assert.equal(local.available, false);
  for (const fetch of [
    async () => { throw new Error("test-secret-token connection failed"); },
    async () => { throw new DOMException("timeout", "TimeoutError"); },
    async () => new Response("Denied", { status: 401 }),
    async () => new Response("Down", { status: 503 }),
    async () => new Response("Invalid JSON"),
    async () => Response.json({ result: "ok" })
  ]) {
    const result = await createHomeAssistantClient({ token: "test-secret-token", fetch }).entities();
    assert.equal(result.available, false);
    assert.deepEqual(result.entities, []);
    assert.ok(!JSON.stringify(result).includes("test-secret-token"));
    assert.equal(pondReadings(profileExample(), result).uv.status, "connection_error");
  }
});

test("context distinguishes off from unknown, unavailable, missing, and unconfigured, and converts temperature units", () => {
  const profile = profileExample();
  const source = { available: true, entities: [
    { entityId: "sensor.pond_temperature", state: "68", unit: "°F" },
    { entityId: "switch.pond_filter", state: "off" },
    { entityId: "fan.pond_aerator", state: "unknown" },
    { entityId: "switch.pond_uv", state: "unavailable" }
  ] };
  let readings = pondReadings(profile, source);
  assert.equal(readings.temperature.valueCelsius, 20);
  assert.equal(readings.filtration.value, false);
  assert.equal(readings.filtration.status, "ok");
  assert.equal(readings.aeration.status, "unknown");
  assert.equal(readings.aeration.value, null);
  assert.equal(readings.uv.status, "unavailable");
  source.entities[0].unit = "K";
  source.entities[0].state = "293.15";
  assert.ok(Math.abs(pondReadings(profile, source).temperature.valueCelsius - 20) < 1e-10);
  for (const [state, unit] of [["", "°C"], ["nonsense", "°C"], ["Infinity", "°C"], ["20", null], ["20", "%"]]) {
    Object.assign(source.entities[0], { state, unit });
    assert.equal(pondReadings(profile, source).temperature.status, "invalid");
    assert.equal(pondReadings(profile, source).temperature.value, null);
  }
  source.entities.length = 0;
  assert.equal(pondReadings(profile, source).uv.status, "not_found");
  profile.entities.uv = "";
  assert.equal(pondReadings(profile, source).uv.status, "not_configured");
  source.available = false;
  assert.equal(pondReadings(profile, source).uv.status, "not_configured");
});

async function startServer(directory, env = {}) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../pond_diary/server.mjs", import.meta.url))], {
    env: { ...process.env, DATA_DIR: directory, PORT: "0", HOST: "127.0.0.1", SUPERVISOR_ONLY: "0", SUPERVISOR_TOKEN: "", ...env },
    stdio: ["ignore", "pipe", "inherit"], windowsHide: true
  });
  const closed = once(child, "close");
  const url = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`Server exited before startup (${code})`)));
    child.stdout.on("data", data => {
      const match = String(data).match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) resolve(match[0]);
    });
  });
  return {
    url,
    async request(path, method = "GET", data, expected = 200) {
      const response = await fetch(url + path, { method, ...(data === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) }) });
      assert.equal(response.status, expected, `${method} ${path}`);
      return response.json();
    },
    async stop() { child.kill(); await closed; }
  };
}

async function clean(directory) {
  await Promise.all(["pond.sqlite", "pond.sqlite-shm", "pond.sqlite-wal", "options.json"].map(file => rm(join(directory, file), { force: true })));
  await rmdir(directory);
}

test("profile API migrates an existing journal, persists changes and clearing, rejects stale writes, and supplies context", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pond-profile-"));
  let server;
  try {
    const db = new DatabaseSync(join(directory, "pond.sqlite"));
    db.exec("CREATE TABLE entries (id TEXT PRIMARY KEY, kind TEXT NOT NULL, occurred TEXT NOT NULL, payload TEXT NOT NULL, image TEXT, created TEXT NOT NULL)");
    db.prepare("INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?)").run("12345678-1234-1234-1234-123456789012", "event", "2026-12-01T10:00:41.123Z", JSON.stringify({ title: "Prace przy stawie", description: "", tags: [] }), null, "2026-12-02T10:00:00Z");
    db.close();
    server = await startServer(directory);
    const journalBefore = await server.request("/api/journal");
    assert.equal(journalBefore.entries.length, 1);
    assert.deepEqual(await server.request("/api/pond-profile"), { profile: emptyProfile(), revision: 0, updatedAt: null });
    const saved = await server.request("/api/pond-profile", "PUT", { revision: 0, profile: profileExample() });
    assert.equal(saved.revision, 1);
    assert.ok(Number.isFinite(Date.parse(saved.updatedAt)));
    assert.deepEqual(saved.profile, profileExample());
    await server.request("/api/pond-profile", "PUT", { revision: 0, profile: {} }, 409);
    await server.request("/api/pond-profile", "PUT", { profile: {} }, 400);
    await server.request("/api/pond-profile", "PUT", { revision: 1, profile: { volumeLitres: -1 } }, 400);
    await server.request("/api/pond-profile", "POST", {}, 405);
    const context = await server.request("/api/pond-profile/context");
    assert.equal(context.revision, 1);
    assert.deepEqual(context.profile, saved.profile);
    assert.equal(context.homeAssistant.available, false);
    assert.equal(context.readings.temperature.status, "connection_error");
    assert.equal(context.readings.filtration.value, null);
    for (const path of ["/profile-view.mjs", "/pond-readings.mjs"]) {
      const response = await fetch(server.url + path);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type"), /javascript/);
    }
    assert.deepEqual(await server.request("/api/journal"), journalBefore);
    await server.stop();
    server = await startServer(directory);
    assert.deepEqual(await server.request("/api/pond-profile"), saved);
    const cleared = await server.request("/api/pond-profile", "PUT", { revision: 1, profile: {} });
    assert.equal(cleared.revision, 2);
    assert.deepEqual(cleared.profile, emptyProfile());
    assert.deepEqual(await server.request("/api/journal"), journalBefore);
    assert.equal((await server.request("/api/pond-profile/context")).readings.uv.status, "not_configured");
  } finally {
    await server?.stop();
    await clean(directory);
  }
});

test("profile and HA entity APIs remain behind Ingress; reminder endpoint stays separately authenticated", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pond-profile-ingress-"));
  let server;
  try {
    const token = "test-reminder-token-at-least-thirty-two-characters";
    await writeFile(join(directory, "options.json"), JSON.stringify({ reminder_token: token }));
    server = await startServer(directory, { SUPERVISOR_ONLY: "1" });
    for (const path of ["/api/pond-profile", "/api/pond-profile/context", "/api/home-assistant/entities", "/api/analysis/status"]) {
      await server.request(path, "GET", undefined, 403);
    }
    await server.request("/api/pond-profile", "PUT", { revision: 0, profile: {} }, 403);
    await server.request("/api/reminders/last-water-test", "GET", undefined, 404);
    const response = await fetch(server.url + "/api/reminders/last-water-test", { headers: { "X-Pond-Diary-Token": token } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { last_water_test: null });
  } finally {
    await server?.stop();
    await clean(directory);
  }
});

test("water analysis API schedules backdated tests, ignores invalid saves, cancels empty batches and supports long report events", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pond-analysis-api-"));
  let server;
  try {
    server = await startServer(directory);
    assert.equal((await server.request("/api/analysis/status")).pending, null);
    const before = Date.now();
    const data = { kind: "test", parameter: "ph", value: 7.3, occurred: "2025-01-01T10:00:00Z" };
    const { id } = await server.request("/api/entries", "POST", data, 201);
    const first = (await server.request("/api/analysis/status")).pending;
    assert.ok(first.due >= before + 7200000 && first.due <= Date.now() + 7200000);
    assert.equal(first.state, "waiting");
    await server.request(`/api/entries/${id}`, "PUT", { ...data, value: -1 }, 400);
    assert.deepEqual((await server.request("/api/analysis/status")).pending, first);
    await server.request(`/api/entries/${id}`, "PUT", { ...data, value: 7.4 });
    const changed = (await server.request("/api/analysis/status")).pending;
    assert.equal(changed.id, first.id); assert.ok(changed.due >= first.due);
    await server.request(`/api/analysis/${first.id}/retry`, "POST", {}, 409);
    const removed = await fetch(server.url + `/api/entries/${id}`, { method: "DELETE" });
    assert.equal(removed.status, 204);
    assert.equal((await server.request("/api/analysis/status")).pending, null);
    const report = { kind: "event", title: "Analiza wody", description: "Długi polski raport. ".repeat(300).trim(), tags: ["analiza"], occurred: new Date().toISOString() };
    const { id: reportId } = await server.request("/api/entries", "POST", report, 201);
    assert.equal((await server.request("/api/journal")).entries.find(entry => entry.id === reportId).description, report.description);
    await server.request(`/api/analysis/reports/${reportId}/context`, "GET", undefined, 404);
    for (const path of ["/analysis-view.mjs", "/entry-links.mjs"]) assert.equal((await fetch(server.url + path)).status, 200);
  } finally {
    await server?.stop(); await clean(directory);
  }
});
