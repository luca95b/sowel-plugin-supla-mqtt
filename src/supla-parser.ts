/**
 * SUPLA MQTT topic and payload parsing. Pure functions, no I/O.
 *
 * Topics used (as published by SUPLA, observed on a Comelit WTHE001):
 *   supla/<hash>/devices/<dev>/channels/<ch>/state/<prop>   channel state
 *   supla/<hash>/devices/<dev>/channels/<ch>/set/<prop>     commands (never read, only published)
 *   supla/<hash>/devices/<dev>/channels/<ch>/function       e.g. HVAC_THERMOSTAT
 *   supla/<hash>/devices/<dev>/name                         e.g. Comelit WTHE001
 */

const CHANNEL_RE = /^supla\/([^/]+)\/devices\/(\d+)\/channels\/(\d+)\/(?:(state|set)\/([^/]+)|(function))$/;
const DEVICE_NAME_RE = /^supla\/[^/]+\/devices\/(\d+)\/name$/;
const NUMBER_RE = /^-?\d+(\.\d+)?$/;
const MAX_TEXT = 256;
/** SUPLA's payload for a property the channel does not have. */
const NULL_PAYLOAD = "(null)";

export type SuplaTopic =
  | { kind: "state" | "set"; hash: string; deviceId: string; channelId: string; prop: string }
  | { kind: "function"; hash: string; deviceId: string; channelId: string }
  | { kind: "name"; deviceId: string };

export type SuplaValue =
  | { type: "number"; value: number }
  | { type: "boolean"; value: boolean }
  | { type: "text"; value: string };

export interface DataDef {
  key: string;
  type: string;
  category: string;
  unit?: string;
}

/**
 * Props whose meaning is confirmed by a broker dump. Every other prop
 * (`mode`, `action`, `is_on`, `percentage`, ...) is exposed as `generic`.
 */
const KNOWN_PROPS: Record<string, { category: string; unit?: string }> = {
  temperature: { category: "temperature", unit: "°C" },
  humidity: { category: "humidity", unit: "%" },
  temperature_setpoint: { category: "setpoint", unit: "°C" },
  temperature_setpoint_heat: { category: "setpoint", unit: "°C" },
  temperature_setpoint_cool: { category: "setpoint", unit: "°C" },
  // `mode` (auto = schedule, heat = manual, off) and `action` (idle, heating, off) stay generic:
  // SUPLA's `auto` is the schedule, not Sowel's heat/cool `auto` (spec 177).
};

export function parseTopic(topic: string): SuplaTopic | null {
  const c = CHANNEL_RE.exec(topic);
  if (c) {
    if (c[6]) return { kind: "function", hash: c[1], deviceId: c[2], channelId: c[3] };
    return { kind: c[4] as "state" | "set", hash: c[1], deviceId: c[2], channelId: c[3], prop: c[5] };
  }
  const d = DEVICE_NAME_RE.exec(topic);
  return d ? { kind: "name", deviceId: d[1] } : null;
}

export function parseText(payload: Buffer): string {
  return payload.toString("utf8").trim().slice(0, MAX_TEXT);
}

/** Plain-text payload → typed value. Empty or `(null)` → null (nothing to store). */
export function parseValue(payload: Buffer): SuplaValue | null {
  const s = parseText(payload);
  if (s === "" || s === NULL_PAYLOAD) return null;
  if (NUMBER_RE.test(s)) return { type: "number", value: Number(s) };
  if (s === "true" || s === "false") return { type: "boolean", value: s === "true" };
  return { type: "text", value: s };
}

export function describeProp(prop: string, v: SuplaValue): DataDef {
  const known = KNOWN_PROPS[prop];
  return {
    key: prop,
    type: v.type,
    category: known?.category ?? "generic",
    ...(known?.unit ? { unit: known.unit } : {}),
  };
}

/** Stable Sowel source id for a SUPLA channel. */
export function sourceDeviceId(deviceId: string, channelId: string): string {
  return `supla-${deviceId}-${channelId}`;
}

/** `execute_action` payloads for an HVAC channel (supla-core mqtt_abstract_value_setter.cpp). */
export const MODE_COMMANDS = ["auto", "heat", "off"] as const;

/**
 * Order → MQTT command, validated. Throws on anything SUPLA would not accept
 * or that is outside the configured setpoint bounds.
 */
export function buildCommand(
  base: string,
  key: string,
  value: unknown,
  bounds: { min: number; max: number },
): { topic: string; payload: string } {
  if (key === "temperature_setpoint") {
    const t = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(t) || t < bounds.min || t > bounds.max) {
      throw new Error(`Setpoint ${String(value)} outside ${bounds.min}–${bounds.max} °C`);
    }
    return { topic: `${base}/set/temperature_setpoint`, payload: t.toFixed(2) };
  }
  if (key === "mode") {
    if (!(MODE_COMMANDS as readonly unknown[]).includes(value)) throw new Error(`Unknown mode ${String(value)}`);
    return { topic: `${base}/execute_action`, payload: value as string };
  }
  throw new Error(`Unknown order ${key}`);
}
