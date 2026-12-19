# sowel-plugin-supla-mqtt

Sowel plugin: subscribes to the SUPLA topics on an MQTT broker and exposes every SUPLA channel as a Sowel
device. Read-only unless `writable_channels` lists a thermostat channel.

- Topic: `supla/<hash>/devices/<dev_id>/channels/<ch_id>/state/<prop>`, so one device per channel
  (`supla-<dev_id>-<ch_id>`) and one data point per `<prop>`.
- Payload: a plain number becomes `number`, `true`/`false` becomes `boolean`, anything else becomes
  `text` (cut at 256 characters). An empty payload and SUPLA's `(null)` are ignored, so a prop the
  channel does not have never becomes a data point.
- Categories (`KNOWN_PROPS` in `src/supla-parser.ts`, confirmed on a Comelit WTHE001 dump):
  `temperature` (°C), `humidity` (%), `temperature_setpoint[_heat|_cool]` as `setpoint` (°C).
  Every other prop (`mode`, `action`, `is_on`, `percentage`) is `generic`: SUPLA's `mode` `auto` is the
  schedule, not Sowel's heat/cool `auto`.
- `ignored_channels` (comma-separated channel ids) hides a channel entirely, e.g. a sensor reporting nonsense; its device, if already discovered, is deleted at the next start.
- `state/connected` is the device status (spec 116), and wins over Sowel's online-on-data. The device
  is also `offline` when the broker drops or the plugin stops.
- `devices/<dev>/name` and `channels/<ch>/function` only feed the model label (`Comelit WTHE001 · HVAC_THERMOSTAT`).
- `set/` topics are never read.
- **Commands** (only for channels in `writable_channels`, and only on a channel reporting
  `temperature_setpoint`), on the topics the SUPLA server subscribes to (supla-core
  `mqtt_abstract_value_setter.cpp`), never retained:
  - order `temperature_setpoint` (category `set_setpoint`, bounded by `setpoint_min`/`setpoint_max`,
    default 5–30 °C, safety bounds, not the device's; declared with `step: 0.1`, so Sowel ≥ 1.99 steps
    it by 0.1 °C, older versions by 0.5) publishes `set/temperature_setpoint` = `19.00`;
  - order `mode` (`auto` = weekly schedule, `heat` = manual, `off`) publishes `execute_action` = the value.
  An order is refused (error back to Sowel, nothing published) when the channel is not writable, the
  value is out of bounds, the broker is down or no state has been received yet from the device.
- Client ID: `<mqtt_client_id>-<random>` at each start, so it never collides with MQTTX or another plugin.

`src/mqtt-connector.ts` and `src/mqtt-status-detail.ts` are copies of the files every Sowel MQTT plugin
carries (`sowel-plugin-shelly-mqtt`). Change them together.

## Develop

```bash
npm install
npm test            # vitest
npx tsc --noEmit
npm run dev         # tsc --watch → dist/
```

## Run on a local Sowel

1. Start Sowel once so it creates `data/sowel.db` (`npm run dev` in the sowel repo), then stop it.
2. Link the plugin and register it (from the sowel repo):

   ```bash
   ln -s ../../sowel-plugin-supla-mqtt plugins/supla_mqtt
   echo plugins/supla_mqtt >> .git/info/exclude   # the symlink is not covered by plugins/*/
   sqlite3 data/sowel.db "INSERT INTO plugins (id, version, enabled, manifest, type)
     VALUES ('supla_mqtt', '0.1.0', 1, readfile('plugins/supla_mqtt/manifest.json'), 'integration');"
   ```

3. Start Sowel, open Integrations → SUPLA MQTT and set the broker URL (e.g. `mqtt://<broker-ip>:1883`).
4. After each `npm run build`, use **Restart** on the integration (the loader re-copies `dist/` into `.hot/`).

What the logs should show (`data/logs/`, module `plugin:supla_mqtt`):

- `Subscribed` with `topicFilter: "supla/#"`
- `MQTT connected`
- `SUPLA MQTT plugin started` with the `clientId` actually used
- one `Data point discovered` per new prop

No restart loop means no `MQTT reconnecting` repeating every 5 s while the broker is up. If it repeats,
another client is using the same id or the broker refuses the credentials (see the status detail under
the integration).

## Package

```bash
npm run package     # clean install, test, build, prune, tarball + SHA256
```

This produces `sowel-plugin-supla_mqtt-<version>.tar.gz` (`manifest.json package.json dist/ node_modules/`)
and prints its SHA256. To install through Sowel's package manager, publish it as a GitHub release asset
(`.github/workflows/release.yml` does it on a `v*` tag) and add the repo as a **personal source**: Sowel
shows the SHA256 at install and pins it. Before that, fill `repo` (`owner/sowel-plugin-supla-mqtt`) and
`author` in `manifest.json`: the install refuses a tarball whose `repo` does not match the source.
