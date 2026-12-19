/**
 * Sowel plugin: SUPLA MQTT.
 *
 * Subscribes to the SUPLA topics on an MQTT broker and exposes every SUPLA
 * channel as a Sowel device, one data point per `state/<prop>` topic.
 * Thermostat channels listed in `writable_channels` also accept setpoint and
 * mode orders; with the list empty the plugin never publishes.
 */

import { MqttConnector } from "./mqtt-connector.js";
import { DEFAULT_MQTT_URL } from "./mqtt-status-detail.js";
import { SuplaEngine } from "./supla-engine.js";
import type { DeviceManager, Logger } from "./supla-engine.js";

interface SettingsManager {
  get(key: string): string | undefined;
}

interface EventBus {
  emit(event: { type: string; integrationId?: string }): void;
}

interface Device {
  id: string;
  integrationId: string;
  sourceDeviceId: string;
  name: string;
}

interface PluginDeps {
  logger: Logger;
  eventBus: EventBus;
  settingsManager: SettingsManager;
  deviceManager: DeviceManager;
  pluginDir: string;
}

type IntegrationStatus = "connected" | "disconnected" | "not_configured" | "error";

interface IntegrationSettingDef {
  key: string;
  label: string;
  type: "text" | "password" | "number" | "boolean";
  required: boolean;
  placeholder?: string;
  defaultValue?: string;
}

interface IntegrationPlugin {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  getStatus(): IntegrationStatus;
  isConfigured(): boolean;
  getStatusDetail?(): string | null;
  getSettingsSchema(): IntegrationSettingDef[];
  start(options?: { pollOffset?: number }): Promise<void>;
  stop(): Promise<void>;
  executeOrder(device: Device, orderKey: string, value: unknown): Promise<void>;
}

const INTEGRATION_ID = "supla_mqtt";
const SETTINGS_PREFIX = `integration.${INTEGRATION_ID}.`;
const DEFAULT_CLIENT_ID = "sowel-supla";
const DEFAULT_TOPIC_FILTER = "supla/#";
// Safety bounds for orders, not the device's limits: the owner narrows or widens them.
const DEFAULT_SETPOINT_MIN = 5;
const DEFAULT_SETPOINT_MAX = 30;

class SuplaMqttPlugin implements IntegrationPlugin {
  readonly id = INTEGRATION_ID;
  readonly name = "SUPLA MQTT";
  readonly description = "SUPLA channels over MQTT";
  readonly icon = "Radio";

  private logger: Logger;
  private eventBus: EventBus;
  private settingsManager: SettingsManager;
  private deviceManager: DeviceManager;
  private mqtt: MqttConnector | null = null;
  private engine: SuplaEngine | null = null;
  private status: IntegrationStatus = "disconnected";

  constructor(deps: PluginDeps) {
    this.logger = deps.logger;
    this.eventBus = deps.eventBus;
    this.settingsManager = deps.settingsManager;
    this.deviceManager = deps.deviceManager;
  }

  getStatus(): IntegrationStatus {
    if (!this.isConfigured()) return "not_configured";
    if (this.status === "connected" && this.mqtt && !this.mqtt.isConnected()) return "error";
    return this.status;
  }

  /** Spec 216 (sowel): why the broker connection is down, shown under the status. */
  getStatusDetail(): string | null {
    const status = this.getStatus();
    if (status === "connected" || status === "not_configured") return null;
    return this.mqtt?.getStatusDetail() ?? null;
  }

  isConfigured(): boolean {
    return !!this.getSetting("mqtt_url");
  }

  getSettingsSchema(): IntegrationSettingDef[] {
    return [
      { key: "mqtt_url",       label: "MQTT Broker URL", type: "text",     required: true,  placeholder: DEFAULT_MQTT_URL, defaultValue: DEFAULT_MQTT_URL },
      { key: "mqtt_username",  label: "MQTT Username",   type: "text",     required: false },
      { key: "mqtt_password",  label: "MQTT Password",   type: "password", required: false },
      { key: "mqtt_client_id", label: "MQTT Client ID",  type: "text",     required: false, defaultValue: DEFAULT_CLIENT_ID,
        placeholder: "A random suffix is added at each start" },
      { key: "topic_filter",   label: "Topic filter",    type: "text",     required: false, defaultValue: DEFAULT_TOPIC_FILTER,
        placeholder: "Wildcard the plugin subscribes to" },
      { key: "ignored_channels", label: "Ignored channel ids", type: "text",     required: false,
        placeholder: "Comma-separated SUPLA channel ids, e.g. 3083" },
      { key: "writable_channels", label: "Writable thermostat channel ids", type: "text", required: false,
        placeholder: "Empty = read-only. Comma-separated, e.g. 3081" },
      { key: "setpoint_min",   label: "Setpoint min (°C)", type: "number",   required: false, defaultValue: String(DEFAULT_SETPOINT_MIN) },
      { key: "setpoint_max",   label: "Setpoint max (°C)", type: "number",   required: false, defaultValue: String(DEFAULT_SETPOINT_MAX) },
    ];
  }

  async start(): Promise<void> {
    if (!this.isConfigured()) {
      this.status = "not_configured";
      return;
    }
    // A start() over a live connection would leave the old client running
    // with its own subscriptions: close it first.
    if (this.mqtt) await this.stop();

    const url = this.getSetting("mqtt_url")!;
    const username = this.getSetting("mqtt_username") || undefined;
    const password = this.getSetting("mqtt_password") || undefined;
    const baseClientId = this.getSetting("mqtt_client_id") || DEFAULT_CLIENT_ID;
    // Unique per start: two clients sharing an id kick each other off the broker in a loop.
    const clientId = `${baseClientId}-${Math.random().toString(36).slice(2, 8)}`;
    const topicFilter = this.getSetting("topic_filter") || DEFAULT_TOPIC_FILTER;
    const ignoredChannels = this.getIdSet("ignored_channels");
    const writableChannels = this.getIdSet("writable_channels");
    const setpointMin = this.getNumber("setpoint_min", DEFAULT_SETPOINT_MIN);
    const setpointMax = this.getNumber("setpoint_max", DEFAULT_SETPOINT_MAX);

    try {
      const connector = new MqttConnector(
        url,
        { username, password, clientId },
        this.eventBus,
        this.logger,
        INTEGRATION_ID,
        (connected) => {
          // Ignore a connector this plugin no longer owns, never resurrect a failed start().
          if (this.mqtt !== connector || this.status === "error") return;
          this.status = connected ? "connected" : "disconnected";
          // Spec 116: channels come back online on their next message.
          if (!connected) this.engine?.setAllStatus("offline");
        },
      );
      this.mqtt = connector;
      this.engine = new SuplaEngine(INTEGRATION_ID, connector, this.deviceManager, this.logger, {
        ignoredChannels,
        writableChannels,
        setpointMin,
        setpointMax,
      });
      this.engine.start(topicFilter);
      await connector.connect();

      this.status = connector.isConnected() ? "connected" : "disconnected";
      this.logger.info({ topicFilter, clientId, writableChannels: [...writableChannels] }, "SUPLA MQTT plugin started");
    } catch (err) {
      this.status = "error";
      this.logger.error({ err } as Record<string, unknown>, "Failed to start SUPLA MQTT plugin");
    }
  }

  async stop(): Promise<void> {
    const mqtt = this.mqtt;
    this.mqtt = null;
    if (mqtt) await mqtt.disconnect();
    this.engine?.setAllStatus("offline");
    this.engine?.stop();
    this.engine = null;
    this.status = "disconnected";
    this.eventBus.emit({ type: "system.integration.disconnected", integrationId: this.id });
    this.logger.info({}, "SUPLA MQTT plugin stopped");
  }

  async executeOrder(device: Device, orderKey: string, value: unknown): Promise<void> {
    if (!this.engine) throw new Error("SUPLA MQTT plugin is not running");
    this.engine.executeOrder(device.sourceDeviceId, orderKey, value);
  }

  private getIdSet(key: string): Set<string> {
    return new Set((this.getSetting(key) ?? "").split(/[\s,]+/).filter(Boolean));
  }

  private getNumber(key: string, fallback: number): number {
    const n = Number.parseFloat(this.getSetting(key) ?? "");
    return Number.isFinite(n) ? n : fallback;
  }

  private getSetting(key: string): string | undefined {
    return this.settingsManager.get(`${SETTINGS_PREFIX}${key}`);
  }
}

export function createPlugin(deps: PluginDeps): IntegrationPlugin {
  return new SuplaMqttPlugin(deps);
}
