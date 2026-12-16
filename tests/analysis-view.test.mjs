import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { mountAnalysisStatus } from "../pond_diary/public/analysis-view.mjs";

async function renderStatus(t, status) {
  t.mock.method(globalThis, "setInterval", () => {});
  const root = new EventTarget();
  mountAnalysisStatus(root, {
    api: async () => ({ enabled: true, ...status }),
    formatDate: date => new Date(date).toISOString(),
    onReport() {}
  });
  await setImmediate();
  return root.innerHTML;
}

test("idle analysis leaves no notice or empty panel below the menu", async t => {
  assert.equal(await renderStatus(t, { pending: null, latest: null, notification: null }), "");
});

test("the last report stays accessible without the idle notice", async t => {
  const html = await renderStatus(t, { latest: { entryId: "report" } });
  assert.match(html, /Open last analysis/);
  assert.doesNotMatch(html, /Water analysis|A Polish report is prepared/);
});

test("a pending report still shows its deadline", async t => {
  const html = await renderStatus(t, { pending: { state: "waiting", due: Date.UTC(2026, 11, 16, 12) } });
  assert.match(html, /Next analysis: 2026-12-16T12:00/);
});

test("a failed notification still shows its error and retry action", async t => {
  const html = await renderStatus(t, { notification: { id: "batch", state: "failed", error: "Delivery failed" } });
  assert.match(html, /Delivery failed/);
  assert.match(html, /Retry notification/);
  assert.doesNotMatch(html, /Water analysis|A Polish report is prepared/);
});
