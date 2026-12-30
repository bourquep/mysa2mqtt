import { Logger, MqttSettings } from 'mqtt2ha';
import { DeviceBase, MysaApiClient } from 'mysa-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type CommandCallback = (topic: string, message: string) => Promise<void>;

interface ClimateState {
  currentMode: string | undefined;
  targetTemperature: number | undefined;
}

/** Each constructed climate entity and the command callback it was given, in construction order. */
const climates = vi.hoisted((): { state: ClimateState; onCommand: CommandCallback }[] => []);

// The real entities connect to an MQTT broker as soon as they are constructed. These stand-ins only capture the climate
// entity's command callback, which is the seam Home Assistant commands arrive through.
vi.mock('mqtt2ha', () => {
  class Climate {
    currentMode: string | undefined;
    targetTemperature: number | undefined;

    constructor(
      _settings: unknown,
      _stateTopics: unknown,
      _onState: unknown,
      _commandTopics: unknown,
      onCommand: CommandCallback
    ) {
      climates.push({ state: this, onCommand });
    }
  }

  class Entity {
    async writeConfig() {}
    async removeConfig() {}
    async setState() {}
    async setSelectedOption() {}
  }

  return { Climate, Select: Entity, Sensor: Entity };
});

vi.mock('@/options', () => ({ version: '0.0.0-test' }));

const { COMMAND_COALESCE_WINDOW_MS, Thermostat } = await import('@/thermostat');

const DEVICE_ID = 'device-1';

function createThermostat(model = 'BB-V2-0') {
  const setDeviceState = vi.fn<MysaApiClient['setDeviceState']>().mockResolvedValue(undefined);
  const apiClient = { setDeviceState } as unknown as MysaApiClient;
  const device = { Id: DEVICE_ID, Name: 'Living room', Model: model, MinSetpoint: 5, MaxSetpoint: 30 } as DeviceBase;
  const logger = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;

  climates.length = 0;
  const thermostat = new Thermostat(apiClient, device, {} as MqttSettings, logger, undefined, undefined, 'C');
  const { state: climate, onCommand: sendCommand } = climates[0];

  return { thermostat, climate, sendCommand, setDeviceState };
}

describe('Thermostat command coalescing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends a mode followed closely by a setpoint as one command', async () => {
    const { sendCommand, setDeviceState } = createThermostat();

    await sendCommand('mode_command_topic', 'heat');
    await vi.advanceTimersByTimeAsync(5);
    await sendCommand('temperature_command_topic', '22.5');
    await vi.advanceTimersByTimeAsync(COMMAND_COALESCE_WINDOW_MS);

    expect(setDeviceState).toHaveBeenCalledTimes(1);
    expect(setDeviceState).toHaveBeenCalledWith(DEVICE_ID, 22.5, 'heat', undefined);
  });

  it('sends a setpoint followed closely by a mode as one command', async () => {
    const { sendCommand, setDeviceState } = createThermostat();

    await sendCommand('temperature_command_topic', '22.5');
    await vi.advanceTimersByTimeAsync(5);
    await sendCommand('mode_command_topic', 'heat');
    await vi.advanceTimersByTimeAsync(COMMAND_COALESCE_WINDOW_MS);

    expect(setDeviceState).toHaveBeenCalledTimes(1);
    expect(setDeviceState).toHaveBeenCalledWith(DEVICE_ID, 22.5, 'heat', undefined);
  });

  it('sends commands further apart than the window separately', async () => {
    const { sendCommand, setDeviceState } = createThermostat();

    await sendCommand('mode_command_topic', 'heat');
    await vi.advanceTimersByTimeAsync(500);
    await sendCommand('temperature_command_topic', '22.5');
    await vi.advanceTimersByTimeAsync(COMMAND_COALESCE_WINDOW_MS);

    expect(setDeviceState).toHaveBeenCalledTimes(2);
    expect(setDeviceState).toHaveBeenNthCalledWith(1, DEVICE_ID, undefined, 'heat', undefined);
    expect(setDeviceState).toHaveBeenNthCalledWith(2, DEVICE_ID, 22.5, undefined, undefined);
  });

  it('merges a power-on with a setpoint', async () => {
    const { sendCommand, setDeviceState } = createThermostat();

    await sendCommand('power_command_topic', 'ON');
    await sendCommand('temperature_command_topic', '22.5');
    await vi.advanceTimersByTimeAsync(COMMAND_COALESCE_WINDOW_MS);

    expect(setDeviceState).toHaveBeenCalledTimes(1);
    expect(setDeviceState).toHaveBeenCalledWith(DEVICE_ID, 22.5, 'heat', undefined);
  });

  it('keeps only the latest setpoint received within the window', async () => {
    const { sendCommand, setDeviceState } = createThermostat();

    await sendCommand('temperature_command_topic', '20');
    await sendCommand('temperature_command_topic', '21');
    await sendCommand('temperature_command_topic', '22.5');
    await vi.advanceTimersByTimeAsync(COMMAND_COALESCE_WINDOW_MS);

    expect(setDeviceState).toHaveBeenCalledTimes(1);
    expect(setDeviceState).toHaveBeenCalledWith(DEVICE_ID, 22.5, undefined, undefined);
  });

  it('sends a pending command before an empty setpoint command', async () => {
    const { sendCommand, setDeviceState } = createThermostat();

    await sendCommand('mode_command_topic', 'heat');
    await sendCommand('temperature_command_topic', '');

    expect(setDeviceState).toHaveBeenCalledTimes(2);
    expect(setDeviceState).toHaveBeenNthCalledWith(1, DEVICE_ID, undefined, 'heat', undefined);
    expect(setDeviceState).toHaveBeenNthCalledWith(2, DEVICE_ID, undefined, undefined, undefined);

    await vi.advanceTimersByTimeAsync(COMMAND_COALESCE_WINDOW_MS);
    expect(setDeviceState).toHaveBeenCalledTimes(2);
  });

  it('sends an AC setpoint and mode separately, so the setpoint keeps its heating or cooling target', async () => {
    const { sendCommand, setDeviceState } = createThermostat('AC-V1-0');

    await sendCommand('temperature_command_topic', '19');
    await sendCommand('mode_command_topic', 'off');
    await vi.advanceTimersByTimeAsync(COMMAND_COALESCE_WINDOW_MS);

    expect(setDeviceState).toHaveBeenCalledTimes(2);
    expect(setDeviceState).toHaveBeenNthCalledWith(1, DEVICE_ID, 19, undefined, undefined);
    expect(setDeviceState).toHaveBeenNthCalledWith(2, DEVICE_ID, undefined, 'off', undefined);
  });

  it('builds an AC fan mode command from one snapshot of the mode and setpoint', async () => {
    const { climate, sendCommand, setDeviceState } = createThermostat('AC-V1-0');
    climate.currentMode = 'heat';
    climate.targetTemperature = 22;
    // State published while the setpoint command is in flight, as a REST poll would.
    setDeviceState.mockImplementationOnce(async () => {
      climate.currentMode = 'cool';
      climate.targetTemperature = 19;
    });

    await sendCommand('temperature_command_topic', '19');
    await sendCommand('fan_mode_command_topic', 'low');

    expect(setDeviceState).toHaveBeenLastCalledWith(DEVICE_ID, 19, 'cool', 'low');
  });

  it('drops a coalesced command queued behind one in flight when the thermostat stops', async () => {
    const { thermostat, sendCommand, setDeviceState } = createThermostat();
    let finishFirst: () => void = () => {};
    setDeviceState.mockImplementationOnce(() => new Promise<void>((resolve) => (finishFirst = resolve)));

    await sendCommand('mode_command_topic', 'heat');
    await vi.advanceTimersByTimeAsync(COMMAND_COALESCE_WINDOW_MS);
    await sendCommand('temperature_command_topic', '22.5');
    await vi.advanceTimersByTimeAsync(COMMAND_COALESCE_WINDOW_MS);
    await thermostat.stop();
    finishFirst();
    await vi.advanceTimersByTimeAsync(COMMAND_COALESCE_WINDOW_MS);

    expect(setDeviceState).toHaveBeenCalledTimes(1);
  });

  it('drops a pending command when the thermostat stops', async () => {
    const { thermostat, sendCommand, setDeviceState } = createThermostat();

    await sendCommand('mode_command_topic', 'heat');
    await thermostat.stop();
    await vi.advanceTimersByTimeAsync(COMMAND_COALESCE_WINDOW_MS * 2);

    expect(setDeviceState).not.toHaveBeenCalled();
  });
});
