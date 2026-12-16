const escape = value => String(value ?? "").replace(/[&<>"']/g, character => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[character]);

export function mountAnalysisStatus(root, { api, formatDate, onOpen, onReport }) {
  let loading = false;
  let latest;
  async function refresh() {
    if (loading) return;
    loading = true;
    try {
      const status = await api("analysis/status");
      const job = status.pending;
      let message = "";
      if (!status.enabled) message = "Automatic water analysis is disabled in the add-on configuration.";
      else if (job?.state === "waiting") message = `Next analysis: ${formatDate(job.due)}. Saving another result restarts the two-hour wait.`;
      else if (job?.state === "generating") message = "Preparing your Polish water analysis…";
      else if (job?.state === "failed") message = "The water analysis needs attention.";
      const error = status.enabled && (job?.error || status.bridgeError);
      const details = [
        message && `<strong>Water analysis</strong><p class="help">${escape(message)}</p>`,
        error && `<p class="help">${escape(error)}</p>`,
        status.notification?.error && `<p class="error">${escape(status.notification.error)}</p>`
      ].filter(Boolean).join("");
      const actions = [
        status.latest && `<button type="button" data-analysis-open="${status.latest.entryId}">Open last analysis</button>`,
        job?.state === "failed" && status.enabled && `<button type="button" data-analysis-retry="${job.id}">Retry analysis</button>`,
        status.notification?.state === "failed" && status.enabled && `<button type="button" data-analysis-retry="${status.notification.id}">Retry notification</button>`
      ].filter(Boolean).join("");
      root.innerHTML = details || actions ? `<div class="analysis-status">
        ${details ? `<div>${details}</div>` : ""}
        ${actions ? `<div class="actions">${actions}</div>` : ""}</div>` : "";
      if (status.latest?.entryId && latest !== status.latest.entryId) onReport(status.latest.entryId);
      latest = status.latest?.entryId;
    } catch { root.innerHTML = '<p class="help">Water analysis status is temporarily unavailable.</p>'; }
    finally { loading = false; }
  }
  root.addEventListener("click", async event => {
    const button = event.target.closest("button");
    if (button?.dataset.analysisOpen) onOpen(button.dataset.analysisOpen);
    if (button?.dataset.analysisRetry) {
      button.disabled = true;
      try { await api(`analysis/${button.dataset.analysisRetry}/retry`, "POST", {}); await refresh(); }
      catch (error) {
        const feedback = root.querySelector(".help, .error");
        if (feedback) feedback.textContent = error.message;
        button.disabled = false;
      }
    }
  });
  setInterval(() => { if (!document.hidden) void refresh(); }, 30000);
  void refresh();
}
