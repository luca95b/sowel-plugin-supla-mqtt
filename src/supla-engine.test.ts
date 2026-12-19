import { describe, it, expect, beforeEach } from "vitest";
import { SuplaEngine } from "./supla-engine.js";
import type { DeviceManager, Logger } from "./supla-engine.js";
import { buildCommand, parseTopic, parseValue } from "./supla-parser.js";
import { COMELIT_DUMP, dumpMessages } from "./__fixtures__/comelit-wthe001.js";

const INTEG = "supla_mqtt";
const BASE = "supla/HASH/devices/426/channels/3081";

const silentLogger: Logger = {
  child: () => silentLogger,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

interface Discovered {
  friendlyName: string;
  model: string;
  orders: { key: string; category?: string; min?: number; max?: number; enumValues?: string[] }[];
  data: { key: string; type: string; category: string; unit?: string }[];
}

class StubDeviceManager implements DeviceManager {
  discoveries: Discovered[] = [];
  updates: { sid: string; payload: Record<string, unknown> }[] = [];
  statuses: { sid: string; status: string }[] = [];
  existing: { id: string; integrationId: string; sourceDeviceId: string }[] = [];
  existingData = new Map<string, { key: string; type: string; category: string; unit?: string }[]>();

  upsertFromDiscovery(_i: string, _s: string, discovered: unknown): void {
    this.discoveries.push(discovered as Discovered);
  }
  updateDeviceData(_i: string, sid: string, payload: Record<string, unknown>): void {
    this.updates.push({ sid, payload });
  }
  updateDeviceStatus(_i: string, sid: string, status: string): void {
    this.statuses.push({ sid, status });
  }
  getAll() {
    return this.existing;
  }
  getDeviceData(id: string) {
    return this.existingData.get(id) ?? [];
  }
  removed: string[] = [];
  markRemoved(_i: string, sid: string): void {
    this.removed.push(sid);
  }
  /** Last discovery per device, as Sowel would hold it. */
  devices(): Map<string, Discovered> {
    return new Map(this.discoveries.map((d) => [d.friendlyName, d]));
  }
}

const noopMqtt = { subscribe: () => {}, publish: () => {}, isConnected: () => true };

class RecordingMqtt {
  published: { topic: string; payload: string }[] = [];
  connected = true;
  subscribe() {}
  publish(topic: string, payload: string | Buffer) {
    this.published.push({ topic, payload: payload.toString() });
  }
  isConnected() {
    return this.connected;
  }
}
const buf = (s: string) => Buffer.from(s);

describe("parseTopic", () => {
  it("parses state, set, function and device name topics", () => {
    expect(parseTopic(`${BASE}/state/temperature_setpoint`)).toEqual({
      kind: "state", hash: "HASH", deviceId: "426", channelId: "3081", prop: "temperature_setpoint",
    });
    expect(parseTopic(`${BASE}/set/temperature_setpoint`)?.kind).toBe("set");
    expect(parseTopic(`${BASE}/function`)).toEqual({ kind: "function", hash: "HASH", deviceId: "426", channelId: "3081" });
    expect(parseTopic("supla/HASH/devices/426/name")).toEqual({ kind: "name", deviceId: "426" });
  });
  it("rejects every other topic", () => {
    expect(parseTopic(`${BASE}/type`)).toBeNull();
    expect(parseTopic(`${BASE}/hidden`)).toBeNull();
    expect(parseTopic("supla/HASH/devices/426/soft_ver")).toBeNull();
    expect(parseTopic(`${BASE}/state/a/b`)).toBeNull();
    expect(parseTopic("shelly/x/status")).toBeNull();
  });
});

describe("parseValue", () => {
  it("types the payloads SUPLA sends", () => {
    expect(parseValue(buf("18.50"))).toEqual({ type: "number", value: 18.5 });
    expect(parseValue(buf("56.050000"))).toEqual({ type: "number", value: 56.05 });
    expect(parseValue(buf("false"))).toEqual({ type: "boolean", value: false });
    expect(parseValue(buf("idle"))).toEqual({ type: "text", value: "idle" });
  });
  it("treats (null) and empty payloads as no value", () => {
    expect(parseValue(buf("(null)"))).toBeNull();
    expect(parseValue(buf("  "))).toBeNull();
  });
  it("truncates long text", () => {
    const v = parseValue(buf("x".repeat(1000)));
    expect(v?.type === "text" && v.value.length).toBe(256);
  });
});

describe("SuplaEngine on the Comelit WTHE001 dump", () => {
  let dm: StubDeviceManager;

  beforeEach(() => {
    dm = new StubDeviceManager();
    const engine = new SuplaEngine(INTEG, noopMqtt, dm, silentLogger);
    engine.start("supla/#");
    for (const [topic, payload] of dumpMessages(COMELIT_DUMP)) engine.dispatch(topic, payload);
  });

  it("creates one device per channel with a value, none for the binary sensor", () => {
    expect([...dm.devices().keys()].sort()).toEqual(["supla-426-3081", "supla-426-3082", "supla-426-3083"]);
  });

  it("maps the thermostat channel", () => {
    const d = dm.devices().get("supla-426-3081")!;
    expect(d.model).toBe("Comelit WTHE001 · HVAC_THERMOSTAT");
    expect(d.data).toEqual([
      { key: "mode", type: "text", category: "generic" },
      { key: "action", type: "text", category: "generic" },
      { key: "temperature_setpoint", type: "number", category: "setpoint", unit: "°C" },
      { key: "is_on", type: "boolean", category: "generic" },
    ]);
  });

  it("maps the humidity and temperature sensor", () => {
    const d = dm.devices().get("supla-426-3082")!;
    expect(d.model).toBe("Comelit WTHE001 · HUMIDITYANDTEMPERATURE");
    expect(d.data).toEqual([
      { key: "humidity", type: "number", category: "humidity", unit: "%" },
      { key: "temperature", type: "number", category: "temperature", unit: "°C" },
    ]);
  });

  it("pushes the latest values and never stores (null) or connected as data", () => {
    const last = (sid: string, key: string) =>
      dm.updates.filter((u) => u.sid === sid && key in u.payload).at(-1)?.payload[key];
    expect(last("supla-426-3081", "temperature_setpoint")).toBe(18.5);
    expect(last("supla-426-3082", "temperature")).toBe(20.391);
    expect(last("supla-426-3082", "humidity")).toBe(56.091);
    const keys = new Set(dm.updates.flatMap((u) => Object.keys(u.payload)));
    expect(keys.has("connected")).toBe(false);
    expect(keys.has("percentage")).toBe(false);
    expect(keys.has("temperature_setpoint_cool")).toBe(false);
  });

  it("reports connected as the device status", () => {
    expect(dm.statuses.filter((s) => s.sid === "supla-426-3081").every((s) => s.status === "online")).toBe(true);
  });
});

describe("SuplaEngine", () => {
  let dm: StubDeviceManager;
  let engine: SuplaEngine;

  beforeEach(() => {
    dm = new StubDeviceManager();
    engine = new SuplaEngine(INTEG, noopMqtt, dm, silentLogger);
    engine.start("supla/#");
  });

  it("re-discovers only on a new prop or new metadata", () => {
    engine.dispatch(`${BASE}/state/temperature_setpoint`, buf("21"));
    engine.dispatch(`${BASE}/state/temperature_setpoint`, buf("22"));
    expect(dm.discoveries).toHaveLength(1);
    engine.dispatch(`${BASE}/function`, buf("HVAC_THERMOSTAT"));
    engine.dispatch(`${BASE}/function`, buf("HVAC_THERMOSTAT"));
    expect(dm.discoveries).toHaveLength(2);
    expect(dm.discoveries[1].model).toBe("Device 426 · HVAC_THERMOSTAT");
  });

  it("keeps a channel offline when SUPLA says it is disconnected, even as data arrives", () => {
    engine.dispatch(`${BASE}/state/connected`, buf("false"));
    engine.dispatch(`${BASE}/state/temperature_setpoint`, buf("20"));
    expect(dm.statuses.at(-1)).toEqual({ sid: "supla-426-3081", status: "offline" });
  });

  it("passes the observed thermostat transitions through as-is", () => {
    // Real sequence from the app: schedule → manual heat → heating → off → back to schedule.
    const seq: [string, string][] = [
      ["mode", "auto"], ["action", "idle"], ["temperature_setpoint", "18.50"], ["is_on", "false"],
      ["mode", "heat"], ["temperature_setpoint", "20.69"], ["action", "heating"], ["is_on", "true"],
      ["mode", "off"], ["action", "off"], ["is_on", "false"],
      ["mode", "auto"], ["action", "idle"], ["temperature_setpoint", "18.50"],
    ];
    for (const [prop, value] of seq) engine.dispatch(`${BASE}/state/${prop}`, buf(value));
    expect(dm.discoveries).toHaveLength(4);
    expect(dm.updates.map((u) => Object.values(u.payload)[0])).toEqual([
      "auto", "idle", 18.5, false, "heat", 20.69, "heating", true, "off", "off", false, "auto", "idle", 18.5,
    ]);
  });

  it("never exposes an ignored channel", () => {
    const filtered = new SuplaEngine(INTEG, noopMqtt, dm, silentLogger, { ignoredChannels: new Set(["3083"]) });
    filtered.start("supla/#");
    for (const [topic, payload] of dumpMessages(COMELIT_DUMP)) filtered.dispatch(topic, payload);
    expect([...dm.devices().keys()].sort()).toEqual(["supla-426-3081", "supla-426-3082"]);
    expect(dm.statuses.some((s) => s.sid === "supla-426-3083")).toBe(false);
  });

  it("removes the device of a channel ignored after its discovery", () => {
    dm.existing = [
      { id: "d1", integrationId: INTEG, sourceDeviceId: "supla-426-3081" },
      { id: "d3", integrationId: INTEG, sourceDeviceId: "supla-426-3083" },
    ];
    const filtered = new SuplaEngine(INTEG, noopMqtt, dm, silentLogger, { ignoredChannels: new Set(["3083"]) });
    filtered.start("supla/#");
    expect(dm.removed).toEqual(["supla-426-3083"]);
    filtered.setAllStatus("offline");
    expect(dm.statuses.map((s) => s.sid)).toEqual(["supla-426-3081"]);
  });

  it("ignores set topics", () => {
    engine.dispatch(`${BASE}/set/temperature_setpoint`, buf("30"));
    expect(dm.discoveries).toHaveLength(0);
    expect(dm.updates).toHaveLength(0);
  });

  it("keeps the data points already in Sowel when a new prop arrives after a restart", () => {
    dm.existing = [
      { id: "d1", integrationId: INTEG, sourceDeviceId: "supla-426-3081" },
      { id: "d2", integrationId: "shelly_mqtt", sourceDeviceId: "supla-426-3081" },
    ];
    dm.existingData.set("d1", [{ key: "mode", type: "text", category: "operation_mode" }]);
    const restarted = new SuplaEngine(INTEG, noopMqtt, dm, silentLogger);
    restarted.start("supla/#");
    restarted.dispatch(`${BASE}/state/temperature_setpoint`, buf("20"));
    expect(dm.discoveries.at(-1)!.data.map((d) => d.key)).toEqual(["mode", "temperature_setpoint"]);
  });

  it("marks every known channel offline", () => {
    engine.dispatch(`${BASE}/state/temperature_setpoint`, buf("20"));
    engine.dispatch("supla/HASH/devices/426/channels/3082/state/humidity", buf("50"));
    dm.statuses = [];
    engine.setAllStatus("offline");
    expect(dm.statuses).toEqual([
      { sid: "supla-426-3081", status: "offline" },
      { sid: "supla-426-3082", status: "offline" },
    ]);
  });

  it("never throws on a failing device manager", () => {
    dm.upsertFromDiscovery = () => {
      throw new Error("boom");
    };
    expect(() => engine.dispatch(`${BASE}/state/temperature_setpoint`, buf("20"))).not.toThrow();
  });
});

describe("buildCommand", () => {
  const bounds = { min: 5, max: 30 };
  it("builds the setpoint and mode commands SUPLA accepts", () => {
    expect(buildCommand(BASE, "temperature_setpoint", 19, bounds)).toEqual({
      topic: `${BASE}/set/temperature_setpoint`, payload: "19.00",
    });
    expect(buildCommand(BASE, "temperature_setpoint", "20.5", bounds).payload).toBe("20.50");
    expect(buildCommand(BASE, "mode", "auto", bounds)).toEqual({ topic: `${BASE}/execute_action`, payload: "auto" });
    expect(buildCommand(BASE, "mode", "off", bounds).payload).toBe("off");
  });
  it("refuses values out of bounds, unknown modes and unknown orders", () => {
    expect(() => buildCommand(BASE, "temperature_setpoint", 35, bounds)).toThrow(/outside/);
    expect(() => buildCommand(BASE, "temperature_setpoint", "abc", bounds)).toThrow(/outside/);
    expect(() => buildCommand(BASE, "mode", "cool", bounds)).toThrow(/Unknown mode/);
    expect(() => buildCommand(BASE, "toggle", true, bounds)).toThrow(/Unknown order/);
  });
});

describe("SuplaEngine orders", () => {
  let dm: StubDeviceManager;
  let mqtt: RecordingMqtt;

  function run(writable: string[]): SuplaEngine {
    const engine = new SuplaEngine(INTEG, mqtt, dm, silentLogger, { writableChannels: new Set(writable) });
    engine.start("supla/#");
    for (const [topic, payload] of dumpMessages(COMELIT_DUMP)) engine.dispatch(topic, payload);
    return engine;
  }

  beforeEach(() => {
    dm = new StubDeviceManager();
    mqtt = new RecordingMqtt();
  });

  it("declares no order and refuses every command when read-only", () => {
    const engine = run([]);
    expect(dm.devices().get("supla-426-3081")!.orders).toEqual([]);
    expect(() => engine.executeOrder("supla-426-3081", "temperature_setpoint", 19)).toThrow(/writable_channels/);
    expect(mqtt.published).toEqual([]);
  });

  it("declares setpoint and mode orders on a writable thermostat only", () => {
    run(["3081", "3082"]);
    expect(dm.devices().get("supla-426-3081")!.orders).toEqual([
      { key: "temperature_setpoint", type: "number", category: "set_setpoint", unit: "°C", step: 0.1, min: 5, max: 30 },
      { key: "mode", type: "enum", enumValues: ["auto", "heat", "off"] },
    ]);
    // 3082 is writable but has no setpoint: not a thermostat.
    expect(dm.devices().get("supla-426-3082")!.orders).toEqual([]);
  });

  it("publishes on the topics the SUPLA server subscribes to, with the account hash", () => {
    const engine = run(["3081"]);
    engine.executeOrder("supla-426-3081", "temperature_setpoint", 19);
    engine.executeOrder("supla-426-3081", "mode", "auto");
    expect(mqtt.published).toEqual([
      { topic: `${BASE}/set/temperature_setpoint`, payload: "19.00" },
      { topic: `${BASE}/execute_action`, payload: "auto" },
    ]);
  });

  it("refuses to publish while the broker is down or before any state is seen", () => {
    const engine = run(["3081"]);
    mqtt.connected = false;
    expect(() => engine.executeOrder("supla-426-3081", "temperature_setpoint", 19)).toThrow(/not connected/);
    const fresh = new SuplaEngine(INTEG, mqtt, new StubDeviceManager(), silentLogger, { writableChannels: new Set(["3081"]) });
    mqtt.connected = true;
    expect(() => fresh.executeOrder("supla-426-3081", "temperature_setpoint", 19)).toThrow(/No state received/);
    expect(mqtt.published).toEqual([]);
  });

  it("re-declares a hydrated thermostat at start, so enabling commands needs no new message", () => {
    dm.existing = [{ id: "d1", integrationId: INTEG, sourceDeviceId: "supla-426-3081" }];
    dm.existingData.set("d1", [{ key: "temperature_setpoint", type: "number", category: "setpoint", unit: "°C" }]);
    new SuplaEngine(INTEG, mqtt, dm, silentLogger, { writableChannels: new Set(["3081"]) }).start("supla/#");
    expect(dm.discoveries).toHaveLength(1);
    expect(dm.discoveries[0].orders.map((o) => o.key)).toEqual(["temperature_setpoint", "mode"]);
  });
});
