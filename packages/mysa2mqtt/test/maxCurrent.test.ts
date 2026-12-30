import { DeviceBase, Devices } from 'mysa-js-sdk';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// thermostat.ts pulls in options.ts, which exits when the mandatory credential options are absent.
vi.mock('@/options', () => ({ version: '0.0.0-test' }));

const { MAX_CURRENT_REFRESH_INTERVAL_MS, startMaxCurrentRefresh } = await import('@/maxCurrent');
const { computeWatts } = await import('@/thermostat');

function createThermostat(id: string, usesMaxCurrent = true) {
  const mysaDevice: DeviceBase = { Id: id, Model: 'BB-V1-1', Name: id, MaxCurrent: '12.87', Voltage: 240 };
  return { mysaDevice, usesMaxCurrent };
}

/** A `getDevices` response holding only the given `MaxCurrent` values, keyed by device id. */
function devicesWith(maxCurrents: Record<string, string | undefined>): Devices {
  return {
    DevicesObj: Object.fromEntries(
      Object.entries(maxCurrents).map(([Id, MaxCurrent]) => [Id, { Id, Model: 'BB-V1-1', MaxCurrent }])
    )
  };
}

describe('startMaxCurrentRefresh', () => {
  const getDevices = vi.fn<() => Promise<Devices>>();
  const info = vi.fn();
  const warn = vi.fn();
  const logger = { info, warn } as unknown as pino.Logger;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('applies a changed value to the power calculation', async () => {
    const thermostat = createThermostat('bedroom');
    getDevices.mockResolvedValue(devicesWith({ bedroom: '11.83' }));

    startMaxCurrentRefresh({ getDevices }, [thermostat], logger);
    expect(computeWatts({ current: 11.83 }, thermostat.mysaDevice, 1500)).toBeLessThan(1400);

    await vi.advanceTimersByTimeAsync(MAX_CURRENT_REFRESH_INTERVAL_MS);

    expect(computeWatts({ current: 11.83 }, thermostat.mysaDevice, 1500)).toBe(1500);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it('makes one request per interval for all thermostats', async () => {
    getDevices.mockResolvedValue(devicesWith({ bedroom: '12.87', office: '8.83' }));
    const [bedroom, office] = [createThermostat('bedroom'), createThermostat('office')];

    startMaxCurrentRefresh({ getDevices }, [bedroom, office], logger);
    expect(getDevices).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2 * MAX_CURRENT_REFRESH_INTERVAL_MS);

    expect(getDevices).toHaveBeenCalledTimes(2);
    expect(bedroom.mysaDevice.MaxCurrent).toBe('12.87');
    expect(office.mysaDevice.MaxCurrent).toBe('8.83');
    // Only the office changed, and only on the first refresh.
    expect(info).toHaveBeenCalledTimes(1);
  });

  it('makes no requests when no thermostat needs the value', async () => {
    startMaxCurrentRefresh({ getDevices }, [createThermostat('kitchen', false)], logger);

    await vi.advanceTimersByTimeAsync(MAX_CURRENT_REFRESH_INTERVAL_MS);

    expect(getDevices).not.toHaveBeenCalled();
  });

  it('keeps the last value when the record has no usable one', async () => {
    const thermostat = createThermostat('bedroom');
    startMaxCurrentRefresh({ getDevices }, [thermostat], logger);

    for (const response of [{}, { bedroom: undefined }, { bedroom: '' }, { bedroom: '0' }, { bedroom: 'unknown' }]) {
      getDevices.mockResolvedValueOnce(devicesWith(response));
      await vi.advanceTimersByTimeAsync(MAX_CURRENT_REFRESH_INTERVAL_MS);
      expect(thermostat.mysaDevice.MaxCurrent).toBe('12.87');
    }

    expect(getDevices).toHaveBeenCalledTimes(5);
  });

  it('keeps the last value when a request fails, and tries again', async () => {
    const thermostat = createThermostat('bedroom');
    getDevices.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(devicesWith({ bedroom: '11.83' }));
    startMaxCurrentRefresh({ getDevices }, [thermostat], logger);

    await vi.advanceTimersByTimeAsync(MAX_CURRENT_REFRESH_INTERVAL_MS);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(thermostat.mysaDevice.MaxCurrent).toBe('12.87');

    await vi.advanceTimersByTimeAsync(MAX_CURRENT_REFRESH_INTERVAL_MS);
    expect(thermostat.mysaDevice.MaxCurrent).toBe('11.83');
  });
});
