/**
 * SUPLA MQTT engine: one Sowel device per SUPLA channel.
 *
 *  - Every `state/<prop>` with a value becomes a data point of its channel's
 *    device; a new prop re-runs discovery with the channel's full list.
 *  - `state/connected` drives the device status (spec 116), not a data point.
 *  - `devices/<dev>/name` and `channels/<ch>/function` only feed the model label.
 *  - `set/` topics are never read. Orders are declared and published only for
 *    channels listed in `writableChannels` (empty = read-only), never retained.
 *  - Data points already known to Sowel are hydrated at start, so a partial
 *    discovery after a restart does not drop the ones not yet re-seen.
 */

import type { MqttConnector } from "./mqtt-connector.js";
import {
  buildCommand,
  describeProp,
  MODE_COMMANDS,
  parseText,
  parseTopic,
  parseValue,
  sourceDeviceId,
  type DataDef,
} from "./supla-parser.js";

export interface Logger {
  child(bindings: Record<string, unknown>): Logger;
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
  debug(obj: Record<string, unknown>, msg: string): void;
}

export interface DeviceManager {
  upsertFromDiscovery(integrationId: string, source: string, discovered: unknown): void;
  updateDeviceData(integrationId: string, sourceDeviceId: string, payload: Record<string, unknown>): void;
  updateDeviceStatus(integrationId: string, sourceDeviceId: string, status: string): void;
  getAll(): { id: string; integrationId: string; sourceDeviceId: string }[];
  getDeviceData(deviceId: string): { key: string; type: string; category: string; unit?: string }[];
  markRemoved(integrationId: string, sourceDeviceId: string): void;
}

interface Channel {
  deviceId: string;
  channelId: string;
  defs: Map<string, DataDef>;
}

export interface EngineOptions {
  /** SUPLA channel ids never exposed (e.g. a sensor reporting nonsense). */
  ignoredChannels?: ReadonlySet<string>;
  /** SUPLA channel ids Sowel may command. Empty: read-only, no order declared. */
  writableChannels?: ReadonlySet<string>;
  /** Safety bounds for `temperature_setpoint` orders, °C. */
  setpointMin?: number;
  setpointMax?: number;
}

const SOURCE = "mqtt";
const SID_RE = /^supla-(\d+)-(\d+)$/;

export class SuplaEngine {
  private readonly logger: Logger;
  private readonly channels = new Map<string, Channel>(); // by sourceDeviceId
  private readonly connected = new Map<string, boolean>(); // by sourceDeviceId
  private readonly functions = new Map<string, string>(); // by sourceDeviceId
  private readonly deviceNames = new Map<string, string>(); // by SUPLA device id
  private readonly hashes = new Map<string, string>(); // account hash by SUPLA device id
  private readonly ignoredChannels: ReadonlySet<string>;
  private readonly writableChannels: ReadonlySet<string>;
  private readonly bounds: { min: number; max: number };

  constructor(
    private readonly integrationId: string,
    private readonly mqtt: Pick<MqttConnector, "subscribe" | "publish" | "isConnected">,
    private readonly deviceManager: DeviceManager,
    logger: Logger,
    options: EngineOptions = {},
  ) {
    this.logger = logger.child({ module: "supla-mqtt" });
    this.ignoredChannels = options.ignoredChannels ?? new Set();
    this.writableChannels = options.writableChannels ?? new Set();
    this.bounds = { min: options.setpointMin ?? 5, max: options.setpointMax ?? 30 };
  }

  start(topicFilter: string): void {
    this.hydrate();
    this.mqtt.subscribe(topicFilter, (topic, payload) => this.dispatch(topic, payload));
    this.logger.info({ topicFilter, knownChannels: this.channels.size }, "Subscribed");
  }

  stop(): void {
    this.channels.clear();
    this.connected.clear();
    this.functions.clear();
    this.deviceNames.clear();
    this.hashes.clear();
  }

  /** Publish a validated command for a Sowel order. Throws when it cannot be sent. */
  executeOrder(sid: string, key: string, value: unknown): void {
    const m = SID_RE.exec(sid);
    if (!m) throw new Error(`Not a SUPLA device: ${sid}`);
    const [, deviceId, channelId] = m;
    if (!this.writableChannels.has(channelId)) throw new Error(`Channel ${channelId} is not in writable_channels`);
    const hash = this.hashes.get(deviceId);
    if (!hash) throw new Error(`No state received yet from SUPLA device ${deviceId}`);
    if (!this.mqtt.isConnected()) throw new Error("MQTT broker not connected");
    const cmd = buildCommand(`supla/${hash}/devices/${deviceId}/channels/${channelId}`, key, value, this.bounds);
    this.mqtt.publish(cmd.topic, cmd.payload); // mqtt.js default: retain false
    this.logger.info({ sid, key, payload: cmd.payload }, "Command published");
  }

  /** Spec 116: flip every known channel, e.g. offline when the broker drops. */
  setAllStatus(status: "online" | "offline"): void {
    for (const sid of this.channels.keys()) {
      this.deviceManager.updateDeviceStatus(this.integrationId, sid, status);
    }
  }

  dispatch(topic: string, payload: Buffer): void {
    try {
      const t = parseTopic(topic);
      if (!t) {
        this.logger.debug({ topic }, "Ignored topic");
        return;
      }
      if (t.kind !== "name") {
        if (this.ignoredChannels.has(t.channelId)) return;
        this.hashes.set(t.deviceId, t.hash);
      }
      switch (t.kind) {
        case "set":
          this.logger.debug({ topic }, "Ignored set topic (read-only)");
          return;
        case "name":
          if (this.setIfChanged(this.deviceNames, t.deviceId, parseText(payload))) {
            for (const [sid, ch] of this.channels) if (ch.deviceId === t.deviceId) this.discover(sid);
          }
          return;
        case "function": {
          const sid = sourceDeviceId(t.deviceId, t.channelId);
          if (this.setIfChanged(this.functions, sid, parseText(payload))) this.discover(sid);
          return;
        }
        case "state":
          this.handleState(t.deviceId, t.channelId, t.prop, payload);
          return;
      }
    } catch (err) {
      this.logger.error({ err, topic }, "Dispatch error");
    }
  }

  private handleState(deviceId: string, channelId: string, prop: string, payload: Buffer): void {
    const sid = sourceDeviceId(deviceId, channelId);
    if (prop === "connected") {
      const online = parseText(payload) === "true";
      this.connected.set(sid, online);
      this.deviceManager.updateDeviceStatus(this.integrationId, sid, online ? "online" : "offline");
      return;
    }
    const v = parseValue(payload);
    if (v === null) return;

    let ch = this.channels.get(sid);
    if (!ch) {
      ch = { deviceId, channelId, defs: new Map() };
      this.channels.set(sid, ch);
    }
    if (!ch.defs.has(prop)) {
      ch.defs.set(prop, describeProp(prop, v));
      this.discover(sid);
      this.logger.info({ sid, prop, type: v.type }, "Data point discovered");
    }
    this.deviceManager.updateDeviceData(this.integrationId, sid, { [prop]: v.value });
    // Sowel flips a device online whenever it receives data: SUPLA's own flag wins.
    if (this.connected.get(sid) === false) {
      this.deviceManager.updateDeviceStatus(this.integrationId, sid, "offline");
    }
  }

  private discover(sid: string): void {
    const ch = this.channels.get(sid);
    if (!ch || ch.defs.size === 0) return;
    const name = this.deviceNames.get(ch.deviceId) ?? `Device ${ch.deviceId}`;
    const fn = this.functions.get(sid) ?? `channel ${ch.channelId}`;
    this.deviceManager.upsertFromDiscovery(this.integrationId, SOURCE, {
      friendlyName: sid,
      manufacturer: "SUPLA",
      model: `${name} · ${fn}`,
      data: [...ch.defs.values()],
      orders: this.ordersFor(ch),
    });
  }

  /** Orders only on a writable channel that reports a setpoint (a thermostat). */
  private ordersFor(ch: Channel): unknown[] {
    if (!this.writableChannels.has(ch.channelId) || !ch.defs.has("temperature_setpoint")) return [];
    return [
      { key: "temperature_setpoint", type: "number", category: "set_setpoint", unit: "°C", step: 0.1, ...this.bounds },
      { key: "mode", type: "enum", enumValues: [...MODE_COMMANDS] },
    ];
  }

  private setIfChanged(map: Map<string, string>, key: string, value: string): boolean {
    if (map.get(key) === value) return false;
    map.set(key, value);
    return true;
  }

  private hydrate(): void {
    for (const device of this.deviceManager.getAll()) {
      if (device.integrationId !== this.integrationId) continue;
      const m = SID_RE.exec(device.sourceDeviceId);
      if (!m) continue;
      // A channel added to ignored_channels after it was discovered: drop its device.
      if (this.ignoredChannels.has(m[2])) {
        this.deviceManager.markRemoved(this.integrationId, device.sourceDeviceId);
        continue;
      }
      const defs = new Map<string, DataDef>();
      for (const d of this.deviceManager.getDeviceData(device.id)) {
        defs.set(d.key, { key: d.key, type: d.type, category: d.category, ...(d.unit ? { unit: d.unit } : {}) });
      }
      this.channels.set(device.sourceDeviceId, { deviceId: m[1], channelId: m[2], defs });
      // Re-declare at once: writable_channels may have changed since the last run.
      this.discover(device.sourceDeviceId);
    }
  }
}
