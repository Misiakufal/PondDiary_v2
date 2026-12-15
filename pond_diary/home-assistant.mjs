import { validEntityId } from "./pond-profile.mjs";
import { temperatureUnits } from "./public/pond-readings.mjs";
export { pondReadings } from "./public/pond-readings.mjs";

const timestamp = value => typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

export function isTemperatureEntity(entity) {
  return validEntityId(entity.entity_id, "temperature") && (entity.attributes?.device_class === "temperature" || temperatureUnits.has(entity.attributes?.unit_of_measurement));
}

export function isStatusEntity(entity) {
  return validEntityId(entity.entity_id, "filtration") && (entity.entity_id.split(".")[0] !== "sensor" || ["on", "off"].includes(entity.state));
}

function publicEntity(entity) {
  return {
    entityId: entity.entity_id,
    name: typeof entity.attributes?.friendly_name === "string" ? entity.attributes.friendly_name : entity.entity_id,
    state: typeof entity.state === "string" ? entity.state : "unknown",
    unit: typeof entity.attributes?.unit_of_measurement === "string" ? entity.attributes.unit_of_measurement : null,
    lastUpdated: timestamp(entity.last_updated),
    lastReported: timestamp(entity.last_reported),
    roles: [...(isTemperatureEntity(entity) ? ["temperature"] : []), ...(isStatusEntity(entity) ? ["filtration", "aeration", "uv"] : [])]
  };
}

export function createHomeAssistantClient({ token = process.env.SUPERVISOR_TOKEN, fetch: fetchApi = globalThis.fetch } = {}) {
  async function call(path, data) {
    if (!token) throw new Error("Home Assistant is unavailable.");
    const response = await fetchApi(`http://supervisor/core/api/${path}`, {
      method: data === undefined ? "GET" : "POST", redirect: "error", signal: AbortSignal.timeout(45000),
      headers: { Authorization: `Bearer ${token}`, ...(data === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(data === undefined ? {} : { body: JSON.stringify(data) })
    });
    if (!response.ok) throw new Error(`Home Assistant request failed (HTTP ${response.status}).`);
    return response.json();
  }
  return {
    async analysisBridge(data) {
      const result = await call("services/script/pond_diary_openai_bridge?return_response", data);
      const reply = result.service_response;
      if (!reply || !Number.isInteger(reply.status)) throw new Error("Install the Pond Diary analysis package in Home Assistant.");
      return reply;
    },
    async timeZone() {
      try {
        const zone = (await call("config")).time_zone;
        new Intl.DateTimeFormat("pl-PL", { timeZone: zone }).format();
        return zone || "UTC";
      } catch { return "UTC"; }
    },
    async notify(action, data) {
      if (!/^notify\.[a-z0-9_]+$/.test(action)) throw new Error("Invalid notification action.");
      await call(`services/notify/${action.split(".")[1]}`, data);
    },
    async entities() {
      const observedAt = new Date().toISOString();
      if (!token) return { available: false, observedAt, entities: [], error: "Entity readings are available when Pond Diary runs in Home Assistant." };
      try {
        const response = await fetchApi("http://supervisor/core/api/states", {
          headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000), redirect: "error"
        });
        if (!response.ok) throw new Error("Home Assistant request failed.");
        const data = await response.json();
        if (!Array.isArray(data)) throw new Error("Invalid Home Assistant response.");
        // Keep unavailable or malformed readings for explicitly entered IDs, too.
        // Only suitable candidates receive roles for the selector suggestions.
        const entities = data.filter(entity => entity && typeof entity.entity_id === "string" && (validEntityId(entity.entity_id, "temperature") || validEntityId(entity.entity_id, "filtration")))
          .map(publicEntity).sort((a, b) => a.name.localeCompare(b.name));
        return { available: true, observedAt, entities, error: null };
      } catch {
        return { available: false, observedAt, entities: [], error: "Could not read Home Assistant entities. Your saved profile is still available. Try refreshing the readings." };
      }
    }
  };
}
