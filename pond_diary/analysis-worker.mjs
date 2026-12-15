import { analysisLink, analysisRequest, defaultAnalysisModel, parseAnalysis, responseIdPattern } from "./analysis.mjs";

export function createAnalysisWorker({ store, ha, context, clock = Date.now, enabled = true,
  model = defaultAnalysisModel, prompt, notifyService = "notify.all_devices", panelPath = "/app/8ba7367a_pond_diary" }) {
  let busy = false;
  let bridgeReady = null;
  let lastCheck = -Infinity;
  let bridgeError = null;

  async function checkBridge() {
    if (clock() - lastCheck < 60000) return bridgeReady;
    lastCheck = clock();
    try {
      const result = await ha.analysisBridge({ operation: "health" });
      bridgeReady = result.status === 200 && result.body?.bridge_version === 1;
    } catch { bridgeReady = false; }
    bridgeError = bridgeReady ? null : "Install the Pond Diary analysis package in Home Assistant and restart HA. It uses the openai_project_key secret.";
    return bridgeReady;
  }

  async function acceptResponse(job, response) {
    if (!store.current(job)) return;
    if (!response || !responseIdPattern.test(response.id) || response.id !== job.response_id) {
      store.failed(job, "OpenAI returned an invalid response ID. Retry to request a new report.", { clearResponse: true });
    } else if (["queued", "in_progress"].includes(response.status)) {
      store.pollAgain(job);
    } else if (response.status === "completed") {
      try { store.complete(job, parseAnalysis(response, job.snapshot), response); }
      catch (error) { store.failed(job, error.message, { clearResponse: true }); }
    } else {
      store.failed(job, "OpenAI could not finish this report. Retry to request a new report.", { clearResponse: true });
    }
  }

  async function generate(job) {
    if (job.state === "generating") {
      if (!job.response_id) {
        store.failed(job, "The OpenAI submission was interrupted before its response ID was saved. Retry to request a report; the earlier request may already have been submitted.");
        return;
      }
      if (clock() - job.request_started > 60 * 60 * 1000) {
        store.failed(job, "The report has not completed within an hour. Retry to check the existing OpenAI response again.");
        return;
      }
      try {
        const reply = await ha.analysisBridge({ operation: "get", response_id: job.response_id });
        if (reply.status === 200) await acceptResponse(job, reply.body);
        else store.pollError(job, `Could not retrieve the OpenAI report (HTTP ${reply.status}). Check the HA secret and retry.`);
      } catch { store.pollError(job, "Could not retrieve the OpenAI report through Home Assistant. The existing response will be checked again."); }
      return;
    }

    let snapshot;
    let request;
    try {
      snapshot = job.snapshot ?? store.snapshot(job, await context());
      if (!store.current(job)) return;
      if (!snapshot.waterTests.length) throw new Error("This batch no longer contains any water results.");
      request = analysisRequest(snapshot, model, prompt);
    } catch (error) {
      store.failed(job, error.message);
      return;
    }
    if (!store.begin(job, snapshot, model)) return;
    let reply;
    try { reply = await ha.analysisBridge({ operation: "create", request, request_id: `${job.id}-${job.revision}` }); }
    catch {
      store.failed(job, "The OpenAI submission could not be confirmed. Retry to request a report; the earlier request may already have been submitted.");
      return;
    }
    if (reply.status < 200 || reply.status >= 300) {
      const message = `OpenAI rejected the analysis request (HTTP ${reply.status}). Check openai_project_key, API billing, and the configured model.`;
      if (reply.status === 429 || reply.status >= 500) store.rejected(job, message);
      else store.failed(job, message, { clearResponse: true });
      return;
    }
    if (!reply.body || !responseIdPattern.test(reply.body.id)) {
      store.failed(job, "OpenAI did not return a response ID. Retry to request a report.");
      return;
    }
    if (store.submitted(job, reply.body.id)) await acceptResponse(store.get(job.id), reply.body);
  }

  async function notifications() {
    const note = store.notification();
    if (!note) return;
    if (!store.notificationExists(note)) { store.notified(note, true); return; }
    try {
      const url = analysisLink(panelPath, note.entry_id);
      if (!/^notify\.[a-z0-9_]+$/.test(notifyService)) throw new Error("Configure a valid notify action.");
      await ha.notify(notifyService, {
        title: "Pond Diary — analiza wody",
        message: "Analiza wody jest gotowa. Dotknij, aby przeczytać raport.",
        data: { url, clickAction: url, tag: `pond-diary-analysis-${note.batch_id}` }
      });
      store.notified(note, true);
    } catch { store.notified(note, false, "Could not send the report notification. Check the analysis notify action and app path in the add-on configuration."); }
  }

  return {
    status: () => ({ enabled, model, notifyService, bridgeReady, bridgeError, ...store.status() }),
    async tick() {
      if (busy || !enabled) return;
      busy = true;
      try {
        const ready = await checkBridge();
        const job = store.due();
        if (!ready) {
          if (job) store.defer(job, bridgeError);
          return;
        }
        const cancellation = store.cancellation();
        if (cancellation) {
          try {
            const result = await ha.analysisBridge({ operation: "cancel", response_id: cancellation.response_id });
            store.cancelled(cancellation.response_id, result.status >= 200 && result.status < 300 || result.status === 404);
          } catch { store.cancelled(cancellation.response_id, false); }
        }
        if (job) await generate(job);
        await notifications();
      } catch {
        bridgeError = "The analysis worker could not complete its last check. It will try again.";
        console.error("Pond Diary analysis worker could not complete its last check.");
      } finally { busy = false; }
    }
  };
}
