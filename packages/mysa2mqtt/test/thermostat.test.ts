import { SupportedCaps } from 'mysa-js-sdk';
import { describe, expect, it, vi } from 'vitest';

// thermostat.ts pulls `version` from options.ts, whose module body parses process.argv and exits when the mandatory
// credential options are absent — which they are under vitest.
vi.mock('@/options', () => ({ version: '0.0.0-test' }));

const { buildFanModes, computeWatts, parseTemperatureSource, resolveTemperatureSource, TEMPERATURE_SOURCE_LABELS } =
  await import('@/thermostat');

/**
 * `SupportedCaps` as actually reported by an AC-V1-0 driving a DAIKIN mini-split (caps version 1.2). No device-wide
 * `fanSpeeds` list, and a per-mode list that differs by mode.
 */
const AC_V1_0_CAPS: SupportedCaps = {
  tempRange: [16, 30],
  version: '1.2',
  keys: [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 21, 39, 40],
  modes: {
    2: { temperatures: [16, 30], fanSpeeds: [1] }, // auto
    3: { temperatures: [16, 30], fanSpeeds: [1, 3, 5, 7] }, // heat
    4: { temperatures: [16, 30], fanSpeeds: [1, 3, 5, 7] }, // cool
    5: { temperatures: [25], fanSpeeds: [3, 5, 7] }, // fan_only
    6: { temperatures: [16, 30], fanSpeeds: [1] } // dry
  }
};

describe('buildFanModes', () => {
  it('advertises the union across modes when no mode is given', () => {
    // This is what discovery publishes: Home Assistant's fan_modes list is fixed, so it has to cover every mode.
    expect(buildFanModes(AC_V1_0_CAPS)).toEqual(['auto', 'low', 'medium', 'high']);
  });

  it('reports every speed for a mode that supports them all', () => {
    expect(buildFanModes(AC_V1_0_CAPS, 'cool')).toEqual(['auto', 'low', 'medium', 'high']);
  });

  it('reports only auto for a mode that runs the fan at a fixed speed', () => {
    expect(buildFanModes(AC_V1_0_CAPS, 'dry')).toEqual(['auto']);
    expect(buildFanModes(AC_V1_0_CAPS, 'auto')).toEqual(['auto']);
  });

  it('omits auto for a mode that does not offer it', () => {
    expect(buildFanModes(AC_V1_0_CAPS, 'fan_only')).toEqual(['low', 'medium', 'high']);
  });

  it('falls back to the device-wide union for a mode that enumerates no speeds', () => {
    const caps: SupportedCaps = { ...AC_V1_0_CAPS, modes: { ...AC_V1_0_CAPS.modes, 6: { temperatures: [20] } } };

    expect(buildFanModes(caps, 'dry')).toEqual(['auto', 'low', 'medium', 'high']);
  });

  it('ignores a per-mode list of unrecognized values rather than rejecting every speed', () => {
    const caps: SupportedCaps = {
      ...AC_V1_0_CAPS,
      modes: { ...AC_V1_0_CAPS.modes, 4: { temperatures: [20], fanSpeeds: [91, 92] } }
    };

    // Carrying 91/92 through would leave nothing after the raw-value filter, and an empty list rejects every
    // fan-speed command for the mode. The SDK's send map falls through in the same situation.
    expect(buildFanModes(caps, 'cool')).toEqual(['auto', 'low', 'medium', 'high']);
  });

  it('prefers the device-wide list alone for a mode that enumerates none, matching the SDK send map', () => {
    const caps: SupportedCaps = {
      tempRange: [16, 30],
      version: '1.2',
      keys: [3, 4],
      fanSpeeds: [1, 2, 4],
      modes: { 4: { temperatures: [20] }, 5: { temperatures: [25], fanSpeeds: [7] } }
    };

    // `high` comes only from fan-only. Advertising it for cool would pass validation here and then fail in the
    // SDK, which builds cool's send map from the device-wide list alone.
    expect(buildFanModes(caps, 'cool')).toEqual(['auto', 'low', 'medium']);
  });

  it('falls back to the device-wide union for a mode the device does not report at all', () => {
    expect(buildFanModes(AC_V1_0_CAPS, 'off')).toEqual(['auto', 'low', 'medium', 'high']);
  });

  it('is permissive when the device reports no capabilities', () => {
    expect(buildFanModes(undefined)).toEqual(['auto', 'low', 'medium', 'high', 'max']);
  });

  it('advertises the canonical speeds when fan support is declared only through keys', () => {
    const caps: SupportedCaps = { tempRange: [16, 30], version: '1.2', keys: [3, 4], modes: {} };

    expect(buildFanModes(caps)).toEqual(['auto', 'low', 'medium', 'high']);
  });

  it('advertises auto only when the device declares no fan support', () => {
    const caps: SupportedCaps = { tempRange: [16, 30], version: '1.2', keys: [3], modes: {} };

    expect(buildFanModes(caps)).toEqual(['auto']);
  });
});

describe('computeWatts', () => {
  const V1_DEVICE = { MaxCurrent: '30.211935', Voltage: 240 };

  it('scales the heater rating by the share of MaxCurrent a V1 thermostat reports', () => {
    expect(computeWatts({ current: 7.55 }, V1_DEVICE, 3500)).toBeCloseTo(875, 0);
    expect(computeWatts({ current: 30.21 }, V1_DEVICE, 3500)).toBeCloseTo(3500, 0);
    expect(computeWatts({ current: 0 }, V1_DEVICE, 3500)).toBe(0);
  });

  it('never exceeds the heater rating', () => {
    expect(computeWatts({ current: 40 }, V1_DEVICE, 3500)).toBe(3500);
  });

  it('multiplies voltage by current for a V1 thermostat with no heater rating', () => {
    expect(computeWatts({ current: 7.55 }, V1_DEVICE, undefined)).toBeCloseTo(1812);
  });

  it('falls back to voltage times current when MaxCurrent is unusable', () => {
    for (const MaxCurrent of [undefined, '', '0', 'unknown']) {
      expect(computeWatts({ current: 5 }, { MaxCurrent, Voltage: 240 }, 3500)).toBe(1200);
    }
  });

  it('applies the duty cycle to the heater rating for devices that report no current', () => {
    expect(computeWatts({ dutyCycle: 0.5 }, V1_DEVICE, 1500)).toBe(750);
    expect(computeWatts({ dutyCycle: 2 }, V1_DEVICE, 1500)).toBe(1500);
  });

  it('is undefined when there is nothing to compute from', () => {
    expect(computeWatts({}, V1_DEVICE, 1500)).toBeUndefined();
    expect(computeWatts({ dutyCycle: 0.5 }, V1_DEVICE, undefined)).toBeUndefined();
    expect(computeWatts({ current: 5 }, {}, undefined)).toBeUndefined();
  });
});

describe('resolveTemperatureSource', () => {
  it('follows the sensor an in-floor thermostat reports regulating against', () => {
    expect(resolveTemperatureSource(true, 'floor')).toBe('floor');
    expect(resolveTemperatureSource(true, 'ambient')).toBe('ambient');
  });

  it('uses ambient for an in-floor thermostat that has not reported a selection yet', () => {
    // Neither the device record nor a realtime status message has reported a selection. Ambient is the pre-existing
    // behaviour.
    expect(resolveTemperatureSource(true, undefined)).toBe('ambient');
  });

  it('never reports floor for a device that has no floor probe', () => {
    // Baseboard V2 units share the status message type that carries the selection, but never populate the field.
    expect(resolveTemperatureSource(false, undefined)).toBe('ambient');
    expect(resolveTemperatureSource(false, 'floor')).toBe('ambient');
  });
});

describe('temperature source labels', () => {
  it('advertises capitalized labels', () => {
    expect(TEMPERATURE_SOURCE_LABELS).toEqual({ ambient: 'Ambient', floor: 'Floor' });
  });

  it('parses back every label it publishes', () => {
    // The invariant that matters: Home Assistant only ever echoes a string from `options`, and setSelectedOption
    // silently drops anything outside that list. If the two sides ever diverge the entity stops working entirely.
    for (const trackedSensor of ['ambient', 'floor'] as const) {
      expect(parseTemperatureSource(TEMPERATURE_SOURCE_LABELS[trackedSensor])).toBe(trackedSensor);
    }
  });

  it('rejects anything that is not an advertised label', () => {
    // The select component hands its callback the raw payload even when it is not a configured option, so these all
    // reach this function. Passing one through would publish a command with no sensor set. The lowercase spellings
    // are the SDK's own MysaTrackedSensor values — close enough to the labels to be worth pinning down.
    for (const payload of ['', ' ', 'floor', 'ambient', 'FLOOR', 'None', 'null', 'true', '3', 'Floor ', '{"tr":3}']) {
      expect(parseTemperatureSource(payload)).toBeUndefined();
    }
  });
});
