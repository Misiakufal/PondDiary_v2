import { parameters } from "./parameters.mjs";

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
      let message = "A Polish report is prepared two hours after the last saved water result.";
      if (!status.enabled) message = "Automatic water analysis is disabled in the add-on configuration.";
      else if (job?.state === "waiting") message = `Next analysis: ${formatDate(job.due)}. Saving another result restarts the two-hour wait.`;
      else if (job?.state === "generating") message = "Preparing your Polish water analysis…";
      else if (job?.state === "failed") message = "The water analysis needs attention.";
      root.innerHTML = `<div class="analysis-status"><div><strong>Water analysis</strong><p class="help">${escape(message)}</p>
        ${status.enabled && (job?.error || status.bridgeError) ? `<p class="help">${escape(job?.error || status.bridgeError)}</p>` : ""}
        ${status.notification?.error ? `<p class="error">${escape(status.notification.error)}</p>` : ""}</div>
        <div class="actions">${status.latest ? `<button type="button" data-analysis-open="${status.latest.entryId}">Open last analysis</button>` : ""}
        ${job?.state === "failed" && status.enabled ? `<button type="button" data-analysis-retry="${job.id}">Retry analysis</button>` : ""}
        ${status.notification?.state === "failed" && status.enabled ? `<button type="button" data-analysis-retry="${status.notification.id}">Retry notification</button>` : ""}</div></div>`;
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
      catch (error) { root.querySelector(".help").textContent = error.message; button.disabled = false; }
    }
  });
  setInterval(() => { if (!document.hidden) void refresh(); }, 30000);
  void refresh();
}

export function contextMarkup(snapshot, formatDate) {
  const p = snapshot.pondContext.profile;
  const known = value => value === null || value === undefined || value === "" ? "Nie podano" : String(value);
  const installed = value => value === null ? "Nie podano" : value ? "Tak" : "Nie";
  const line = (label, value) => `<p><strong>${label}:</strong> ${escape(known(value))}</p>`;
  const readingLabels = { temperature: "Temperatura", filtration: "Filtracja", aeration: "Napowietrzanie", uv: "UV" };
  const states = { not_configured: "Brak przypisanej encji", not_found: "Nie znaleziono encji", unavailable: "Niedostępna", unknown: "Stan nieznany", invalid: "Nieprawidłowy odczyt", connection_error: "Brak połączenia z HA" };
  return `<div class="analysis-context" lang="pl">
    ${line("Dane zebrano", formatDate(snapshot.capturedAt))}
    <h3>Profil stawu</h3>
    ${line("Objętość", p.volumeLitres === null ? null : `${p.volumeLitres} L${p.volumeEstimated ? " (szacunkowa)" : ""}`)}
    ${line("Ryby", p.fish.map(fish => [fish.species, fish.count === null ? null : `${fish.count} szt.`, fish.size].filter(Boolean).join(" · ")).join("; "))}
    ${line("Filtracja", p.filtration.details)}${line("Przepływ pompy", p.filtration.pumpFlowLitresPerHour === null ? null : `${p.filtration.pumpFlowLitresPerHour} L/h`)}
    ${line("Zainstalowane UV", installed(p.uv.installed))}${line("Moc UV", p.uv.wattage === null ? null : `${p.uv.wattage} W`)}
    ${line("Zainstalowane napowietrzanie", installed(p.aeration.installed))}${line("Harmonogram napowietrzania", p.aeration.schedule)}${line("Dodatkowe informacje", p.notes)}
    <h3>Odczyty Home Assistant</h3>
    ${Object.entries(snapshot.pondContext.readings).map(([role, reading]) => line(readingLabels[role], [reading.status === "ok"
      ? role === "temperature" ? `${reading.value} ${reading.unit}` : reading.value ? "Włączone" : "Wyłączone" : states[reading.status],
      reading.entityId, reading.lastReported ? `Raportowano: ${formatDate(reading.lastReported)}` : reading.lastUpdated ? `Aktualizacja: ${formatDate(reading.lastUpdated)}` : null].filter(Boolean).join(" · "))).join("")}
    <h3>Wyniki badań</h3>
    ${snapshot.waterTests.map(test => line(`${parameters[test.parameter].label} · ${test.value}${test.unit ? ` ${test.unit}` : ""}`,
      `Pomiar: ${formatDate(test.measuredAt)} · Zapis: ${formatDate(test.lastSavedAt)}${test.notes ? ` · ${test.notes}` : ""}`)).join("")}
    <h3>Zabiegi</h3>
    ${line("Okres", `${formatDate(snapshot.treatmentPeriod.from)} – ${formatDate(snapshot.treatmentPeriod.to)}`)}
    ${snapshot.treatments.length ? snapshot.treatments.map(item => line(item.productName, [formatDate(item.occurred), item.dose, item.notes, item.libraryDescription].filter(Boolean).join(" · "))).join("") : "<p>Brak zapisanych zabiegów w tym okresie.</p>"}
  </div>`;
}
