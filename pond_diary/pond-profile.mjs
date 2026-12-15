import { entityRoles } from "./public/pond-readings.mjs";

export class ProfileValidationError extends Error {
  status = 400;
}

const temperatureDomains = new Set(["sensor", "input_number", "number"]);
const statusDomains = new Set(["switch", "input_boolean", "binary_sensor", "fan", "light", "sensor"]);

export function validEntityId(value, role) {
  if (!/^[a-z_]+\.[a-z0-9_]+$/.test(value) || value.length > 255) return false;
  return (role === "temperature" ? temperatureDomains : statusDomains).has(value.split(".")[0]);
}

export function emptyProfile() {
  return {
    schemaVersion: 1,
    volumeLitres: null,
    volumeEstimated: false,
    fish: [],
    filtration: { details: "", pumpFlowLitresPerHour: null },
    uv: { installed: null, wattage: null },
    aeration: { installed: null, schedule: "" },
    notes: "",
    entities: { temperature: "", filtration: "", aeration: "", uv: "" }
  };
}

function invalid(message) {
  throw new ProfileValidationError(message);
}

function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(`Enter valid ${label}.`);
  return value;
}

function text(value, label, max = 2000) {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.trim().length > max) invalid(`${label} must be text of up to ${max} characters.`);
  return value.trim();
}

function number(value, label, minimum = 0, integer = false) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > Number.MAX_SAFE_INTEGER || (integer && !Number.isInteger(value))) {
    invalid(`Enter a valid ${label}${integer ? " as a whole number" : ""}.`);
  }
  return value;
}

function boolean(value, label, fallback = null) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") invalid(`Choose a valid ${label}.`);
  return value;
}

export function validateProfile(data) {
  object(data, "pond profile");
  if (data.schemaVersion !== undefined && data.schemaVersion !== 1) invalid("Unsupported pond profile version.");
  const filtration = object(data.filtration ?? {}, "filtration details");
  const uv = object(data.uv ?? {}, "UV details");
  const aeration = object(data.aeration ?? {}, "aeration details");
  const entities = object(data.entities ?? {}, "Home Assistant entities");
  if (data.fish !== undefined && (!Array.isArray(data.fish) || data.fish.length > 50)) invalid("Add up to 50 fish species.");
  return {
    schemaVersion: 1,
    volumeLitres: number(data.volumeLitres, "pond volume greater than zero", Number.MIN_VALUE),
    volumeEstimated: boolean(data.volumeEstimated, "volume estimate", false),
    fish: (data.fish ?? []).map(row => {
      object(row, "fish details");
      const species = text(row.species, "Fish species", 120);
      if (!species) invalid("Enter a species for each fish row, or remove the row.");
      return { species, count: number(row.count, "fish count", 1, true), size: text(row.size, "Fish size", 120) };
    }),
    filtration: {
      details: text(filtration.details, "Filtration details"),
      pumpFlowLitresPerHour: number(filtration.pumpFlowLitresPerHour, "pump flow")
    },
    uv: { installed: boolean(uv.installed, "UV installation status"), wattage: number(uv.wattage, "UV wattage greater than zero", Number.MIN_VALUE) },
    aeration: { installed: boolean(aeration.installed, "aeration installation status"), schedule: text(aeration.schedule, "Aeration schedule", 500) },
    notes: text(data.notes, "Additional context", 4000),
    entities: Object.fromEntries(entityRoles.map(role => {
      const value = text(entities[role], `${role} entity ID`, 255);
      if (value && !validEntityId(value, role)) invalid(`Enter a valid ${role} entity ID, or leave it blank.`);
      return [role, value];
    }))
  };
}
