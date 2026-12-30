#!/usr/bin/env node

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

import { MqttSettings } from 'mqtt2ha';
import { DeviceBase, MysaApiClient, UnauthenticatedError } from 'mysa-js-sdk';
import { pino } from 'pino';
import { createHeartbeatRecorder, HeartbeatRecorder } from './heartbeat';
import { PinoLogger } from './logger';
import { startMaxCurrentRefresh } from './maxCurrent';
import { options } from './options';
import { Thermostat } from './thermostat';

const START_RETRY_INITIAL_DELAY_MS = 30_000;
const START_RETRY_MAX_DELAY_MS = 300_000;
const START_RETRY_MAX_EXPONENT = Math.ceil(Math.log2(START_RETRY_MAX_DELAY_MS / START_RETRY_INITIAL_DELAY_MS));

const rootLogger = pino({
  name: 'mysa2mqtt',
  level: options.logLevel,
  transport:
    options.logFormat === 'pretty'
      ? {
          target: 'pino-pretty',
          options: {
            colorize: true,
            singleLine: true,
            ignore: 'hostname,module',
            messageFormat: '\x1b[33m[{module}]\x1b[39m {msg}'
          }
        }
      : undefined
});

/** Mysa2mqtt entry-point. */
async function main() {
  rootLogger.info('Starting mysa2mqtt...');

  const client = new MysaApiClient(
    { username: options.mysaUsername, password: options.mysaPassword },
    { logger: new PinoLogger(rootLogger.child({ module: 'mysa-js-sdk' })) }
  );

  // Liveness heartbeat: an orchestrator probe can compare this file's mtime
  // against the expected cadence and restart the process when it can no longer
  // reach the Mysa cloud. Both paths to the cloud record a beat — real-time
  // messages and successful REST state polls.
  const recordHeartbeat = createHeartbeatRecorder(options.heartbeatFile, rootLogger);
  if (recordHeartbeat) {
    client.emitter.on('rawRealtimeMessageReceived', recordHeartbeat);
  }

  rootLogger.info('Logging in...');
  await login(client);

  rootLogger.debug('Fetching devices and firmwares...');
  const [devices, firmwares] = await Promise.all([client.getDevices(), client.getDeviceFirmwares()]);

  // Optionally filter devices by Home name early to avoid processing all devices
  let filteredDevices = devices;
  if (options.mysaHome) {
    rootLogger.debug('Fetching homes...');
    const homes = await client.getHomes();

    // Find the home ID by name
    let homeId: string | undefined;
    for (const home of homes.Homes) {
      if (home.Name === options.mysaHome) {
        homeId = home.Id;
        break;
      }
    }

    if (!homeId) {
      rootLogger.warn(
        `Home name "${options.mysaHome}" not found. Available homes: ${homes.Homes.map((h) => h.Name).join(', ')}`
      );
    } else {
      const filtered: Record<string, DeviceBase> = {};
      for (const [id, device] of Object.entries(devices.DevicesObj)) {
        if (device.Home === homeId) {
          filtered[id] = device;
        }
      }
      filteredDevices = { ...devices, DevicesObj: filtered };
      rootLogger.debug(
        `Filtered devices to Home="${options.mysaHome}"; ${Object.keys(filtered).length} device(s) remain.`
      );
    }
  }

  rootLogger.debug('Fetching serial numbers...');
  const serialNumbers = new Map<string, string>();
  for (const [deviceId] of Object.entries(filteredDevices.DevicesObj)) {
    try {
      const serial = await client.getDeviceSerialNumber(deviceId);
      if (serial) {
        serialNumbers.set(deviceId, serial);
      }
    } catch (error) {
      rootLogger.error(error, `Failed to retrieve serial number for device ${deviceId}`);
    }
  }

  rootLogger.debug('Initializing MQTT entities...');

  const mqttSettings: MqttSettings = {
    host: options.mqttHost,
    port: options.mqttPort,
    username: options.mqttUsername,
    password: options.mqttPassword,
    client_name: options.mqttClientName,
    state_prefix: options.mqttTopicPrefix
  };

  const heaterWatts: Map<string, number> = options.heaterWatts ?? new Map();
  const matchedHeaterWattsKeys = new Set<string>();

  /**
   * Resolves the configured heater wattage for a device, by id or by name.
   *
   * @param device - The Mysa device to resolve the wattage for.
   * @returns The configured wattage, or undefined when the device was not configured.
   */
  function resolveHeaterWatts(device: DeviceBase): number | undefined {
    for (const key of [device.Id, device.Name]) {
      const normalizedKey = key?.toLowerCase();
      if (normalizedKey == null) {
        continue;
      }

      const watts = heaterWatts.get(normalizedKey);
      if (watts != null) {
        matchedHeaterWattsKeys.add(normalizedKey);
        return watts;
      }
    }

    return undefined;
  }

  const thermostats = Object.entries(filteredDevices.DevicesObj).map(
    ([, device]) =>
      new Thermostat(
        client,
        device,
        mqttSettings,
        new PinoLogger(rootLogger.child({ module: 'thermostat', deviceId: device.Id })),
        firmwares.Firmware[device.Id],
        serialNumbers.get(device.Id),
        options.temperatureUnit,
        resolveHeaterWatts(device)
      )
  );

  // Each thermostat subscribes its own handler to the client's shared emitter, so the listener count grows with the
  // number of devices. Node warns about a possible leak past 10 listeners, which is a false alarm for 11 or more devices.
  const maxListeners = client.emitter.getMaxListeners();
  if (thermostats.length >= maxListeners) {
    client.emitter.setMaxListeners(thermostats.length + 1);
  }

  // The unmatched keys are device ids or names, so they are not logged: this output is routinely
  // pasted into public issues. The count is enough to prompt a re-read of the configuration.
  const unmatchedHeaterWattsCount = heaterWatts.size - matchedHeaterWattsKeys.size;
  if (unmatchedHeaterWattsCount > 0) {
    rootLogger.warn(
      `${unmatchedHeaterWattsCount} of the ${heaterWatts.size} heater wattage entries match no device id or name. Check the configured names and ids against your devices.`
    );
  }

  let startedThermostatCount = 0;
  const failedThermostats: Thermostat[] = [];
  for (const thermostat of thermostats) {
    if (await tryStartThermostat(thermostat)) {
      startedThermostatCount += 1;
    } else {
      failedThermostats.push(thermostat);
    }
  }

  if (thermostats.length > 0 && startedThermostatCount === 0) {
    throw new Error('Failed to start any thermostats');
  }

  for (const thermostat of failedThermostats) {
    scheduleThermostatStartRetry(thermostat);
  }

  startStatePolling(client, thermostats, recordHeartbeat);
  startMaxCurrentRefresh(client, thermostats, rootLogger);
}

/**
 * Starts the periodic REST state poll that keeps Home Assistant current independently of the real-time MQTT path.
 *
 * The real-time AWS IoT connection never establishes for some fleets (e.g. all-Lite accounts) and is chronically
 * unstable for others; without this, their entities would freeze on the single snapshot taken at startup. One poll
 * fetches the whole account's state and fans it out to every thermostat, so the request cost is independent of fleet
 * size. Disabled when the interval is 0.
 *
 * A successful poll also records a heartbeat, so the liveness signal tracks whether the process can still reach the
 * Mysa cloud rather than whether a thermostat happens to be transmitting.
 *
 * @param client - Authenticated Mysa API client.
 * @param thermostats - The thermostats to refresh.
 * @param recordHeartbeat - Heartbeat recorder to call after each successful poll, when configured.
 */
function startStatePolling(
  client: MysaApiClient,
  thermostats: Thermostat[],
  recordHeartbeat: HeartbeatRecorder | undefined
): void {
  const intervalSeconds = options.pollIntervalSeconds;
  if (intervalSeconds <= 0 || thermostats.length === 0) {
    return;
  }

  const thermostatsById = new Map(thermostats.map((thermostat) => [thermostat.mysaDevice.Id, thermostat]));

  rootLogger.info(`Polling device state over REST every ${intervalSeconds}s`);

  // Guard against overlapping polls: a slow getDeviceStates() must not let successive ticks stack up
  // concurrent account-wide requests. Skip a tick while the previous poll is still pending.
  let pollInFlight = false;

  setInterval(() => {
    if (pollInFlight) {
      rootLogger.debug('Skipping REST state poll; previous poll still in flight');
      return;
    }

    pollInFlight = true;
    void (async () => {
      try {
        const deviceStates = await client.getDeviceStates();
        recordHeartbeat?.();
        await Promise.all(
          Array.from(thermostatsById, ([deviceId, thermostat]) =>
            thermostat.refreshFromRest(deviceStates.DeviceStatesObj[deviceId])
          )
        );
      } catch (error) {
        rootLogger.warn(error, 'Periodic REST state poll failed');
      } finally {
        pollInFlight = false;
      }
    })();
  }, intervalSeconds * 1000);
}

/** Cognito error code returned when the user pool rejects the supplied password. */
const INVALID_CREDENTIALS_CODE = 'NotAuthorizedException';

/**
 * Cognito error code returned when the username itself is unknown to the user pool.
 *
 * Mysa's app client does not mask user existence: an unknown address fails with this code rather than with
 * {@link INVALID_CREDENTIALS_CODE}. The two therefore point at different settings, and only the latter says anything
 * about how the password was carried.
 */
const UNKNOWN_USER_CODE = 'UserNotFoundException';

/**
 * Extracts the Cognito error code from the failure underlying a login error.
 *
 * The SDK surfaces every login failure as an `UnauthenticatedError`, so an unreachable network and a wrong password
 * look identical until the underlying cause is inspected. Guidance keys off this code; without it, a DNS or Cognito
 * outage would send users hunting a quoting bug that is not there.
 *
 * @param error - The error to inspect.
 * @returns The Cognito error code, or undefined when the cause does not carry one.
 */
function causeCode(error: UnauthenticatedError): string | undefined {
  const cause: unknown = error.cause;
  if (typeof cause !== 'object' || cause === null) {
    return undefined;
  }

  const code = ('code' in cause ? cause.code : undefined) ?? ('name' in cause ? cause.name : undefined);
  return typeof code === 'string' ? code : undefined;
}

/**
 * Logs in to the Mysa cloud, turning a credential rejection into an actionable message.
 *
 * A rejection is often not a typo but a mangled value: the configured password reaches the process already altered
 * because the layer that carries it -- a shell, a Docker Compose `environment:` entry or `env_file:`, a `.env` file --
 * treats some of its characters specially. The debug line reports the length of what actually arrived so a truncated or
 * expanded password is visible without ever logging the secret, or the account it belongs to.
 *
 * @param client - Client to log in.
 * @throws {@link Error} With escaping guidance when Mysa rejects the password, or with username guidance when it does
 *   not recognize the account.
 */
async function login(client: MysaApiClient): Promise<void> {
  rootLogger.debug(`Authenticating with a password of ${options.mysaPassword.length} character(s).`);

  try {
    await client.login();
  } catch (error) {
    const code = error instanceof UnauthenticatedError ? causeCode(error) : undefined;

    if (code === INVALID_CREDENTIALS_CODE) {
      throw new Error(
        'Mysa rejected the credentials. Verify that they let you sign in to the Mysa mobile app, then check that the ' +
          'password reaches mysa2mqtt intact: a shell expands $ and ` inside double quotes, and Docker Compose ' +
          'expands $ in `environment:` entries and in `env_file:` files, where a $ must be written as $$. An ' +
          '`env_file:` entry declared with `format: raw` is the exception -- it takes the password verbatim, so a $ ' +
          'stays a single $ there. Re-run with --log-level debug to log the length of the password that was received ' +
          'and compare it against your actual password.',
        { cause: error }
      );
    }

    if (code === UNKNOWN_USER_CODE) {
      throw new Error(
        'Mysa does not recognize that username. Check --mysa-username (M2M_MYSA_USERNAME): it must be the email ' +
          'address you sign in to the Mysa mobile app with.',
        { cause: error }
      );
    }

    throw error;
  }
}

/**
 * Starts a thermostat and captures failures for startup summary logic.
 *
 * @param thermostat - Thermostat to start.
 * @returns True when the thermostat started successfully.
 */
async function tryStartThermostat(thermostat: Thermostat): Promise<boolean> {
  try {
    await thermostat.start();
    return true;
  } catch (error) {
    rootLogger.error(error, `Failed to start thermostat ${thermostat.mysaDevice.Id}`);
    return false;
  }
}

/**
 * Schedules a retry for a thermostat that failed during startup.
 *
 * @param thermostat - Thermostat to retry.
 * @param retryAttempt - Current retry attempt.
 */
function scheduleThermostatStartRetry(thermostat: Thermostat, retryAttempt = 0): void {
  const retryExponent = Math.min(retryAttempt, START_RETRY_MAX_EXPONENT);
  const delayMs = Math.min(START_RETRY_MAX_DELAY_MS, START_RETRY_INITIAL_DELAY_MS * 2 ** retryExponent);

  rootLogger.info(`Retrying thermostat ${thermostat.mysaDevice.Id} startup in ${delayMs}ms`);

  setTimeout(() => {
    void retryThermostatStart(thermostat, retryAttempt + 1);
  }, delayMs);
}

/**
 * Retries a failed thermostat startup until it succeeds.
 *
 * @param thermostat - Thermostat to retry.
 * @param retryAttempt - Current retry attempt.
 */
async function retryThermostatStart(thermostat: Thermostat, retryAttempt: number): Promise<void> {
  try {
    await thermostat.start();
    rootLogger.info(`Started thermostat ${thermostat.mysaDevice.Id} after retry`);
  } catch (error) {
    rootLogger.error(error, `Failed to start thermostat ${thermostat.mysaDevice.Id}`);
    scheduleThermostatStartRetry(thermostat, retryAttempt);
  }
}

/**
 * Determine whether an error thrown during bootstrap is a transient network/DNS issue worth retrying, vs. a
 * configuration or programming error that should surface immediately.
 *
 * Mysa's auth path goes through AWS Cognito, which occasionally returns generic "Network error" failures from
 * amazon-cognito-identity-js when DNS resolution, TCP connect, or TLS handshake hiccups. Without retry, the process
 * fatally exits and the container/orchestrator restarts the whole thing — noisy and easily mistaken for a real outage.
 *
 * @param error - The thrown value caught from `main()`
 * @returns `true` if the error is one of the network/DNS error shapes we should retry
 */
function isTransientNetworkError(error: unknown): boolean {
  const code = (error as { code?: string })?.code;
  const message = String((error as { message?: string })?.message ?? error ?? '');

  const transientCodes = new Set(['NetworkError', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN']);
  if (code && transientCodes.has(code)) return true;

  // Network-specific message shapes always retry.
  if (/Network error|getaddrinfo|socket hang up/i.test(message)) return true;

  // A "timeout" is only transient when it names a network operation. A bare "timeout" can come from
  // configuration or programming errors (e.g. a promise/test timeout), which must surface immediately.
  const networkContext = /connect|connection|socket|network|request|handshake|tls|dns|host/i;
  return /time(?:d\s*)?out|ETIMEDOUT/i.test(message) && networkContext.test(message);
}

/** Bootstrap wrapper that retries `main()` on transient network errors with exponential backoff. */
async function mainWithRetry(): Promise<void> {
  const MAX_RETRIES = 10;
  const MAX_DELAY_MS = 60_000;
  let delayMs = 5_000;

  // One initial attempt plus up to MAX_RETRIES retries on transient network errors.
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      await main();
      return;
    } catch (error) {
      const transient = isTransientNetworkError(error);
      if (!transient || attempt === MAX_RETRIES) {
        rootLogger.fatal(error, 'Unexpected error');
        process.exit(1);
      }
      const retry = attempt + 1;
      rootLogger.warn(
        { err: error, retry, maxRetries: MAX_RETRIES, retryInMs: delayMs },
        `Transient error during startup (retry ${retry}/${MAX_RETRIES}); retrying in ${delayMs}ms`
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, MAX_DELAY_MS);
    }
  }
}

mainWithRetry();
