/*
mysa2mqtt
Copyright (C) 2025-2026 Pascal Bourque

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

import {
  Climate,
  ClimateAction,
  DeviceConfiguration,
  Logger,
  MqttSettings,
  OriginConfiguration,
  Select,
  Sensor
} from 'mqtt2ha';
import {
  DeviceBase,
  DeviceState,
  FirmwareDevice,
  getDeviceTrackedSensor,
  MysaApiClient,
  MysaDeviceMode,
  MysaFanSpeedMode,
  MysaTrackedSensor,
  StateChange,
  Status,
  SupportedCaps
} from 'mysa-js-sdk';
import { version } from './options';

type DeviceType = 'AC' | 'BB';

const HA_HEAT_ONLY_MODES: Partial<MysaDeviceMode>[] = ['off', 'heat'];
const HA_AC_MODES: Partial<MysaDeviceMode>[] = ['off', 'heat', 'cool', 'dry', 'fan_only', 'auto'];
const MYSA_RAW_MODE_TO_DEVICE_MODE: Partial<Record<number, MysaDeviceMode>> = {
  1: 'off',
  2: 'auto',
  3: 'heat',
  4: 'cool',
  5: 'fan_only',
  6: 'dry'
};

/** Inverse of {@link MYSA_RAW_MODE_TO_DEVICE_MODE}, for indexing into `SupportedCaps.modes`. */
const DEVICE_MODE_TO_MYSA_RAW_MODE = Object.fromEntries(
  Object.entries(MYSA_RAW_MODE_TO_DEVICE_MODE).map(([rawMode, mode]) => [mode, Number(rawMode)])
) as Partial<Record<MysaDeviceMode, number>>;

const FAN_SPEED_MODES: Partial<MysaFanSpeedMode>[] = ['auto', 'low', 'medium', 'high', 'max'];
const MYSA_RAW_FAN_SPEED_TO_FAN_SPEED_MODE: Partial<Record<number, MysaFanSpeedMode>> = {
  1: 'auto',
  2: 'low', // AC-V1-X CodeNum=1117 canonical low (also echoed for any non-auto on older firmware)
  3: 'low', // SDK legacy value for low
  4: 'medium', // AC-V1-X CodeNum=1117 canonical medium
  5: 'medium', // SDK legacy value for medium
  6: 'high', // AC-V1-X CodeNum=1117 canonical high
  7: 'high', // SDK legacy value for high
  8: 'max'
};

/**
 * The `SupportedCaps.keys` entry a device lists when it supports fan-speed control. These are raw ACState shadow keys
 * (e.g. key 3 = setpoint, key 4 = fan speed). AC-V1-0 units with a configured AC brand list key 4 and report a live
 * `FanSpeed`, yet their generic IR code set omits an enumerated `SupportedCaps.fanSpeeds` — so fan-speed support must
 * be inferred from `keys` rather than the (absent) `fanSpeeds` list.
 */
const FAN_SPEED_SUPPORTED_CAP_KEY = 4;

/**
 * Fan speeds advertised for AC devices that support fan control but don't enumerate their speeds (matches the SDK's
 * `LegacyFanSpeedSendMap`, sans `max`).
 */
const DEFAULT_AC_FAN_MODES: MysaFanSpeedMode[] = ['auto', 'low', 'medium', 'high'];

const REALTIME_RETRY_INITIAL_DELAY_MS = 30_000;
const REALTIME_RETRY_MAX_DELAY_MS = 300_000;
const REALTIME_RETRY_MAX_EXPONENT = Math.ceil(Math.log2(REALTIME_RETRY_MAX_DELAY_MS / REALTIME_RETRY_INITIAL_DELAY_MS));

/**
 * How long a mode or setpoint command from Home Assistant waits for its counterpart before it is sent to the device.
 *
 * Home Assistant publishes `climate.set_temperature` with an `hvac_mode` as two MQTT commands a few milliseconds apart.
 * Sent as two device commands that close together, the setpoint can be lost and a baseboard heater left idle; merged
 * into one command carrying both fields, it is applied as a whole. The window starts at the first command and is not
 * extended by later ones, so a command is never delayed by more than this.
 *
 * Only heat-only devices coalesce. An AC keeps separate heating and cooling set points, and which one a set point
 * command updates depends on the mode sent with it, so merging a set point into a mode change could move it to the
 * other target.
 */
export const COMMAND_COALESCE_WINDOW_MS = 200;

/**
 * Build the fan_modes list from the device's SupportedCaps, for one mode or for the device as a whole.
 *
 * @param supportedCaps - The device's supported capabilities, if reported.
 * @param mode - When given, report only the speeds this mode accepts. A device can accept different speeds per mode —
 *   an AC-V1-0 offers all four in heat and cool but only `auto` in dry — so this is what a command must be validated
 *   against. Omit it for the device-wide union that discovery advertises.
 * @returns The supported fan speed modes, falling back to {@link FAN_SPEED_MODES} when none are reported.
 *
 *   - No SupportedCaps at all → expose all modes (we have no data, so be permissive)
 *   - A `mode` was given and that mode enumerates fanSpeeds → expose exactly those speeds
 *   - A `mode` was given but enumerates none → expose the device-wide fanSpeeds, matching what the SDK will send for that
 *       mode; a wider union would accept speeds the SDK then rejects
 *   - SupportedCaps present with fanSpeeds → expose exactly those speeds
 *   - SupportedCaps present, no fanSpeeds, but the FanSpeed key IS in `keys` → the device supports multi-speed control but
 *       doesn't enumerate its speeds (e.g. AC-V1-0 with a configured brand whose generic IR code set omits
 *       `fanSpeeds`). Advertise the canonical AC speeds — the SDK send path drives them via `LegacyFanSpeedSendMap`.
 *   - SupportedCaps present, no fanSpeeds, and no FanSpeed key → genuinely single-speed / Brand=None → expose only 'auto'
 */
export function buildFanModes(supportedCaps: SupportedCaps | undefined, mode?: MysaDeviceMode): MysaFanSpeedMode[] {
  if (!supportedCaps?.modes) {
    return [...FAN_SPEED_MODES] as MysaFanSpeedMode[];
  }

  const allSpeeds = new Set<number>();

  const rawMode = mode !== undefined ? DEVICE_MODE_TO_MYSA_RAW_MODE[mode] : undefined;
  const modeSpeeds = rawMode !== undefined ? supportedCaps.modes[rawMode]?.fanSpeeds : undefined;
  // Raw values this bridge cannot name are dropped by the filter at the end of this function. Were they left in
  // here, a mode enumerating nothing else would produce an empty list and reject every fan-speed command for
  // that mode; ignore them and fall back instead, the way the SDK's send map does.
  const namedModeSpeeds = modeSpeeds?.filter((speed) => MYSA_RAW_FAN_SPEED_TO_FAN_SPEED_MODE[speed] !== undefined);

  if (namedModeSpeeds && namedModeSpeeds.length > 0) {
    // The requested mode states its own speeds — the most specific answer available.
    for (const speed of namedModeSpeeds) {
      allSpeeds.add(speed);
    }
  } else if (mode !== undefined && supportedCaps.fanSpeeds && supportedCaps.fanSpeeds.length > 0) {
    // A mode was named, but says nothing usable about its own speeds. The SDK builds this device's send map from
    // the device-wide list alone, so validating against a wider union would accept speeds it then rejects.
    for (const speed of supportedCaps.fanSpeeds) {
      allSpeeds.add(speed);
    }
  } else {
    // Discovery, where no mode is named and Home Assistant's fixed fan_modes list has to cover every mode; or a
    // device with no device-wide list to fall back on. Take everything the device reports.

    // Check top-level fanSpeeds first (API returns this for CodeNum=1117 devices)
    if (supportedCaps.fanSpeeds) {
      for (const speed of supportedCaps.fanSpeeds) {
        allSpeeds.add(speed);
      }
    }

    // Also check per-mode fanSpeeds (future-proofing)
    for (const modeCaps of Object.values(supportedCaps.modes)) {
      for (const speed of modeCaps.fanSpeeds ?? []) {
        allSpeeds.add(speed);
      }
    }
  }

  if (allSpeeds.size === 0) {
    // No enumerated fanSpeeds. Distinguish two cases:
    //   - The device still declares fan-speed support via SupportedCaps.keys (the FanSpeed ACState key) — e.g. an
    //     AC-V1-0 with a configured brand whose generic IR code set omits `fanSpeeds`. It DOES support multi-speed
    //     control (the SDK send path falls back to LegacyFanSpeedSendMap for it), so advertise the canonical speeds
    //     rather than hiding them behind 'auto' only.
    //   - Otherwise (no FanSpeed key) → genuinely single-speed / Brand=None → expose only 'auto'.
    if (supportedCaps.keys?.includes(FAN_SPEED_SUPPORTED_CAP_KEY)) {
      return [...DEFAULT_AC_FAN_MODES];
    }
    return ['auto'];
  }

  // Preserve canonical order by iterating MYSA_RAW_FAN_SPEED_TO_FAN_SPEED_MODE, deduplicating
  // modes that map from both legacy and canonical raw values (e.g. 2 and 3 both → 'low').
  return Array.from(
    new Set(
      Object.entries(MYSA_RAW_FAN_SPEED_TO_FAN_SPEED_MODE)
        .filter(([rawSpeed]) => allSpeeds.has(Number(rawSpeed)))
        .map(([, name]) => name as MysaFanSpeedMode)
    )
  );
}

/**
 * Decides which temperature sensor drives a thermostat's climate entity.
 *
 * Only in-floor units (`INF-V1-0`) have a floor probe, so every other family is always ambient. For an in-floor unit,
 * follow the sensor the device reports it regulates against, which mirrors the choice its owner made in the Mysa app.
 *
 * @param isInFloor - Whether this is an in-floor heating thermostat.
 * @param reportedTrackedSensor - The sensor the device last reported regulating against: seeded from the device record
 *   at startup, then kept current by realtime status messages. Undefined when the record carries no selection and no
 *   status message has landed yet, which is why this falls back to ambient rather than blocking.
 * @returns The sensor whose reading the climate entity should publish.
 */
export function resolveTemperatureSource(
  isInFloor: boolean,
  reportedTrackedSensor: MysaTrackedSensor | undefined
): MysaTrackedSensor {
  if (!isInFloor) {
    return 'ambient';
  }

  return reportedTrackedSensor ?? 'ambient';
}

/**
 * The label the temperature-source select entity shows for each sensor, in the order Home Assistant lists them.
 *
 * A Home Assistant select has no separate display name for an option, so these labels are also the entity's state. They
 * are capitalized for presentation and therefore differ from the SDK's lowercase {@link MysaTrackedSensor} values, which
 * every published state and accepted command has to be translated through.
 */
export const TEMPERATURE_SOURCE_LABELS: Record<MysaTrackedSensor, string> = {
  ambient: 'Ambient',
  floor: 'Floor'
};

/**
 * Parses a temperature-source command payload received from Home Assistant.
 *
 * The select component hands its callback the raw message even when it is not one of the configured options — it warns
 * and drops the value from its own state, then invokes the callback regardless — so the payload has to be validated
 * here before anything is sent to the thermostat. Matching is exact, labels included: Home Assistant only ever sends
 * back a string it was given in `options`.
 *
 * @param message - The raw payload published to the command topic.
 * @returns The requested sensor, or undefined when the payload is not one this entity offers.
 */
export function parseTemperatureSource(message: string): MysaTrackedSensor | undefined {
  return (Object.keys(TEMPERATURE_SOURCE_LABELS) as MysaTrackedSensor[]).find(
    (trackedSensor) => TEMPERATURE_SOURCE_LABELS[trackedSensor] === message
  );
}

export class Thermostat {
  private isStarted = false;
  private realtimeGeneration = 0;
  private realtimeRetryAttempt = 0;
  private realtimeRetryTimer: NodeJS.Timeout | undefined;
  /** Mode and setpoint commands waiting out {@link COMMAND_COALESCE_WINDOW_MS} to be sent as one device command. */
  private pendingDeviceState: { setPoint?: number; mode?: MysaDeviceMode } | undefined;
  private pendingDeviceStateTimer: NodeJS.Timeout | undefined;
  /** Keeps coalesced device commands in order when one is still in flight as the next window closes. */
  private deviceStateFlush: Promise<void> = Promise.resolve();
  /** Bumped by {@link stop}, so a coalesced command still queued behind one in flight is dropped rather than sent. */
  private deviceStateGeneration = 0;
  private readonly coalescesDeviceState: boolean;
  private readonly mqttDevice: DeviceConfiguration;
  private readonly mqttOrigin: OriginConfiguration;
  private readonly mqttClimate: Climate;
  private readonly mqttTemperature: Sensor;
  /** Floor-probe temperature, published only for in-floor heating thermostats (INF-V1-0). */
  private readonly mqttFloorTemperature: Sensor | undefined;
  /** Chooses which sensor the thermostat regulates against. In-floor heating thermostats (INF-V1-0) only. */
  private readonly mqttTemperatureSource: Select | undefined;
  /** Set instead of {@link mqttTemperatureSource} on devices with one sensor, to retire a previously published entity. */
  private readonly mqttRetiredTemperatureSource: Select | undefined;
  private readonly mqttHumidity: Sensor;
  private readonly mqttPower: Sensor | undefined;
  /** Set instead of {@link mqttPower} when this device cannot report power, to retire a previously published entity. */
  private readonly mqttRetiredPower: Sensor | undefined;

  private readonly mysaStatusUpdateHandler = (status: Status) => {
    void this.handleMysaStatusUpdate(status).catch((error: unknown) => {
      this.logger.error('Failed to handle Mysa status update', { error, deviceId: this.mysaDevice.Id });
    });
  };
  private readonly mysaStateChangeHandler = (state: StateChange) => {
    void this.handleMysaStateChange(state).catch((error: unknown) => {
      this.logger.error('Failed to handle Mysa state change', { error, deviceId: this.mysaDevice.Id });
    });
  };

  private readonly deviceType: DeviceType;

  /** True for in-floor heating thermostats (INF-V1-0), the only family with a floor probe. */
  private readonly isInFloor: boolean;
  /**
   * The sensor the device last reported regulating against. Seeded from the device record, so it is known even on
   * accounts whose realtime stream never delivers a status message, then kept current by those messages.
   */
  private reportedTrackedSensor: MysaTrackedSensor | undefined;
  /** Latest floor-probe reading, retained so a REST poll cannot drop the climate entity back to the ambient sensor. */
  private lastFloorTemperature: number | undefined;
  /** Guards {@link resolveCurrentTemperature}'s fallback warning, which would otherwise repeat on every update. */
  private warnedAboutMissingFloorTemperature = false;

  constructor(
    public readonly mysaApiClient: MysaApiClient,
    public readonly mysaDevice: DeviceBase,
    private readonly mqttSettings: MqttSettings,
    private readonly logger: Logger,
    public readonly mysaDeviceFirmware?: FirmwareDevice,
    public readonly mysaDeviceSerialNumber?: string,
    public readonly temperatureUnit?: 'C' | 'F',
    public readonly heaterWatts?: number
  ) {
    const is_celsius = (temperatureUnit ?? 'C') === 'C';

    this.mqttDevice = {
      identifiers: mysaDevice.Id,
      name: mysaDevice.Name,
      manufacturer: 'Mysa',
      model: mysaDevice.Model,
      sw_version: mysaDeviceFirmware?.InstalledVersion,
      serial_number: mysaDeviceSerialNumber
    };

    this.mqttOrigin = {
      name: 'mysa2mqtt',
      sw_version: version,
      support_url: 'https://github.com/bourquep/mysa2mqtt'
    };

    const isAC = mysaDevice.Model.startsWith('AC');
    this.deviceType = isAC ? 'AC' : 'BB';
    this.coalescesDeviceState = !isAC;

    // V2 and in-floor hardware have no current sensor: their status messages carry a duty cycle
    // (in-floor reports a binary `heatStat` relay flag instead) but never a `Current` reading, so
    // power can only be derived from a user-supplied heater rating. AC devices report neither.
    // Testing for these families rather than allowlisting V1 keeps the sensor for unrecognized
    // models, which report `Current` natively today.
    const isV2 = /-v2-/i.test(mysaDevice.Model);
    const isInFloor = /^INF-/i.test(mysaDevice.Model);
    this.isInFloor = isInFloor;
    this.reportedTrackedSensor = isInFloor ? getDeviceTrackedSensor(mysaDevice) : undefined;
    const needsHeaterWatts = isV2 || isInFloor;
    const canReportPower = !isAC && (!needsHeaterWatts || heaterWatts != null);

    this.mqttClimate = new Climate(
      {
        mqtt: this.mqttSettings,
        logger: this.logger,
        component: {
          component: 'climate',
          device: this.mqttDevice,
          origin: this.mqttOrigin,
          unique_id: `mysa_${mysaDevice.Id}_climate`,
          name: 'Thermostat',
          min_temp: mysaDevice.MinSetpoint,
          max_temp: mysaDevice.MaxSetpoint,
          modes: isAC ? HA_AC_MODES : HA_HEAT_ONLY_MODES,
          // Home Assistant's fan_modes list is fixed at discovery time, so it has to be the union across every mode.
          // Where a mode accepts fewer speeds, the command handler below rejects the difference.
          fan_modes: isAC ? buildFanModes(mysaDevice.SupportedCaps) : undefined,
          precision: is_celsius ? 0.1 : 1.0,
          temp_step: is_celsius ? 0.5 : 1.0,
          temperature_unit: 'C',
          optimistic: true
        }
      },
      isAC
        ? [
            'action_topic',
            'current_humidity_topic',
            'current_temperature_topic',
            'mode_state_topic',
            'temperature_state_topic',
            'fan_mode_state_topic'
          ]
        : [
            'action_topic',
            'current_humidity_topic',
            'current_temperature_topic',
            'mode_state_topic',
            'temperature_state_topic'
          ],
      async () => {},
      isAC
        ? ['mode_command_topic', 'power_command_topic', 'temperature_command_topic', 'fan_mode_command_topic']
        : ['mode_command_topic', 'power_command_topic', 'temperature_command_topic'],
      async (topic, message) => {
        switch (topic) {
          case 'mode_command_topic': {
            const messageAsMode = message as MysaDeviceMode;
            const mode: MysaDeviceMode | undefined = isAC
              ? HA_AC_MODES.includes(messageAsMode)
                ? messageAsMode
                : undefined
              : HA_HEAT_ONLY_MODES.includes(messageAsMode)
                ? messageAsMode
                : undefined;
            await this.queueDeviceState(undefined, mode);
            break;
          }

          case 'power_command_topic':
            await this.queueDeviceState(
              undefined,
              message === 'OFF' ? 'off' : message === 'ON' && !isAC ? 'heat' : undefined
            );
            break;

          case 'temperature_command_topic':
            if (message === '') {
              await this.flushPendingDeviceState();
              await this.setDeviceState(undefined, undefined);
            } else {
              let temperature = parseFloat(message);

              if (!is_celsius) {
                const snapHalfC = (c: number) => Math.round(c * 2) / 2;
                const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
                // Snap to 0.5 °C and clamp to device limits
                const setC = snapHalfC(temperature);
                temperature = clamp(setC, this.mysaDevice.MinSetpoint ?? 0, this.mysaDevice.MaxSetpoint ?? 100);
              }

              await this.queueDeviceState(temperature, undefined);
            }
            break;

          case 'fan_mode_command_topic': {
            const messageAsMode = message as MysaFanSpeedMode;
            const currentMode = this.mqttClimate.currentMode as MysaDeviceMode | undefined;
            const supportedModes = buildFanModes(this.mysaDevice.SupportedCaps, currentMode);
            if (!supportedModes.includes(messageAsMode)) {
              // Discovery advertises the union of every mode's speeds, so Home Assistant can offer one the
              // *current* mode does not accept. Ignore it entirely; forwarding it would omit fanSpeed but
              // still reapply the current temperature/mode, which is not a no-op.
              this.logger.warn('Ignoring a fan mode the current device mode does not support', {
                deviceId: this.mysaDevice.Id,
                fanMode: messageAsMode,
                mode: currentMode,
                supportedFanModes: supportedModes
              });
              break;
            }
            await this.setDeviceState(this.mqttClimate.targetTemperature, currentMode, messageAsMode);
            break;
          }
        }
      }
    );

    this.mqttTemperature = new Sensor({
      mqtt: this.mqttSettings,
      logger: this.logger,
      component: {
        component: 'sensor',
        device: this.mqttDevice,
        origin: this.mqttOrigin,
        unique_id: `mysa_${mysaDevice.Id}_temperature`,
        name: 'Current temperature',
        device_class: 'temperature',
        state_class: 'measurement',
        unit_of_measurement: '°C',
        suggested_display_precision: is_celsius ? 0.1 : 0.0,
        force_update: true
      }
    });

    // In-floor thermostats report a floor-probe temperature alongside the ambient air reading. The
    // ambient reading remains the climate's current temperature; the floor probe gets its own sensor.
    this.mqttFloorTemperature = isInFloor
      ? new Sensor({
          mqtt: this.mqttSettings,
          logger: this.logger,
          component: {
            component: 'sensor',
            device: this.mqttDevice,
            origin: this.mqttOrigin,
            unique_id: `mysa_${mysaDevice.Id}_floor_temperature`,
            name: 'Floor temperature',
            device_class: 'temperature',
            state_class: 'measurement',
            unit_of_measurement: '°C',
            suggested_display_precision: is_celsius ? 0.1 : 0.0,
            force_update: true
          }
        })
      : undefined;

    // Built unconditionally so a device that should not expose it can still clear a config published by an earlier
    // run — the discovery topic is retained, so an entity left behind never disappears on its own.
    const temperatureSourceSelect = new Select(
      {
        mqtt: this.mqttSettings,
        logger: this.logger,
        component: {
          component: 'select',
          device: this.mqttDevice,
          origin: this.mqttOrigin,
          unique_id: `mysa_${mysaDevice.Id}_temperature_source`,
          name: 'Temperature source',
          options: Object.values(TEMPERATURE_SOURCE_LABELS),
          entity_category: 'config'
        }
      },
      async (_topic, message) => {
        await this.handleTemperatureSourceCommand(message);
      }
    );

    this.mqttTemperatureSource = isInFloor ? temperatureSourceSelect : undefined;
    this.mqttRetiredTemperatureSource = isInFloor ? undefined : temperatureSourceSelect;

    this.mqttHumidity = new Sensor({
      mqtt: this.mqttSettings,
      logger: this.logger,
      component: {
        component: 'sensor',
        device: this.mqttDevice,
        origin: this.mqttOrigin,
        unique_id: `mysa_${mysaDevice.Id}_humidity`,
        name: 'Current humidity',
        device_class: 'humidity',
        state_class: 'measurement',
        unit_of_measurement: '%',
        suggested_display_precision: 0,
        force_update: true
      }
    });

    const powerSensor = new Sensor({
      mqtt: this.mqttSettings,
      logger: this.logger,
      component: {
        component: 'sensor',
        device: this.mqttDevice,
        origin: this.mqttOrigin,
        unique_id: `mysa_${mysaDevice.Id}_power`,
        name: 'Current power',
        device_class: 'power',
        state_class: 'measurement',
        unit_of_measurement: 'W',
        suggested_display_precision: 0,
        force_update: true
      }
    });

    // The discovery config is retained, so a device that can no longer report power has to have
    // its topic cleared explicitly — otherwise an entity published by an earlier run lingers in
    // Home Assistant forever.
    this.mqttPower = canReportPower ? powerSensor : undefined;
    this.mqttRetiredPower = canReportPower ? undefined : powerSensor;
  }

  async start() {
    if (this.isStarted) {
      return;
    }

    this.isStarted = true;
    this.realtimeGeneration += 1;

    try {
      const deviceStates = await this.mysaApiClient.getDeviceStates();
      const state = deviceStates.DeviceStatesObj[this.mysaDevice.Id];

      // The device may be absent from the account-wide response; still register the entities so the
      // realtime stream and REST poll can populate them later, but skip the state that would deref it.
      if (state != null) {
        await this.publishRestState(state);
      }

      await this.mqttClimate.writeConfig();
      await this.mqttTemperature.writeConfig();
      await this.mqttFloorTemperature?.writeConfig();
      await this.mqttHumidity.writeConfig();

      // Neither REST field is usable as an initial power state: `state.Current.v` always has a
      // non-zero value, even for thermostats that are off, and `state.Duty.v` lags the realtime
      // duty cycle badly. Publish nothing until the first status message arrives.
      if (this.mqttPower != null) {
        await this.mqttPower.setState('state_topic', 'None');
        await this.mqttPower.writeConfig();
      }
      await this.mqttRetiredPower?.removeConfig();

      // Publish the selection from the device record ahead of the discovery config, or 'None' when the record has
      // none, rather than let a retained value from an earlier run stand in for a reading we do not have.
      if (this.mqttTemperatureSource != null) {
        await this.republishTemperatureSource();
        await this.mqttTemperatureSource.writeConfig();
      }
      await this.mqttRetiredTemperatureSource?.removeConfig();

      this.mysaApiClient.emitter.on('statusChanged', this.mysaStatusUpdateHandler);
      this.mysaApiClient.emitter.on('stateChanged', this.mysaStateChangeHandler);

      await this.startRealtimeUpdates();
    } catch (error) {
      this.isStarted = false;
      this.realtimeGeneration += 1;
      this.clearRealtimeRetry();
      throw error;
    }
  }

  /**
   * Refreshes the published entities from a periodic REST state poll.
   *
   * The bridge normally tracks state through the real-time MQTT stream, but that connection never establishes for some
   * fleets (e.g. all-Lite accounts, whose AWS IoT WebSocket handshake fails) and is chronically unstable for others.
   * This keeps Home Assistant current in those cases: the REST `getDeviceStates` endpoint reports fresh temperature,
   * humidity, setpoint and mode for every device type regardless of the real-time path.
   *
   * A no-op until the thermostat is started, and when the poll response omits this device. Power is intentionally not
   * refreshed here — see {@link publishRestState}.
   *
   * @param state - This device's entry from a `getDeviceStates` response, or undefined when it was absent.
   */
  async refreshFromRest(state: DeviceState | undefined): Promise<void> {
    if (!this.isStarted || state == null) {
      return;
    }

    try {
      await this.publishRestState(state);
    } catch (error) {
      this.logger.error('Failed to apply REST state poll', { error, deviceId: this.mysaDevice.Id });
    }
  }

  /**
   * Maps a REST device-state snapshot onto the climate, temperature and humidity entities.
   *
   * Shared by startup and the periodic {@link refreshFromRest} poll. It publishes entity state only; discovery config is
   * written separately. The power sensor is deliberately left untouched: `state.Current` is non-zero even when the
   * thermostat is off and `state.Duty` lags the real-time duty cycle badly, so power is published only from real-time
   * status messages.
   *
   * @param state - This device's entry from a `getDeviceStates` response.
   */
  private async publishRestState(state: DeviceState): Promise<void> {
    this.mqttClimate.currentTemperature = this.resolveCurrentTemperature(state.CorrectedTemp?.v);
    this.mqttClimate.currentHumidity = state.Humidity?.v;
    this.mqttClimate.currentMode =
      MYSA_RAW_MODE_TO_DEVICE_MODE[state.TstatMode?.v as number] ?? this.mqttClimate.currentMode;
    this.mqttClimate.currentFanMode =
      MYSA_RAW_FAN_SPEED_TO_FAN_SPEED_MODE[state.FanSpeed?.v as number] ?? this.mqttClimate.currentFanMode;
    this.mqttClimate.currentAction = this.computeCurrentAction(undefined, state.Duty?.v);
    this.mqttClimate.targetTemperature = this.mqttClimate.currentMode !== 'off' ? state.SetPoint?.v : undefined;

    await this.mqttTemperature.setState(
      'state_topic',
      state.CorrectedTemp != null ? state.CorrectedTemp.v.toFixed(2) : 'None'
    );
    await this.mqttHumidity.setState('state_topic', state.Humidity != null ? state.Humidity.v.toFixed(2) : 'None');
  }

  async stop() {
    this.clearPendingDeviceState();
    this.deviceStateGeneration += 1;

    if (!this.isStarted) {
      return;
    }

    this.isStarted = false;
    this.realtimeGeneration += 1;
    this.clearRealtimeRetry();

    await this.stopRealtimeUpdates();

    this.mysaApiClient.emitter.off('statusChanged', this.mysaStatusUpdateHandler);
    this.mysaApiClient.emitter.off('stateChanged', this.mysaStateChangeHandler);

    await this.mqttPower?.setState('state_topic', 'None');
    await this.mqttTemperature.setState('state_topic', 'None');
    await this.mqttFloorTemperature?.setState('state_topic', 'None');
    await this.mqttHumidity.setState('state_topic', 'None');
    // 'None' is not one of the configured options, so setSelectedOption would warn and drop it.
    await this.mqttTemperatureSource?.setState('state_topic', 'None');
  }

  /**
   * Whether the climate entity reports the floor probe rather than the ambient air sensor.
   *
   * @returns True when the climate entity should report the floor probe.
   */
  private get usesFloorTemperature(): boolean {
    return resolveTemperatureSource(this.isInFloor, this.reportedTrackedSensor) === 'floor';
  }

  /**
   * Picks the reading to publish as the climate entity's current temperature.
   *
   * The **Current temperature** and **Floor temperature** sensors are unaffected: each keeps reporting its own probe
   * regardless of which one drives the climate entity.
   *
   * @param ambientTemperature - The ambient air reading from the status message or REST poll being applied.
   * @returns The floor-probe reading when this thermostat tracks the floor, otherwise the ambient reading.
   */
  private resolveCurrentTemperature(ambientTemperature: number | undefined): number | undefined {
    if (!this.usesFloorTemperature) {
      return ambientTemperature;
    }

    if (this.lastFloorTemperature == null) {
      // The selection comes from the device record at startup, but the probe reading only ever arrives on realtime
      // status messages. Until one does — and for good on accounts whose realtime stream delivers nothing — fall back
      // to ambient rather than blanking the entity out, and say so once.
      if (!this.warnedAboutMissingFloorTemperature) {
        this.warnedAboutMissingFloorTemperature = true;
        this.logger.warn(
          'Device regulates against the floor probe, but no floor temperature has been received over the realtime connection yet; using the ambient temperature until one arrives',
          { deviceId: this.mysaDevice.Id, model: this.mysaDevice.Model }
        );
      }

      return ambientTemperature;
    }

    return this.lastFloorTemperature;
  }

  /**
   * Applies a temperature-source command from Home Assistant.
   *
   * The select component applies the requested option to its own state before this runs and never reverts it — it has
   * no optimistic flag to turn off — so both the rejection and the failure path have to republish the truth explicitly,
   * or Home Assistant is left showing a selection the thermostat never accepted.
   *
   * @param message - The raw payload published to the command topic.
   */
  private async handleTemperatureSourceCommand(message: string): Promise<void> {
    const requested = parseTemperatureSource(message);

    if (requested === undefined) {
      this.logger.warn('Ignoring an unrecognized temperature source command', {
        deviceId: this.mysaDevice.Id,
        message
      });
      await this.republishTemperatureSource();
      return;
    }

    try {
      await this.mysaApiClient.setTrackedSensor(this.mysaDevice.Id, requested);
    } catch (error) {
      this.logger.error('Failed to change the tracked sensor', {
        error,
        deviceId: this.mysaDevice.Id,
        trackedSensor: requested
      });
      await this.republishTemperatureSource();
    }
  }

  /**
   * Republishes the sensor the device last reported regulating against, discarding whatever the select entity is
   * currently showing.
   *
   * Publishes nothing but `'None'` when no selection has been reported yet. Unlike {@link resolveTemperatureSource},
   * which must pick some temperature for the climate entity to display, this entity reports the device's own setting
   * and must not invent one.
   */
  private async republishTemperatureSource(): Promise<void> {
    if (this.reportedTrackedSensor === undefined) {
      await this.mqttTemperatureSource?.setState('state_topic', 'None');
      return;
    }

    await this.mqttTemperatureSource?.setSelectedOption(TEMPERATURE_SOURCE_LABELS[this.reportedTrackedSensor]);
  }

  private async setDeviceState(setPoint?: number, mode?: MysaDeviceMode, fanSpeed?: MysaFanSpeedMode): Promise<void> {
    try {
      await this.mysaApiClient.setDeviceState(this.mysaDevice.Id, setPoint, mode, fanSpeed);
    } catch (error) {
      this.logger.error('Failed to update Mysa device state', { error, deviceId: this.mysaDevice.Id });
    }
  }

  /**
   * Holds a mode or setpoint command for {@link COMMAND_COALESCE_WINDOW_MS}, merging it with any other received in the
   * same window, so the device gets one command carrying both. The latest value of each field wins.
   *
   * Resolves without waiting for the window: mqtt2ha's `Climate` runs its command callback one call at a time, so
   * waiting here would hold back the very command this is waiting for. A device that does not coalesce (see
   * {@link COMMAND_COALESCE_WINDOW_MS}) gets the command right away instead.
   *
   * @param setPoint - The requested set point, or undefined to leave it unchanged.
   * @param mode - The requested mode, or undefined to leave it unchanged.
   * @returns A promise that settles once the command is queued, or sent on a device that does not coalesce.
   */
  private async queueDeviceState(setPoint?: number, mode?: MysaDeviceMode): Promise<void> {
    if (!this.coalescesDeviceState) {
      await this.setDeviceState(setPoint, mode);
      return;
    }

    if (setPoint === undefined && mode === undefined) {
      return;
    }

    const pending = (this.pendingDeviceState ??= {});
    if (setPoint !== undefined) {
      pending.setPoint = setPoint;
    }
    if (mode !== undefined) {
      pending.mode = mode;
    }

    this.pendingDeviceStateTimer ??= setTimeout(() => {
      void this.flushPendingDeviceState();
    }, COMMAND_COALESCE_WINDOW_MS);
  }

  /**
   * Sends the queued mode and setpoint now, as one device command.
   *
   * @returns A promise that settles once every coalesced device command sent so far has completed.
   */
  private flushPendingDeviceState(): Promise<void> {
    const pending = this.pendingDeviceState;
    this.clearPendingDeviceState();

    if (pending != null) {
      const generation = this.deviceStateGeneration;
      this.deviceStateFlush = this.deviceStateFlush.then(async () => {
        if (generation === this.deviceStateGeneration) {
          await this.setDeviceState(pending.setPoint, pending.mode);
        }
      });
    }

    return this.deviceStateFlush;
  }

  private clearPendingDeviceState(): void {
    clearTimeout(this.pendingDeviceStateTimer);
    this.pendingDeviceStateTimer = undefined;
    this.pendingDeviceState = undefined;
  }

  private async startRealtimeUpdates(): Promise<void> {
    const realtimeGeneration = this.realtimeGeneration;

    try {
      await this.mysaApiClient.startRealtimeUpdates(this.mysaDevice.Id);

      if (!this.isStarted || realtimeGeneration !== this.realtimeGeneration) {
        await this.stopRealtimeUpdates();
        return;
      }

      this.realtimeRetryAttempt = 0;
      this.logger.info('Started realtime updates', { deviceId: this.mysaDevice.Id });
    } catch (error) {
      if (this.isStarted && realtimeGeneration === this.realtimeGeneration) {
        this.scheduleRealtimeRetry(error);
      }
    }
  }

  private async stopRealtimeUpdates(): Promise<void> {
    try {
      await this.mysaApiClient.stopRealtimeUpdates(this.mysaDevice.Id);
    } catch (error) {
      this.logger.warn('Failed to stop realtime updates', { error, deviceId: this.mysaDevice.Id });
    }
  }

  private scheduleRealtimeRetry(error: unknown): void {
    if (!this.isStarted || this.realtimeRetryTimer != null) {
      return;
    }

    const retryExponent = Math.min(this.realtimeRetryAttempt, REALTIME_RETRY_MAX_EXPONENT);
    const delayMs = Math.min(REALTIME_RETRY_MAX_DELAY_MS, REALTIME_RETRY_INITIAL_DELAY_MS * 2 ** retryExponent);
    this.realtimeRetryAttempt = Math.min(this.realtimeRetryAttempt + 1, REALTIME_RETRY_MAX_EXPONENT);

    this.logger.error('Failed to start realtime updates; retrying', {
      error,
      deviceId: this.mysaDevice.Id,
      retryDelayMs: delayMs
    });

    this.realtimeRetryTimer = setTimeout(() => {
      this.realtimeRetryTimer = undefined;
      void this.startRealtimeUpdates();
    }, delayMs);
  }

  private clearRealtimeRetry(): void {
    if (this.realtimeRetryTimer == null) {
      return;
    }

    clearTimeout(this.realtimeRetryTimer);
    this.realtimeRetryTimer = undefined;
  }

  private async handleMysaStatusUpdate(status: Status) {
    if (!this.isStarted || status.deviceId !== this.mysaDevice.Id) {
      return;
    }

    // Track both before publishing: the device's sensor selection decides which reading the climate entity gets, and
    // the probe reading has to outlive this message so a later REST poll cannot revert the entity to ambient.
    //
    // Both are guarded rather than assigned unconditionally, for the same reason the fan-mode update in
    // handleMysaStateChange is: a field missing from one message means "not reported", not "unset". Overwriting with
    // undefined would drop the climate entity to ambient for a single cycle and flap back on the next status.
    if (status.trackedSensor !== undefined) {
      this.reportedTrackedSensor = status.trackedSensor;
      // Republished on every status rather than only on change: the device reports its selection every few seconds,
      // so this is what pulls the select entity back into line after a lost write or a change made in the Mysa app.
      await this.mqttTemperatureSource?.setSelectedOption(TEMPERATURE_SOURCE_LABELS[status.trackedSensor]);
    }
    if (status.floorTemperature != null) {
      this.lastFloorTemperature = status.floorTemperature;
    }

    this.mqttClimate.currentAction = this.computeCurrentAction(status.current, status.dutyCycle);
    this.mqttClimate.currentTemperature = this.resolveCurrentTemperature(status.temperature);
    this.mqttClimate.currentHumidity = status.humidity;
    this.mqttClimate.targetTemperature = this.mqttClimate.currentMode !== 'off' ? status.setPoint : undefined;

    if (this.mqttPower != null) {
      const watts = this.computeWatts(status);
      this.logger.debug('Computed power draw', { current: status.current, dutyCycle: status.dutyCycle, watts });
      await this.mqttPower.setState('state_topic', watts != null ? watts.toFixed(2) : 'None');
    }

    await this.mqttTemperature.setState('state_topic', status.temperature.toFixed(2));
    if (status.floorTemperature != null) {
      await this.mqttFloorTemperature?.setState('state_topic', status.floorTemperature.toFixed(2));
    }
    await this.mqttHumidity.setState('state_topic', status.humidity.toFixed(2));
  }

  private async handleMysaStateChange(state: StateChange) {
    if (!this.isStarted || state.deviceId !== this.mysaDevice.Id) {
      return;
    }

    // The device acknowledges a tracked-sensor change here, about a second after the command and well ahead of the
    // next periodic status, so this is what makes the select entity feel responsive.
    if (state.trackedSensor !== undefined) {
      this.reportedTrackedSensor = state.trackedSensor;
      await this.mqttTemperatureSource?.setSelectedOption(TEMPERATURE_SOURCE_LABELS[state.trackedSensor]);
    }

    switch (state.mode) {
      case 'off':
        this.mqttClimate.currentMode = 'off';
        this.mqttClimate.currentAction = 'off';
        this.mqttClimate.targetTemperature = undefined;
        this.mqttClimate.currentFanMode = undefined;
        break;

      case 'heat':
      case 'cool':
      case 'auto':
        this.mqttClimate.currentMode = state.mode;
        if (this.deviceType === 'AC') {
          this.mqttClimate.currentAction = this.computeCurrentAction();
        }
        this.mqttClimate.targetTemperature = state.setPoint;
        // Only update fan mode if the device reported one — AC-V1-X in heat mode
        // omits the fn field entirely, which would otherwise overwrite the known state with undefined
        if (state.fanSpeed !== undefined) {
          this.mqttClimate.currentFanMode = state.fanSpeed;
        }
        break;

      case 'dry':
      case 'fan_only':
        this.mqttClimate.currentMode = state.mode;
        this.mqttClimate.currentAction = this.computeCurrentAction();
        // Only update fan mode if the device reported one — AC-V1-X in heat mode
        // omits the fn field entirely, which would otherwise overwrite the known state with undefined
        if (state.fanSpeed !== undefined) {
          this.mqttClimate.currentFanMode = state.fanSpeed;
        }
        break;

      default:
        // A state change without a mode still carries a valid setPoint (and
        // possibly a fan speed). Apply what we received without touching the
        // mode or action — dropping the whole update left Home Assistant
        // showing a stale target temperature.
        if (this.mqttClimate.currentMode !== 'off') {
          this.mqttClimate.targetTemperature = state.setPoint;
        }
        if (state.fanSpeed !== undefined) {
          this.mqttClimate.currentFanMode = state.fanSpeed;
        }
        break;
    }
  }

  private computeWatts(status: Status): number | undefined {
    if (status.current != null && this.mysaDevice.Voltage != null) {
      return this.mysaDevice.Voltage * status.current;
    }

    if (status.dutyCycle != null && this.heaterWatts != null) {
      // The duty cycle is a 0.0-1.0 fraction of the heating element's rated output. Clamping
      // bounds the error should some firmware ever report it on a different scale.
      return this.heaterWatts * Math.min(Math.max(status.dutyCycle, 0), 1);
    }

    return undefined;
  }

  private computeCurrentAction(current?: number, dutyCycle?: number): ClimateAction {
    const currentModeAsMode = this.mqttClimate.currentMode as MysaDeviceMode;
    const mode = HA_AC_MODES.includes(currentModeAsMode) ? currentModeAsMode : undefined;

    switch (mode) {
      case 'off':
        return 'off';
      case 'heat':
        switch (this.deviceType) {
          case 'BB':
            if (current != null) {
              return current > 0 ? 'heating' : 'idle';
            }
            return (dutyCycle ?? 0) > 0 ? 'heating' : 'idle';
          default:
            return 'heating';
        }
      case 'cool':
        return 'cooling';
      case 'fan_only':
        return 'fan';
      case 'dry':
        return 'drying';
      default:
        return 'idle';
    }
  }
}
