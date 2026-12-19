/**
 * Real `mosquitto_sub -v -t 'supla/+/devices/426/#'` capture of a Comelit WTHE001
 * (SUPLA soft_ver 24.11.01), 2026-12-19. Account hash replaced, last_ipv4 removed.
 */
export const COMELIT_DUMP = `
supla/HASH/devices/426/channels/3081/state/connected true
supla/HASH/devices/426/channels/3081/state/mode auto
supla/HASH/devices/426/channels/3081/state/action idle
supla/HASH/devices/426/channels/3081/state/temperature_setpoint 18.50
supla/HASH/devices/426/channels/3081/state/is_on false
supla/HASH/devices/426/channels/3081/type HVAC
supla/HASH/devices/426/channels/3081/function HVAC_THERMOSTAT
supla/HASH/devices/426/channels/3081/hidden false
supla/HASH/devices/426/channels/3082/type HUMIDITYANDTEMPSENSOR
supla/HASH/devices/426/channels/3082/function HUMIDITYANDTEMPERATURE
supla/HASH/devices/426/channels/3082/hidden false
supla/HASH/devices/426/channels/3082/state/connected true
supla/HASH/devices/426/channels/3082/state/humidity 56.050000
supla/HASH/devices/426/channels/3082/state/temperature 20.374000
supla/HASH/devices/426/channels/3083/type THERMOMETER
supla/HASH/devices/426/channels/3083/function THERMOMETER
supla/HASH/devices/426/channels/3083/hidden false
supla/HASH/devices/426/channels/3083/state/connected true
supla/HASH/devices/426/channels/3083/state/temperature 104.339528
supla/HASH/devices/426/channels/3084/type BINARYSENSOR
supla/HASH/devices/426/channels/3084/function NONE
supla/HASH/devices/426/channels/3084/hidden false
supla/HASH/devices/426/channels/3084/state/connected true
supla/HASH/devices/426/enabled true
supla/HASH/devices/426/last_connected 2026-12-18T10:37:17Z
supla/HASH/devices/426/name Comelit WTHE001
supla/HASH/devices/426/proto_ver 23
supla/HASH/devices/426/soft_ver 24.11.01
supla/HASH/devices/426/channels/3082/state/connected true
supla/HASH/devices/426/channels/3082/state/humidity 56.091000
supla/HASH/devices/426/channels/3082/state/temperature 20.391000
supla/HASH/devices/426/channels/3081/state/connected true
supla/HASH/devices/426/channels/3081/state/mode auto
supla/HASH/devices/426/channels/3081/state/action idle
supla/HASH/devices/426/channels/3081/state/temperature_setpoint 18.50
supla/HASH/devices/426/channels/3081/state/temperature_setpoint_cool (null)
supla/HASH/devices/426/channels/3081/state/temperature_setpoint_heat (null)
supla/HASH/devices/426/channels/3081/state/is_on false
supla/HASH/devices/426/channels/3081/state/percentage (null)
`;

/** Lines → [topic, payload] pairs, split on the first space like mosquitto_sub -v prints them. */
export function dumpMessages(dump: string): [string, Buffer][] {
  return dump
    .trim()
    .split("\n")
    .map((line) => {
      const i = line.indexOf(" ");
      return [line.slice(0, i), Buffer.from(line.slice(i + 1))];
    });
}
