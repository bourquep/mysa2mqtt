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

import { MysaApiClient } from 'mysa-js-sdk';
import pino from 'pino';
import { Thermostat } from './thermostat';

/** How often to re-read each thermostat's `MaxCurrent`. It rarely changes, and every refresh is a request to Mysa. */
export const MAX_CURRENT_REFRESH_INTERVAL_MS = 3_600_000;

/**
 * Starts the periodic refresh of the `MaxCurrent` that V1 thermostats scale their reported current by.
 *
 * Mysa can change the value while mysa2mqtt is running, and a stale one skews the power computed from it. A failed
 * refresh, or a record without a usable value, keeps the last known one. One request covers the whole account, and none
 * is made when no thermostat needs the value.
 *
 * @param client - Authenticated Mysa API client.
 * @param thermostats - All thermostats; those that do not need the value are skipped.
 * @param logger - Logger for changes and failures.
 */
export function startMaxCurrentRefresh(
  client: Pick<MysaApiClient, 'getDevices'>,
  thermostats: Pick<Thermostat, 'mysaDevice' | 'usesMaxCurrent'>[],
  logger: pino.Logger
): void {
  const refreshable = thermostats.filter((thermostat) => thermostat.usesMaxCurrent);
  if (refreshable.length === 0) {
    return;
  }

  setInterval(() => {
    void (async () => {
      try {
        const devices = await client.getDevices();
        for (const { mysaDevice } of refreshable) {
          const maxCurrent = devices.DevicesObj[mysaDevice.Id]?.MaxCurrent;
          if (Number(maxCurrent) > 0 && maxCurrent !== mysaDevice.MaxCurrent) {
            logger.info(
              { deviceId: mysaDevice.Id },
              `MaxCurrent changed from ${mysaDevice.MaxCurrent} to ${maxCurrent}`
            );
            mysaDevice.MaxCurrent = maxCurrent;
          }
        }
      } catch (error) {
        logger.warn(error, 'Failed to refresh MaxCurrent; keeping the last known values');
      }
    })();
  }, MAX_CURRENT_REFRESH_INTERVAL_MS);
}
