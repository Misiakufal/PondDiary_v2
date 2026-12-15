export const entityRoles = ["temperature", "filtration", "aeration", "uv"];
export const temperatureUnits = new Set(["°C", "°F", "K"]);

// Used both by the profile preview and by future analysis snapshots.
export function pondReadings(profile, source) {
  const byId = new Map(source.entities.map(entity => [entity.entityId, entity]));
  return Object.fromEntries(entityRoles.map(role => {
    const entityId = profile.entities[role];
    const reading = { entityId: entityId || null, status: "not_configured", value: null, unit: null, lastUpdated: null, lastReported: null };
    if (!entityId) return [role, reading];
    const entity = byId.get(entityId);
    if (!source.available) reading.status = "connection_error";
    else if (!entity) reading.status = "not_found";
    else {
      Object.assign(reading, { name: entity.name, state: entity.state, lastUpdated: entity.lastUpdated, lastReported: entity.lastReported });
      if (["unavailable", "unknown"].includes(entity.state)) reading.status = entity.state;
      else if (role === "temperature") {
        const value = entity.state.trim() ? Number(entity.state) : NaN;
        reading.unit = entity.unit;
        if (Number.isFinite(value) && temperatureUnits.has(entity.unit)) {
          reading.status = "ok";
          reading.value = value;
          reading.valueCelsius = entity.unit === "°F" ? (value - 32) * 5 / 9 : entity.unit === "K" ? value - 273.15 : value;
        } else reading.status = "invalid";
      } else if (["on", "off"].includes(entity.state)) {
        reading.status = "ok";
        reading.value = entity.state === "on";
      } else reading.status = "unknown";
    }
    return [role, reading];
  }));
}
