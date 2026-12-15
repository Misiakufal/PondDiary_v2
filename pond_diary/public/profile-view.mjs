import { entityRoles, pondReadings } from "./pond-readings.mjs";

const labels = { temperature: "Water temperature", filtration: "Filtration status", aeration: "Aerator status", uv: "UV status" };
const statusLabels = {
  not_configured: "No entity selected", connection_error: "Home Assistant unavailable", not_found: "Entity not found",
  unavailable: "Unavailable", unknown: "Unknown", invalid: "Invalid temperature or unit"
};
const escape = value => String(value ?? "").replace(/[&<>"']/g, character => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[character]);
const numberField = (name, label, value, min = 0, step = "any") => `<label>${label}<input type="number" name="${name}" min="${min}" step="${step}" value="${escape(value)}" placeholder="Unknown"></label>`;
const installedField = (name, value) => `<label>Installed<select name="${name}">${[[null, "Unknown"], [true, "Yes"], [false, "No"]].map(([key, label]) =>
  `<option value="${key ?? ""}" ${key === value ? "selected" : ""}>${label}</option>`).join("")}</select></label>`;

function fishRow(fish = {}) {
  return `<div class="fish-row">
    <label>Species<input name="fishSpecies" maxlength="120" required value="${escape(fish.species)}" placeholder="e.g. Koi"></label>
    ${numberField("fishCount", "Approximate count", fish.count, 1, "1")}
    <label>Approximate size<input name="fishSize" maxlength="120" value="${escape(fish.size)}" placeholder="e.g. 20–30 cm"></label>
    <button type="button" class="danger" data-profile-action="remove-fish" aria-label="Remove fish species">Remove</button>
  </div>`;
}

function collectProfile(form) {
  const data = new FormData(form);
  const value = name => data.get(name).trim();
  const number = name => value(name) === "" ? null : Number(value(name));
  const installed = name => value(name) === "" ? null : value(name) === "true";
  return {
    schemaVersion: 1,
    volumeLitres: number("volumeLitres"), volumeEstimated: data.has("volumeEstimated"),
    fish: [...form.querySelectorAll(".fish-row")].map(row => ({
      species: row.querySelector('[name="fishSpecies"]').value.trim(),
      count: row.querySelector('[name="fishCount"]').value === "" ? null : Number(row.querySelector('[name="fishCount"]').value),
      size: row.querySelector('[name="fishSize"]').value.trim()
    })),
    filtration: { details: value("filtrationDetails"), pumpFlowLitresPerHour: number("pumpFlow") },
    uv: { installed: installed("uvInstalled"), wattage: number("uvWattage") },
    aeration: { installed: installed("aerationInstalled"), schedule: value("aerationSchedule") },
    notes: value("notes"), entities: Object.fromEntries(entityRoles.map(role => [role, value(`entity_${role}`)]))
  };
}

export function mountPondProfile(root, { api, formatDate, onSaved }) {
  let disposed = false;
  let saved;
  let saving = false;
  let refreshing = false;
  let dirty = false;
  let source = { available: false, entities: [], error: "Loading Home Assistant readings…" };

  root.innerHTML = '<p class="empty" role="status">Loading your pond profile…</p>';
  root.setAttribute("aria-busy", "true");

  function markDirty() {
    if (saving || !saved) return;
    dirty = true;
    root.querySelector("#profile-save-status").textContent = "Unsaved changes.";
    root.querySelector('[data-profile-action="discard"]').disabled = false;
    updateReadings();
  }

  function updateReadings() {
    const form = root.querySelector("#pond-profile-form");
    if (!form) return;
    const profile = { entities: Object.fromEntries(entityRoles.map(role => [role, form.elements[`entity_${role}`].value.trim()])) };
    const readings = pondReadings(profile, source);
    for (const role of entityRoles) {
      const output = root.querySelector(`[data-reading="${role}"]`);
      const reading = readings[role];
      output.dataset.status = reading.status;
      output.querySelector("strong").textContent = reading.status === "ok"
        ? role === "temperature" ? `${reading.value} ${reading.unit}` : reading.value ? "On" : "Off"
        : statusLabels[reading.status];
      output.querySelector(".help").textContent = reading.lastUpdated
        ? `Updated ${formatDate(reading.lastUpdated)}` : "";
    }
    root.querySelector("#ha-connection").textContent = source.available
      ? `Readings checked ${formatDate(source.observedAt)}. Refreshed every 30 seconds while this page is open.` : source.error;
  }

  function updateEntityOptions() {
    for (const kind of ["temperature", "status"]) {
      root.querySelector(`#${kind}-entities`).innerHTML = source.entities.filter(entity => entity.roles.includes(kind === "temperature" ? "temperature" : "filtration"))
        .map(entity => `<option value="${escape(entity.entityId)}">${escape(entity.name)}</option>`).join("");
    }
  }

  function render() {
    const p = saved.profile;
    dirty = false;
    root.innerHTML = `<form id="pond-profile-form" class="profile-form">
      <p class="help">Save the details you know. Leave other fields blank. This profile will provide context for future water analysis.</p>
      <div class="profile-grid">
        <fieldset class="profile-section"><legend>Pond</legend>
          ${numberField("volumeLitres", "Pond volume (L)", p.volumeLitres, "0.01")}
          <label class="inline-check"><input type="checkbox" name="volumeEstimated" ${p.volumeEstimated ? "checked" : ""}> Volume is estimated</label>
        </fieldset>
        <fieldset class="profile-section"><legend>Filtration</legend>
          <label>Mechanical and biological filtration<textarea name="filtrationDetails" rows="3" maxlength="2000" placeholder="Filter model, media, and setup">${escape(p.filtration.details)}</textarea></label>
          ${numberField("pumpFlow", "Pump flow (L/h)", p.filtration.pumpFlowLitresPerHour)}
        </fieldset>
        <fieldset class="profile-section profile-wide"><legend>Fish</legend>
          <p class="help">Add a row for each species. Count and size are optional.</p>
          <div id="profile-fish">${p.fish.map(fishRow).join("")}</div>
          <p class="help" id="fish-empty" ${p.fish.length ? "hidden" : ""}>No fish species recorded.</p>
          <div><button type="button" data-profile-action="add-fish">Add species</button></div>
        </fieldset>
        <fieldset class="profile-section"><legend>UV clarifier</legend>
          ${installedField("uvInstalled", p.uv.installed)}
          ${numberField("uvWattage", "Power (W)", p.uv.wattage, "0.01")}
        </fieldset>
        <fieldset class="profile-section"><legend>Aeration</legend>
          ${installedField("aerationInstalled", p.aeration.installed)}
          <label>Operating schedule or details<textarea name="aerationSchedule" rows="2" maxlength="500" placeholder="e.g. Continuous, with extra aeration in summer">${escape(p.aeration.schedule)}</textarea></label>
        </fieldset>
        <fieldset class="profile-section profile-wide"><legend>Home Assistant readings</legend>
          <p class="help">Select or enter entity IDs. Equipment status comes from on/off entities; temperature requires a temperature sensor. These mappings only read states.</p>
          <div class="entity-grid">${entityRoles.map(role => `<div class="entity-field">
            <label>${labels[role]}<input name="entity_${role}" list="${role === "temperature" ? "temperature" : "status"}-entities" maxlength="255" pattern="[a-z_]+[.][a-z0-9_]+" value="${escape(p.entities[role])}" placeholder="${role === "temperature" ? "sensor.pond_temperature" : `switch.pond_${role}`}" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
            <div class="entity-reading" data-reading="${role}" role="status"><strong></strong><span class="help"></span></div>
          </div>`).join("")}</div>
          <datalist id="temperature-entities"></datalist><datalist id="status-entities"></datalist>
          <div class="actions"><button type="button" data-profile-action="refresh">Refresh readings</button><span class="help" id="ha-connection"></span></div>
        </fieldset>
        <fieldset class="profile-section profile-wide"><legend>Additional context</legend>
          <label>Plants, shade, feeding, and recurring issues<textarea name="notes" rows="4" maxlength="4000" placeholder="Anything else that could help explain water conditions">${escape(p.notes)}</textarea></label>
        </fieldset>
      </div>
      <p class="error" id="profile-error" role="alert" hidden></p>
      <div class="profile-save"><div class="actions"><button type="submit" class="primary">Save profile</button>
        <button type="button" data-profile-action="discard" disabled>Discard changes</button></div>
        <p class="help" id="profile-save-status" role="status">${saved.updatedAt ? `Saved ${formatDate(saved.updatedAt)}` : "Profile not saved yet."}</p>
      </div>
    </form>`;
    updateEntityOptions();
    updateReadings();
  }

  async function load() {
    const results = await Promise.allSettled([api("pond-profile"), api("home-assistant/entities")]);
    if (disposed) return;
    root.setAttribute("aria-busy", "false");
    if (results[0].status === "rejected") {
      root.innerHTML = '<p class="error" role="alert">Could not load the pond profile.</p><button type="button" data-profile-action="retry">Try again</button>';
      return;
    }
    saved = results[0].value;
    source = results[1].status === "fulfilled" ? results[1].value : { available: false, entities: [], error: "Could not read Home Assistant entities. Try refreshing the readings." };
    render();
  }

  async function refreshReadings() {
    if (refreshing || saving || !saved || disposed) return;
    refreshing = true;
    const button = root.querySelector('[data-profile-action="refresh"]');
    button.disabled = true;
    try {
      source = await api("home-assistant/entities");
    } catch {
      source = { available: false, entities: [], error: "Could not read Home Assistant entities. Try refreshing the readings." };
    } finally {
      refreshing = false;
      if (!disposed) {
        updateEntityOptions();
        updateReadings();
        // Saving or discarding can replace the original button while this request runs.
        root.querySelector('[data-profile-action="refresh"]').disabled = saving;
      }
    }
  }

  async function submit(event) {
    if (event.target.id !== "pond-profile-form") return;
    event.preventDefault();
    if (saving) return;
    const form = event.target;
    const profile = collectProfile(form);
    const message = form.querySelector("#profile-error");
    saving = true;
    message.hidden = true;
    form.setAttribute("aria-busy", "true");
    const controls = [...form.querySelectorAll("input, textarea, select, button")];
    const disabled = controls.map(control => control.disabled);
    controls.forEach(control => { control.disabled = true; });
    form.querySelector('[type="submit"]').textContent = "Saving…";
    try {
      const result = await api("pond-profile", "PUT", { profile, revision: saved.revision });
      if (disposed) return;
      saved = result;
      render();
      onSaved("Pond profile saved.");
      root.querySelector('[type="submit"]').focus();
    } catch (exception) {
      if (disposed) return;
      message.textContent = exception.message;
      message.hidden = false;
    } finally {
      saving = false;
      controls.forEach((control, index) => { control.disabled = disabled[index]; });
      form.removeAttribute("aria-busy");
      form.querySelector('[type="submit"]').textContent = "Save profile";
      if (!disposed) root.querySelector('[data-profile-action="refresh"]').disabled = refreshing;
    }
  }

  function click(event) {
    const button = event.target.closest("[data-profile-action]");
    if (!button || button.disabled) return;
    switch (button.dataset.profileAction) {
      case "retry": void load(); break;
      case "refresh": void refreshReadings(); break;
      case "discard": render(); break;
      case "add-fish": {
        const rows = root.querySelector("#profile-fish");
        if (rows.children.length >= 50) return;
        rows.insertAdjacentHTML("beforeend", fishRow());
        rows.lastElementChild.querySelector("input").focus();
        root.querySelector("#fish-empty").hidden = true;
        markDirty();
        break;
      }
      case "remove-fish": {
        const row = button.closest(".fish-row");
        const next = row.nextElementSibling ?? row.previousElementSibling;
        row.remove();
        root.querySelector("#fish-empty").hidden = root.querySelector("#profile-fish").children.length > 0;
        (next?.querySelector("input") ?? root.querySelector('[data-profile-action="add-fish"]')).focus();
        markDirty();
        break;
      }
    }
  }

  function beforeUnload(event) {
    if (dirty || saving) { event.preventDefault(); event.returnValue = ""; }
  }
  root.addEventListener("submit", submit);
  root.addEventListener("input", markDirty);
  root.addEventListener("change", markDirty);
  root.addEventListener("click", click);
  window.addEventListener("beforeunload", beforeUnload);
  const timer = setInterval(() => { if (!document.hidden) void refreshReadings(); }, 30000);
  void load();
  return {
    canLeave: () => !saving && (!dirty || window.confirm("Leave the pond profile and discard unsaved changes?")),
    dispose() {
      disposed = true;
      clearInterval(timer);
      root.removeEventListener("submit", submit);
      root.removeEventListener("input", markDirty);
      root.removeEventListener("change", markDirty);
      root.removeEventListener("click", click);
      window.removeEventListener("beforeunload", beforeUnload);
    }
  };
}
