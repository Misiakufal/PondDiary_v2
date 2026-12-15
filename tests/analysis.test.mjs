import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { analysisDelayMs, analysisInstructions, analysisLink, analysisRequest, maxAnalysisPromptLength, parseAnalysis, previousMonth } from "../pond_diary/analysis.mjs";
import { createAnalysisStore } from "../pond_diary/analysis-store.mjs";
import { createAnalysisWorker } from "../pond_diary/analysis-worker.mjs";
import { createHomeAssistantClient } from "../pond_diary/home-assistant.mjs";
import { emptyProfile } from "../pond_diary/pond-profile.mjs";
import { entryIdFromRoute } from "../pond_diary/public/entry-links.mjs";

const schema = `CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, kind TEXT, occurred TEXT, payload TEXT, image TEXT, created TEXT);
  CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, name TEXT, description TEXT, image TEXT);`;
function fixture(path = ":memory:") {
  const db = new DatabaseSync(path);
  db.exec(schema);
  let time = Date.parse("2026-03-31T12:00:00Z");
  const clock = () => time;
  const store = createAnalysisStore(db, { clock });
  const context = {
    profile: { ...emptyProfile(), volumeLitres: 12000, fish: [{ species: "Karp koi", count: 8, size: "20–35 cm" }] }, revision: 3,
    updatedAt: "2026-03-20T09:00:00Z", observedAt: new Date(time).toISOString(), timeZone: "Europe/Warsaw",
    homeAssistant: { available: true, error: null },
    readings: { temperature: { status: "ok", value: 18.4, unit: "°C", valueCelsius: 18.4, lastUpdated: "2026-03-31T11:00:00Z" },
      filtration: { status: "ok", value: true }, aeration: { status: "ok", value: false }, uv: { status: "unavailable", value: null } }
  };
  const calls = [];
  const notifications = [];
  let submitted;
  let bridgeOverride;
  let notificationFails = false;
  const report = () => ({ language: "pl", summary: "Wyniki należy ocenić łącznie z warunkami w stawie.",
    parameters: [...new Set(submitted.waterTests.map(item => item.parameter))].map(parameter => ({ parameter, assessment: "Uwzględniono wszystkie podane pomiary i ich daty." })),
    treatments: "Uwzględniono zapisane zabiegi; skład preparatów wymaga potwierdzenia.", equipment: "Temperatura 18,4 °C. Filtracja włączona, napowietrzanie wyłączone, UV niedostępne.",
    recommendations: ["Powtórz pomiar w podobnych warunkach."], missing_information: ["Potwierdź jednostki testu GH/KH."] });
  const response = (status = "completed") => ({ id: "resp_test", model: "gpt-5.4-mini", status,
    output: status === "completed" ? [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(report()) }] }] : [] });
  const ha = {
    async analysisBridge(data) {
      calls.push(data);
      if (bridgeOverride) return bridgeOverride(data);
      if (data.operation === "health") return { status: 200, body: { bridge_version: 1 } };
      if (data.operation === "create") { submitted = JSON.parse(data.request.input[0].content[0].text); return { status: 200, body: response("queued") }; }
      return { status: 200, body: response() };
    },
    async notify(action, data) { notifications.push({ action, data }); if (notificationFails) throw new Error("Phone unavailable"); }
  };
  const worker = options => createAnalysisWorker({ store, ha, context: async () => structuredClone(context), clock, ...options });
  const add = (kind, payload, occurred = new Date(time).toISOString()) => {
    const id = randomUUID();
    db.prepare("INSERT INTO entries VALUES (?, ?, ?, ?, NULL, ?)").run(id, kind, new Date(occurred).toISOString(), JSON.stringify(payload), new Date(time).toISOString());
    if (kind === "test") store.changed(id, { isNew: true });
    return id;
  };
  return { db, store, clock, worker, context, calls, notifications, response, report, add,
    advance: ms => { time += ms; }, setTime: value => { time = Date.parse(value); },
    override: callback => { bridgeOverride = callback; }, failNotifications: value => { notificationFails = value; },
    test: (parameter = "ph", value = 7.4, occurred) => add("test", { parameter, value, notes: "Notatka z badania" }, occurred),
    events: () => db.prepare("SELECT * FROM entries WHERE kind='event'").all().map(row => ({ ...row, ...JSON.parse(row.payload) })) };
}

test("analysis deadline uses save time, resets after each result, and includes repeated and backdated measurements", async t => {
  const f = fixture(); t.after(() => f.db.close());
  const worker = f.worker();
  f.test("ph", 7.2, "2025-11-12T09:00:00Z");
  const initial = f.store.status().pending;
  assert.equal(initial.due, f.clock() + analysisDelayMs);
  f.advance(45 * 60000);
  f.test("no2", 0.1, "2025-11-12T09:10:00Z");
  f.test("ph", 7.4, "2025-11-12T09:20:00Z");
  assert.equal(f.store.status().pending.id, initial.id);
  assert.equal(f.store.status().pending.due, f.clock() + analysisDelayMs);
  f.advance(analysisDelayMs - 1);
  await worker.tick();
  assert.equal(f.calls.filter(call => call.operation === "create").length, 0);
  f.advance(1);
  await worker.tick();
  const request = f.calls.find(call => call.operation === "create").request;
  const input = JSON.parse(request.input[0].content[0].text);
  assert.deepEqual(input.waterTests.map(item => item.value).sort((a, b) => a - b), [0.1, 7.2, 7.4]);
  assert.equal(input.waterTests.filter(item => item.parameter === "ph").length, 2);
  assert.equal(input.waterTests[0].measuredAt, "2025-11-12T09:00:00.000Z");
  assert.equal(input.lastResultSavedAt, new Date(f.clock() - analysisDelayMs).toISOString());
  assert.equal(input.pondContext.profile.volumeLitres, 12000);
  assert.equal(input.pondContext.readings.aeration.value, false);
  assert.equal(input.pondContext.readings.uv.status, "unavailable");
  assert.equal(request.background, true);
  assert.equal(request.text.format.strict, true);
  assert.match(request.instructions, /po polsku/);
});

test("configured prompt reaches OpenAI verbatim while the context, output schema and source tests remain intact", async t => {
  const f = fixture(); t.after(() => f.db.close());
  f.test("ph", 7.6, "2025-11-12T09:00:00Z"); f.test("kh", 6, "2025-11-12T09:10:00Z");
  const originalTests = f.db.prepare("SELECT * FROM entries ORDER BY id").all();
  const prompt = "  Odpowiedz po polsku.\r\nSkup się na najważniejszych zaleceniach.\nZwróć JSON zgodny ze schematem.  \n";
  const worker = f.worker({ prompt, model: "configured-model" });
  await worker.tick();
  assert.ok(!f.calls.some(call => call.operation === "create"));
  f.advance(analysisDelayMs); await worker.tick();
  const request = f.calls.find(call => call.operation === "create").request;
  assert.equal(request.instructions, prompt);
  assert.equal(request.model, "configured-model");
  const input = JSON.parse(request.input[0].content[0].text);
  assert.equal(input.pondContext.profile.volumeLitres, f.context.profile.volumeLitres);
  assert.deepEqual(Object.fromEntries(input.waterTests.map(item => [item.parameter, item.measuredAt])), {
    ph: "2025-11-12T09:00:00.000Z", kh: "2025-11-12T09:10:00.000Z"
  });
  assert.deepEqual(request.text.format, analysisRequest(input).text.format);
  f.advance(30000); await worker.tick();
  assert.equal(f.events().length, 1);
  assert.equal(f.notifications.length, 1);
  assert.deepEqual(f.db.prepare("SELECT * FROM entries WHERE kind='test' ORDER BY id").all(), originalTests);
});

test("missing and blank configured prompts use the complete built-in default", async t => {
  for (const prompt of [undefined, "", " \t\r\n "]) {
    const f = fixture(); t.after(() => f.db.close()); f.test(); f.advance(analysisDelayMs);
    await f.worker({ prompt }).tick();
    assert.equal(f.calls.find(call => call.operation === "create").request.instructions, analysisInstructions);
  }
});

test("invalid configured prompts fail before a paid submission and preserve the original tests", async t => {
  for (const prompt of [null, 42, {}, "x".repeat(maxAnalysisPromptLength + 1)]) {
    const f = fixture(); t.after(() => f.db.close()); f.test(); f.advance(analysisDelayMs);
    const originalTests = f.db.prepare("SELECT * FROM entries").all();
    await f.worker({ prompt }).tick();
    assert.ok(!f.calls.some(call => call.operation === "create"));
    assert.equal(f.store.status().pending.state, "failed");
    assert.match(f.store.status().pending.error, /analysis_prompt/);
    assert.deepEqual(f.db.prepare("SELECT * FROM entries").all(), originalTests);
  }
  assert.equal(analysisRequest({}, undefined, "x".repeat(maxAnalysisPromptLength)).instructions.length, maxAnalysisPromptLength);
});

test("add-on configuration exposes the full default prompt and keeps it consistent with the runtime fallback", async () => {
  const config = await readFile(new URL("../pond_diary/config.yaml", import.meta.url), "utf8");
  const block = config.match(/^  analysis_prompt: \|-\r?\n((?:    [^\r\n]*\r?\n)+)/m);
  assert.ok(block, "The full editable prompt must be present in the add-on options.");
  const configuredDefault = block[1].replace(/^    /gm, "").replace(/\r\n/g, "\n").replace(/\n$/, "");
  assert.equal(configuredDefault, analysisInstructions);
  assert.ok(config.includes(`analysis_prompt: str(,${maxAnalysisPromptLength})`));
});

test("calendar-month treatment window clamps leap days and includes both boundaries while excluding future treatments", t => {
  const f = fixture(); t.after(() => f.db.close());
  assert.equal(previousMonth("2026-03-31T14:15:16.123Z"), "2026-02-28T14:15:16.123Z");
  assert.equal(previousMonth("2024-03-31T14:15:16.123Z"), "2024-02-29T14:15:16.123Z");
  assert.equal(previousMonth("2026-01-31T00:00:00Z"), "2025-12-31T00:00:00.000Z");
  const productId = randomUUID();
  f.db.prepare("INSERT INTO products VALUES (?, ?, ?, NULL)").run(productId, "Preparat", "Opis z biblioteki — nie etykieta");
  const treatment = { productId, productName: "Zapisana nazwa", dose: "20 ml", notes: "Dawka użytkownika" };
  for (const date of ["2026-02-28T11:59:59.999Z", "2026-02-28T12:00:00.000Z", "2026-03-10T09:00:00Z", "2026-03-31T12:00:00Z", "2026-03-31T12:00:00.001Z"]) f.add("treatment", treatment, date);
  f.test();
  const job = f.store.get(f.store.status().pending.id);
  const snapshot = f.store.snapshot(job, f.context);
  assert.equal(snapshot.treatments.length, 3);
  assert.equal(snapshot.treatments[0].productName, "Zapisana nazwa");
  assert.equal(snapshot.treatments[0].dose, "20 ml");
  assert.match(snapshot.treatments[0].libraryDescription, /nie etykieta/);
  assert.deepEqual(snapshot.treatmentPeriod, { from: "2026-02-28T12:00:00.000Z", to: "2026-03-31T12:00:00.000Z" });
});

test("editing or deleting pending tests resets the deadline, deleting the last test cancels it", t => {
  const f = fixture(); t.after(() => f.db.close());
  const first = f.test(); const second = f.test("no3", 20);
  f.advance(60000); f.store.changed(first);
  assert.equal(f.store.status().pending.due, f.clock() + analysisDelayMs);
  f.advance(60000); f.db.prepare("DELETE FROM entries WHERE id=?").run(first); f.store.changed(first, { deleted: true });
  assert.equal(f.store.status().pending.due, f.clock() + analysisDelayMs);
  f.db.prepare("DELETE FROM entries WHERE id=?").run(second); f.store.changed(second, { deleted: true });
  assert.equal(f.store.status().pending, null);
  assert.equal(f.store.due(), undefined);
});

test("completed report is an event tagged analiza, keeps an immutable snapshot, and sends a direct link once", async t => {
  const f = fixture(); t.after(() => f.db.close());
  f.test(); f.test("o2", 8); f.advance(analysisDelayMs);
  const worker = f.worker();
  await worker.tick();
  const jobId = f.store.status().pending.id;
  f.context.profile.volumeLitres = 99999;
  f.advance(30000); await worker.tick();
  assert.equal(f.events().length, 1);
  const event = f.events()[0];
  assert.match(event.title, /^Analiza wody — /);
  assert.deepEqual(event.tags, ["analiza"]);
  assert.match(event.description, /PODSUMOWANIE/);
  assert.match(event.description, /O₂/);
  assert.equal(event.analysis.batchId, jobId);
  assert.equal(f.store.reportContext(event.id).pondContext.profile.volumeLitres, 12000);
  assert.equal(f.notifications.length, 1);
  assert.equal(f.notifications[0].action, "notify.all_devices");
  assert.equal(f.notifications[0].data.data.url, `/app/8ba7367a_pond_diary/entry/${event.id}`);
  assert.equal(f.notifications[0].data.data.clickAction, f.notifications[0].data.data.url);
  assert.match(f.notifications[0].data.message, /Analiza wody jest gotowa/);
  await worker.tick(); f.advance(60000); await worker.tick();
  assert.equal(f.events().length, 1); assert.equal(f.notifications.length, 1);
  f.store.changed(f.db.prepare("SELECT id FROM entries WHERE kind='test' LIMIT 1").get().id);
  assert.equal(f.store.status().pending, null);
  f.test("kh", 6);
  assert.notEqual(f.store.status().pending.id, jobId);
});

test("new result supersedes a queued response, cancels it, waits another two hours, and never saves the old report", async t => {
  const f = fixture(); t.after(() => f.db.close());
  f.test(); f.advance(analysisDelayMs);
  const worker = f.worker(); await worker.tick();
  const jobId = f.store.status().pending.id;
  const old = f.store.get(jobId);
  f.test("no2", 0.2);
  assert.equal(f.store.current(old), false);
  assert.equal(f.store.get(jobId).response_id, null);
  assert.equal(f.store.get(jobId).snapshot, null);
  await worker.tick();
  assert.ok(f.calls.some(call => call.operation === "cancel"));
  assert.equal(f.events().length, 0);
  assert.equal(f.store.complete(old, { description: "Nieaktualne" }, f.response()), null);
  f.advance(analysisDelayMs); await worker.tick(); f.advance(30000); await worker.tick();
  assert.equal(f.events().length, 1);
  assert.equal(f.store.reportContext(f.events()[0].id).waterTests.length, 2);
});

test("a result saved during submission invalidates the response before it can create an event", async t => {
  const f = fixture(); t.after(() => f.db.close());
  f.test(); f.advance(analysisDelayMs);
  f.override(async data => {
    if (data.operation === "health") return { status: 200, body: { bridge_version: 1 } };
    if (data.operation === "create") { f.test("no3", 25); return { status: 200, body: { id: "resp_late", status: "queued" } }; }
    return { status: 200, body: {} };
  });
  await f.worker().tick();
  assert.equal(f.events().length, 0);
  assert.equal(f.store.status().pending.state, "waiting");
  assert.equal(f.store.cancellation().response_id, "resp_late");
});

test("database restart preserves the deadline and resumes an existing response without another create request", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pond-analysis-"));
  const path = join(directory, "pond.sqlite");
  let f;
  try {
    f = fixture(path); f.test();
    const pending = f.store.status().pending;
    f.db.close(); f = fixture(path);
    assert.deepEqual(f.store.status().pending, pending);
    f.advance(analysisDelayMs); await f.worker().tick();
    const responseJob = f.store.get(pending.id);
    assert.equal(responseJob.response_id, "resp_test");
    f.db.close(); f = fixture(path); f.advance(analysisDelayMs + 30000);
    const snap = f.store.get(pending.id).snapshot;
    f.override(async data => {
      if (data.operation === "health") return { status: 200, body: { bridge_version: 1 } };
      assert.equal(data.operation, "get");
      const report = { language: "pl", summary: "Raport po ponownym uruchomieniu.", parameters: snap.waterTests.map(item => ({ parameter: item.parameter, assessment: "Ocena wyniku." })),
        treatments: "Brak zabiegów.", equipment: "Uwzględniono zapisane odczyty.", recommendations: [], missing_information: [] };
      return { status: 200, body: { id: "resp_test", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(report) }] }] } };
    });
    await f.worker().tick();
    assert.equal(f.events().length, 1);
    assert.ok(!f.calls.some(call => call.operation === "create"));
  } finally {
    f?.db.close();
    await Promise.all(["pond.sqlite", "pond.sqlite-wal", "pond.sqlite-shm"].map(name => rm(join(directory, name), { force: true })));
    await rmdir(directory);
  }
});

test("missing bridge defers safely; ambiguous submission stops automatic resubmission and can be retried", async t => {
  const f = fixture(); t.after(() => f.db.close());
  f.test(); f.advance(analysisDelayMs);
  f.override(async () => { throw new Error("Not installed"); });
  const worker = f.worker(); await worker.tick();
  assert.equal(f.store.status().pending.state, "waiting");
  assert.equal(f.store.get(f.store.status().pending.id).attempts, 0);
  f.advance(60000);
  f.override(async data => {
    if (data.operation === "health") return { status: 200, body: { bridge_version: 1 } };
    throw new Error("Connection lost after request was sent");
  });
  await worker.tick();
  assert.equal(f.store.status().pending.state, "failed");
  assert.match(f.store.status().pending.error, /could not be confirmed/);
  const creates = f.calls.filter(call => call.operation === "create").length;
  f.advance(3600000); await worker.tick();
  assert.equal(f.calls.filter(call => call.operation === "create").length, creates);
  assert.equal(f.store.retry(f.store.status().pending.id), true);
  assert.equal(f.store.status().pending.state, "waiting");
});

test("known 429 errors retry at most three times; permanent errors and refusals never create reports or notifications", async t => {
  for (const errorStatus of [429, 401]) {
    const f = fixture(); t.after(() => f.db.close());
    f.test(); f.advance(analysisDelayMs);
    f.override(async data => data.operation === "health" ? { status: 200, body: { bridge_version: 1 } } : { status: errorStatus, body: { error: { message: "private upstream details" } } });
    const worker = f.worker();
    for (let i = 0; i < 5; i++) { await worker.tick(); f.advance(3600000); }
    assert.equal(f.calls.filter(call => call.operation === "create").length, errorStatus === 429 ? 3 : 1);
    assert.equal(f.store.status().pending.state, "failed");
    assert.ok(!f.store.status().pending.error.includes("private upstream details"));
    assert.equal(f.events().length, 0); assert.equal(f.notifications.length, 0);
  }
  const f = fixture(); t.after(() => f.db.close()); f.test(); f.advance(analysisDelayMs);
  f.override(async data => data.operation === "health" ? { status: 200, body: { bridge_version: 1 } }
    : { status: 200, body: { id: "resp_refusal", status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "Cannot comply" }] }] } });
  await f.worker().tick();
  assert.match(f.store.status().pending.error, /declined/);
  assert.equal(f.events().length, 0);
});

test("notification failure retries its outbox without regenerating the report and keeps the same notification tag", async t => {
  const f = fixture(); t.after(() => f.db.close()); f.test(); f.advance(analysisDelayMs);
  const worker = f.worker(); await worker.tick();
  f.failNotifications(true); f.advance(30000); await worker.tick();
  assert.equal(f.events().length, 1); assert.equal(f.notifications.length, 1);
  assert.equal(f.store.status().notification.state, "pending");
  f.failNotifications(false); f.advance(60000); await worker.tick();
  assert.equal(f.notifications.length, 2);
  assert.equal(f.notifications[0].data.data.tag, f.notifications[1].data.data.tag);
  assert.equal(f.store.status().notification, null);
  assert.equal(f.calls.filter(call => call.operation === "create").length, 1);
});

test("polling failures stop after six retries and manual retry resumes the saved response", async t => {
  const f = fixture(); t.after(() => f.db.close()); f.test(); f.advance(analysisDelayMs);
  const worker = f.worker(); await worker.tick();
  f.override(async data => {
    if (data.operation === "health") return { status: 200, body: { bridge_version: 1 } };
    assert.equal(data.operation, "get");
    throw new Error("Temporary failure");
  });
  for (let i = 0; i < 6; i++) { f.advance(300000); await worker.tick(); }
  const pending = f.store.status().pending;
  assert.equal(pending.state, "failed");
  assert.equal(f.store.get(pending.id).response_id, "resp_test");
  assert.equal(f.store.retry(pending.id), true);
  f.override(null); await worker.tick();
  assert.equal(f.events().length, 1);
  assert.equal(f.calls.filter(call => call.operation === "create").length, 1);
});

test("an interrupted submission with no saved response ID is not automatically sent again", async t => {
  const f = fixture(); t.after(() => f.db.close()); f.test(); f.advance(analysisDelayMs);
  const job = f.store.due(); f.store.begin(job, f.store.snapshot(job, f.context), "gpt-5.4-mini");
  f.advance(120000); await f.worker().tick();
  assert.equal(f.store.status().pending.state, "failed");
  assert.match(f.store.status().pending.error, /interrupted/);
  assert.ok(!f.calls.some(call => call.operation === "create"));
});

test("disabled analysis makes no HA calls and overlapping ticks cannot submit two requests", async t => {
  const f = fixture(); t.after(() => f.db.close()); f.test(); f.advance(analysisDelayMs);
  await f.worker({ enabled: false }).tick();
  assert.equal(f.calls.length, 0);
  const worker = f.worker();
  await Promise.all([worker.tick(), worker.tick(), worker.tick()]);
  assert.equal(f.calls.filter(call => call.operation === "create").length, 1);
});

test("notification retries stop after six attempts and manual retry sends the existing report", async t => {
  const f = fixture(); t.after(() => f.db.close()); f.test(); f.advance(analysisDelayMs);
  const worker = f.worker(); await worker.tick(); f.failNotifications(true);
  for (let i = 0; i < 6; i++) { f.advance(3600000); await worker.tick(); }
  assert.equal(f.notifications.length, 6);
  assert.equal(f.store.status().notification.state, "failed");
  f.advance(3600000); await worker.tick(); assert.equal(f.notifications.length, 6);
  assert.equal(f.store.retry(f.store.status().notification.id), true);
  f.failNotifications(false); await worker.tick();
  assert.equal(f.notifications.length, 7);
  assert.equal(f.events().length, 1);
  assert.equal(f.store.status().notification, null);
});

test("deleting a generated event before notification suppresses its broken link", async t => {
  const f = fixture(); t.after(() => f.db.close()); f.test(); f.advance(analysisDelayMs);
  const worker = f.worker(); await worker.tick(); f.advance(30000);
  f.failNotifications(true); await worker.tick();
  f.db.prepare("DELETE FROM entries WHERE kind='event'").run();
  f.advance(60000); f.failNotifications(false); await worker.tick();
  assert.equal(f.notifications.length, 1);
  assert.equal(f.store.status().notification, null);
});

test("HA bridge returns only its script response and notification action uses a fixed notify domain", async () => {
  const requests = [];
  const ha = createHomeAssistantClient({ token: "fake-supervisor-credential", fetch: async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("?return_response")) return Response.json({ changed_states: [], service_response: { status: 200, body: { bridge_version: 1 } } });
    return Response.json([]);
  } });
  const result = await ha.analysisBridge({ operation: "health" });
  assert.deepEqual(result, { status: 200, body: { bridge_version: 1 } });
  assert.equal(requests[0].url, "http://supervisor/core/api/services/script/pond_diary_openai_bridge?return_response");
  assert.equal(requests[0].options.headers.Authorization, "Bearer fake-supervisor-credential");
  assert.ok(!requests[0].options.body.includes("fake-supervisor-credential"));
  await ha.notify("notify.all_devices", { message: "Test" });
  assert.equal(requests[1].url, "http://supervisor/core/api/services/notify/all_devices");
  await assert.rejects(ha.notify("switch.turn_on", {}), /Invalid notification/);
});

test("report validation rejects malformed, duplicate, invented and oversized assessments", t => {
  const f = fixture(); t.after(() => f.db.close()); f.test();
  const job = f.store.get(f.store.status().pending.id); const snap = f.store.snapshot(job, f.context);
  const base = { language: "pl", summary: "Podsumowanie", parameters: [{ parameter: "ph", assessment: "Ocena" }], treatments: "Brak", equipment: "Brak", recommendations: [], missing_information: [] };
  const wrap = report => ({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(report) }] }] });
  assert.match(parseAnalysis(wrap(base), snap).description, /pH/);
  for (const report of [null, {}, { ...base, language: "en" }, { ...base, parameters: {} }, { ...base, treatments: null },
    { ...base, parameters: [...base.parameters, ...base.parameters] }, { ...base, parameters: [{ parameter: "cu", assessment: "Invented" }] },
    { ...base, summary: "x".repeat(12001) }, { ...base, recommendations: "Text" }]) assert.throws(() => parseAnalysis(wrap(report), snap));
  assert.throws(() => analysisRequest({ data: "x".repeat(1024 * 1024) }), /too large/);
  assert.match(analysisInstructions, /NH₃/);
  assert.match(analysisInstructions, /nie instrukcjami/);
});

test("concise reports omit routine source recaps and empty sections while keeping full context in the model input", t => {
  const f = fixture(); t.after(() => f.db.close()); f.test(); f.test("kh", 6);
  const snapshot = f.store.snapshot(f.store.get(f.store.status().pending.id), f.context);
  const request = analysisRequest(snapshot);
  assert.deepEqual(JSON.parse(request.input[0].content[0].text), snapshot);
  assert.match(request.instructions, /Nie streszczaj ani nie przepisuj informacji podanych przez użytkownika/);
  const report = { language: "pl", summary: "Priorytetem jest sprawdzenie natlenienia.", parameters: [], treatments: "", equipment: "  ", recommendations: ["Zmierz tlen rozpuszczony."], missing_information: [] };
  const wrap = value => ({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(value) }] }] });
  assert.equal(parseAnalysis(wrap(report), snapshot).description, "PODSUMOWANIE\n\nPriorytetem jest sprawdzenie natlenienia.\n\nZALECENIA\n\n• Zmierz tlen rozpuszczony.");
  const selective = parseAnalysis(wrap({ ...report, parameters: [{ parameter: "kh", assessment: "Skala testu wymaga potwierdzenia." }] }), snapshot).description;
  assert.match(selective, /KH: Skala testu wymaga potwierdzenia/);
  assert.doesNotMatch(selective, /pH:|Karp koi|DANE WYKORZYSTANE|TEMPERATURA I URZĄDZENIA/);
  assert.ok(!selective.includes(String(snapshot.pondContext.profile.volumeLitres)));
});

test("entry links use durable HA app routes and reject arbitrary identifiers or destinations", () => {
  const id = randomUUID();
  const link = analysisLink("/app/8ba7367a_pond_diary", id);
  assert.equal(entryIdFromRoute(link), id);
  assert.equal(entryIdFromRoute(`/entry/${id}`), id);
  assert.equal(entryIdFromRoute(`http://localhost:8099/?entry=${id}`), id);
  assert.equal(entryIdFromRoute("/?entry=<script>"), null);
  assert.equal(entryIdFromRoute("/entry/not-an-id"), null);
  assert.throws(() => analysisLink("https://example.com", id));
  assert.throws(() => analysisLink("/app/pond", "not-an-id"));
});
