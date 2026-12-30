# mysa2mqtt

[![NPM Version](https://img.shields.io/npm/v/mysa2mqtt)](https://www.npmjs.com/package/mysa2mqtt)
[![Docker Hub](https://img.shields.io/docker/pulls/bourquep/mysa2mqtt)](https://hub.docker.com/r/bourquep/mysa2mqtt)
[![CodeQL](https://github.com/bourquep/mysa2mqtt/actions/workflows/github-code-scanning/codeql/badge.svg)](https://github.com/bourquep/mysa2mqtt/actions/workflows/github-code-scanning/codeql)
[![CI: lint, build and release](https://github.com/bourquep/mysa2mqtt/actions/workflows/ci.yml/badge.svg)](https://github.com/bourquep/mysa2mqtt/actions/workflows/ci.yml)

A Node.js application that bridges Mysa smart thermostats to MQTT, enabling integration with Home Assistant and other
home automation platforms.

## Features

- **MQTT Integration**: Exposes Mysa thermostats as MQTT devices compatible with Home Assistant's auto-discovery
- **Real-time Updates**: Live temperature, humidity, and power consumption monitoring
- **Full Control**: Set temperature, change modes (heat/off), and monitor thermostat status
- **Self-healing Authentication**: Re-authenticates automatically when the Mysa session expires, with no state to
  persist
- **Configurable Logging**: Support for JSON and pretty-printed log formats with adjustable levels

## Supported hardware

| Model Number | Description                                               | Supported                                                                                                                                                                                                                                                                                                                   |
| ------------ | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BB-V1-X`    | Mysa Smart Thermostat for Electric Baseboard Heaters V1   | ✅ Tested and working                                                                                                                                                                                                                                                                                                       |
| `BB-V2-X`    | Mysa Smart Thermostat for Electric Baseboard Heaters V2   | ✅ Working; does not measure power, but can report an estimate (see [Power reporting](#power-reporting))                                                                                                                                                                                                                    |
| `BB-V2-X-L`  | Mysa Smart Thermostat LITE for Electric Baseboard Heaters | ✅ Working; does not measure power, but can report an estimate (see [Power reporting](#power-reporting))                                                                                                                                                                                                                    |
| `INF-V1-0`   | Mysa Smart Thermostat for Electric In-Floor Heating       | ✅ Working; controls, a floor-temperature sensor and ambient/floor sensor selection are supported; does not measure power, but can report an estimate (see [Power reporting](#power-reporting))                                                                                                                             |
| `AC-V1-X`    | Mysa Smart Thermostat for Mini-Split Heat Pumps & AC      | ✅ Working; fan-speed control is supported, but swing and position functions are not                                                                                                                                                                                                                                        |
| `ST-V1-0`    | Mysa Smart Thermostat for Central HVAC                    | 🚫 Not supported — these units talk to the cloud over AWS IoT Device Shadows instead of the protocol every other model uses ([#111](https://github.com/bourquep/mysa2mqtt/issues/111)). **Help wanted:** if you own one, [capture its traffic](#capturing-data-for-a-new-thermostat-type) and attach the file to the issue. |

## Disclaimer

This tool was developed without the consent of the Mysa Smart Thermostats company, and makes use of undocumented and
unsupported APIs. Use at your own risk, and be aware that Mysa may change the APIs at any time and break this tool
permanently.

## Prerequisites

- Node.js 24+
- A Mysa account with configured thermostats
- An MQTT broker (like Mosquitto)
- Optional: Home Assistant for auto-discovery

## Installation

### Option 1: Global Installation (Recommended)

Install globally via npm to use the `mysa2mqtt` command anywhere:

```bash
npm install -g mysa2mqtt
```

### Option 2: Run with npx (No Installation Required)

Run directly without installing:

```bash
npx mysa2mqtt --help
```

### Option 3: Home Assistant App (Addon)

@itsamenathan made an [app/addon](https://github.com/itsamenathan/mysa2mqtt-hass-addon) for Home Assistant that wraps
this tool.

### Option 4: Development Setup

For development or custom modifications:

1. Clone the repository:

   ```bash
   git clone https://github.com/bourquep/mysa2mqtt.git
   cd mysa2mqtt
   ```

2. Install dependencies:

   ```bash
   npm install
   ```

3. Run the tool:

   ```bash
   npm run dev
   ```

## Quick Start

1. **Install the CLI tool**:

   ```bash
   npm install -g mysa2mqtt
   ```

2. **Run with basic configuration**:

   ```bash
   mysa2mqtt --mqtt-host your-mqtt-broker.local --mysa-username your-email@example.com --mysa-password your-password
   ```

3. **For persistent configuration**, create a `.env` file:

   ```bash
   M2M_MQTT_HOST=your-mqtt-broker.local
   M2M_MYSA_USERNAME=your-mysa-email@example.com
   M2M_MYSA_PASSWORD=your-mysa-password
   ```

   Then simply run:

   ```bash
   mysa2mqtt
   ```

4. **Check Home Assistant** (if using auto-discovery):
   - Go to Settings → Devices & Services
   - Look for automatically discovered Mysa devices
   - Configure and add to your dashboard

## Configuration

The application can be configured using either command-line arguments or environment variables. Environment variables
take precedence over command-line defaults.

> [!IMPORTANT] The `M2M_TEMPERATURE_UNIT` option must match Home Assistant's unit system (Settings → General → Unit
> System) so setpoints and readings are interpreted correctly. If mismatched, climate entities will show incorrect
> values (e.g. 21°C treated as 21°F) and commands may result in unexpected temperatures.

### Required Configuration

| CLI Option            | Environment Variable | Description                      |
| --------------------- | -------------------- | -------------------------------- |
| `-H, --mqtt-host`     | `M2M_MQTT_HOST`      | Hostname of the MQTT broker      |
| `-u, --mysa-username` | `M2M_MYSA_USERNAME`  | Your Mysa account username/email |
| `-p, --mysa-password` | `M2M_MYSA_PASSWORD`  | Your Mysa account password       |

### Optional Configuration

#### MQTT Settings

| CLI Option                | Environment Variable    | Default     | Description                             |
| ------------------------- | ----------------------- | ----------- | --------------------------------------- |
| `-P, --mqtt-port`         | `M2M_MQTT_PORT`         | `1883`      | Port of the MQTT broker                 |
| `-U, --mqtt-username`     | `M2M_MQTT_USERNAME`     | -           | Username for MQTT broker authentication |
| `-B, --mqtt-password`     | `M2M_MQTT_PASSWORD`     | -           | Password for MQTT broker authentication |
| `-N, --mqtt-client-name`  | `M2M_MQTT_CLIENT_NAME`  | `mysa2mqtt` | Name of the MQTT client                 |
| `-T, --mqtt-topic-prefix` | `M2M_MQTT_TOPIC_PREFIX` | `mysa2mqtt` | Prefix for MQTT topics                  |

#### Application Settings

| CLI Option               | Environment Variable   | Default  | Description                                                                                                                                                                                                                     |
| ------------------------ | ---------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-l, --log-level`        | `M2M_LOG_LEVEL`        | `info`   | Log level: `silent`, `fatal`, `error`, `warn`, `info`, `debug`, `trace`                                                                                                                                                         |
| `-f, --log-format`       | `M2M_LOG_FORMAT`       | `pretty` | Log format: `pretty`, `json`                                                                                                                                                                                                    |
| `-t, --temperature-unit` | `M2M_TEMPERATURE_UNIT` | `C`      | Temperature unit (`C` = Celsius, `F` = Fahrenheit)                                                                                                                                                                              |
| `--heater-watts`         | `M2M_HEATER_WATTS`     | -        | Rated wattage of the heaters controlled by each thermostat, as a comma-separated list of `<device>=<watts>` pairs (see [Power reporting](#power-reporting))                                                                     |
| `--heartbeat-file`       | `M2M_HEARTBEAT_FILE`   | -        | File touched whenever the Mysa cloud is reached — on real-time messages and on successful REST state polls, throttled to one write per 10 seconds — for external liveness checks (e.g. a container liveness probe on its mtime) |

| `--mysa-home <home>` | `M2M_MYSA_HOME` | - | Filter devices by the `Home` parameter; only devices whose `Home` value
matches will be started. |

### Power reporting

V1 baseboard thermostats report a current, so their **Current power** sensor works with no extra configuration. That
current can be a percentage of the maximum current stored in your Mysa account rather than a true measurement, and the
stored value can be well off. If the reported power looks wrong, set the rated wattage of the heaters as shown below: it
is then used in place of the stored maximum. The stored value can change over time, so mysa2mqtt refreshes it every
hour.

**V2 thermostats (including V2 Lite) and in-floor thermostats (`INF-V1-0`) have no current sensor.** They only report
the state of their heating relay — V2 as a fractional duty cycle, in-floor as a binary on/off flag — so power can only
be estimated as `relay state × the rated wattage of the attached heaters`. Because that rating is a property of your
heaters and not of the thermostat, you have to supply it:

```bash
M2M_HEATER_WATTS="Kitchen=1500,<device-id>=750"
```

Each entry maps a device — by name or by device id, both case-insensitive — to the total wattage of the heaters that
thermostat controls. You can find both in the logs at startup.

A few things to be aware of:

- The **Current power** sensor is only created for devices that can actually report power. V2 and in-floor thermostats
  you have not configured, and AC devices (which report neither current nor relay state), get no power entity at all.
- The reported value is an estimate. The duty cycle reflects whether the relay is energized right now, so the sensor
  swings between 0 W and the full rated wattage rather than easing between them. Over time it still integrates to a
  reasonable energy total in Home Assistant, but instantaneous readings are coarse.
- Do not use the thermostat's own maximum current rating here. That figure describes what the thermostat is rated to
  switch, which is typically several times more than the heaters connected to it.

### In-floor temperature source

In-floor thermostats (`INF-V1-0`) have two temperature sensors: an ambient air sensor in the wall unit and a probe
embedded in the floor. Which one the thermostat regulates against is a device setting, and mysa2mqtt exposes it as a
**Temperature source** dropdown with two options, `Ambient` and `Floor`.

Changing it in Home Assistant changes it on the thermostat, exactly as the Mysa app does — this is the real setting, not
a display preference, so it also changes what the device heats to. Changing it in the app instead updates the dropdown
within a few seconds. The **Thermostat** entity's current temperature follows the selection either way.

A few things to be aware of:

- Only the **Thermostat** (climate) entity's current temperature changes. The **Current temperature** and **Floor
  temperature** sensors are unaffected: each keeps reporting its own probe, so no history is lost either way.
- The device only reports its selection on real-time status messages. Until the first one arrives after startup, the
  dropdown reads unknown and the ambient reading is used. On accounts where the real-time connection never establishes
  at all — such as all-Lite fleets, kept current by the REST poll alone — the setting cannot be read or changed, since
  the REST API does not carry it.
- The dropdown always converges on what the thermostat reports. If a change does not reach the device, it reverts within
  a few seconds rather than sitting on a value that was never applied.
- Only in-floor thermostats get this entity; every other model has a single sensor and nothing to choose between.

## Usage Examples

### Using Environment Variables (.env file)

Create a `.env` file:

```bash
# Required
M2M_MQTT_HOST=mosquitto.local
M2M_MYSA_USERNAME=user@example.com
M2M_MYSA_PASSWORD=your-password

# Optional
M2M_MQTT_PORT=1883
M2M_MQTT_USERNAME=mqtt-user
M2M_MQTT_PASSWORD=mqtt-password
M2M_LOG_LEVEL=info
M2M_LOG_FORMAT=pretty
M2M_MYSA_HOME=my-home
```

Then run:

```bash
mysa2mqtt
```

### Using Command Line Arguments

```bash
mysa2mqtt \
  --mqtt-host mosquitto.local \
  --mqtt-port 1883 \
  --mqtt-username mqtt-user \
  --mqtt-password mqtt-password \
  --mysa-username user@example.com \
  --mysa-password your-password \
  --log-level debug \
  --log-format json \
  --mysa-home my-home
```

### Mixed Configuration

You can combine both approaches. Environment variables will override command-line defaults:

```bash
# .env file
M2M_MQTT_HOST=mosquitto.local
M2M_MYSA_USERNAME=user@example.com
M2M_MYSA_PASSWORD=your-password

# Command line (will override .env if present)
mysa2mqtt --log-level debug --mqtt-port 8883
```

## Home Assistant Integration

When using Home Assistant, devices will be automatically discovered and appear in:

- **Settings → Devices & Services → MQTT**
- **Climate entities** for temperature control
- **Sensor entities** for power monitoring

## Troubleshooting

### Common Issues

1. **Authentication Failures**
   - Verify your Mysa username and password
   - Confirm the same credentials work in the Mysa mobile app
   - mysa2mqtt re-authenticates on its own when the session expires, so a persistent failure usually means either
     invalid credentials or that it cannot reach Cognito or the Mysa API — check the application logs and your network,
     and confirm the Mysa service itself is available
   - If your password contains special characters, see
     [Passwords with special characters](#passwords-with-special-characters) below

2. **MQTT Connection Issues**
   - Verify MQTT broker hostname and port
   - Check MQTT credentials if authentication is required
   - Ensure the MQTT broker is accessible from your network

3. **No Devices Found**
   - Ensure your Mysa thermostats are properly configured in the Mysa app
   - Check logs for API errors
   - Verify your Mysa account has active devices

### Passwords with special characters

`Incorrect username or password.` when the very same credentials work in the Mysa app almost always means the password
was altered on its way into mysa2mqtt. Every layer that can carry it treats some characters specially, so the value the
process receives is not the value you typed:

Taking `pa$w0rd` and `pa#w0rd` as example passwords:

| Where the password is set                 | Gotcha                                                                     | Write it as                    |
| ----------------------------------------- | -------------------------------------------------------------------------- | ------------------------------ |
| Shell (`export`, `docker run -e`, `-p …`) | `$` and backticks are expanded inside `"…"`                                | `-p 'pa$w0rd'` (single quotes) |
| Docker Compose `environment:`             | `$` starts an interpolation (`$FOO`, `${FOO}`)                             | `M2M_MYSA_PASSWORD=pa$$w0rd`   |
| Docker Compose `env_file:`                | same `$` interpolation as `environment:`                                   | `M2M_MYSA_PASSWORD=pa$$w0rd`   |
| `.env` file (read by mysa2mqtt itself)    | `$` is safe, but a `#` anywhere in an unquoted value comments the rest out | `M2M_MYSA_PASSWORD="pa#w0rd"`  |

Docker Compose is the most common culprit, and note that `env_file:` does **not** avoid it: Compose interpolates `$` in
those files too, so `pa$w0rd` silently becomes `pa` plus whatever `$w0rd` expands to (usually nothing). Doubling it to
`$$` passes a literal `$` through in both places.

The `#` rules differ between the two file formats, so a password that works in one may break in the other. Compose's
`env_file:` only treats `#` as a comment when whitespace precedes it, leaving `pa#w0rd` intact; the `.env` file
mysa2mqtt loads itself is parsed by [dotenv](https://github.com/motdotla/dotenv), which truncates `pa#w0rd` to `pa`.
Quoting the value is safe in both.

On Compose v2.30 and later you can opt an `env_file` out of both rules with `format: raw`, which passes every line
through verbatim — and therefore expects the value **unquoted** and `$` **undoubled**:

```yaml
services:
  mysa2mqtt:
    env_file:
      - path: secrets.env
        format: raw
```

To confirm what actually arrived, run with `--log-level debug`: mysa2mqtt logs the length of the password it received
(never the password itself). If that length does not match your real password, the value is being mangled by one of the
layers above rather than rejected by Mysa.

### Debug Mode

Enable debug logging to get more detailed information:

```bash
mysa2mqtt --log-level debug
```

Or set in environment:

```bash
M2M_LOG_LEVEL=debug
```

### Log Formats

- **Pretty format** (default): Human-readable colored output
- **JSON format**: Structured logging suitable for log aggregation

## Docker Usage

### Option 1: Pre-built Image (Recommended)

Use the official pre-built Docker image:

```bash
docker run -d --name mysa2mqtt \
  -e M2M_MQTT_HOST=your-mqtt-broker \
  -e M2M_MYSA_USERNAME=your-email \
  -e M2M_MYSA_PASSWORD=your-password \
  bourquep/mysa2mqtt:latest
```

With additional configuration:

```bash
docker run -d --name mysa2mqtt \
  -e M2M_MQTT_HOST=your-mqtt-broker \
  -e M2M_MQTT_PORT=1883 \
  -e M2M_MQTT_USERNAME=mqtt-user \
  -e M2M_MQTT_PASSWORD=mqtt-password \
  -e M2M_MYSA_USERNAME=your-email \
  -e M2M_MYSA_PASSWORD=your-password \
  -e M2M_LOG_LEVEL=info \
  bourquep/mysa2mqtt:latest
```

### Option 2: Build Your Own Image

If you prefer to build your own image, create a `Dockerfile`:

```dockerfile
FROM node:24-alpine

WORKDIR /app

# Install mysa2mqtt globally
RUN npm install -g mysa2mqtt

CMD ["mysa2mqtt"]
```

Build and run:

```bash
docker build -t mysa2mqtt .
docker run -d --name mysa2mqtt \
  -e M2M_MQTT_HOST=your-mqtt-broker \
  -e M2M_MYSA_USERNAME=your-email \
  -e M2M_MYSA_PASSWORD=your-password \
  mysa2mqtt
```

### Option 3: Use Official Node.js Image

Run directly with the official Node.js image:

```bash
docker run -d --name mysa2mqtt \
  -e M2M_MQTT_HOST=your-mqtt-broker \
  -e M2M_MYSA_USERNAME=your-email \
  -e M2M_MYSA_PASSWORD=your-password \
  node:24-alpine \
  sh -c "npm install -g mysa2mqtt && mysa2mqtt"
```

### Docker Compose

For easier management, create a `docker-compose.yml` file:

```yaml
services:
  mysa2mqtt:
    image: bourquep/mysa2mqtt:latest
    container_name: mysa2mqtt
    restart: unless-stopped
    environment:
      - M2M_MQTT_HOST=your-mqtt-broker
      - M2M_MYSA_USERNAME=your-email
      - M2M_MYSA_PASSWORD=your-password
      - M2M_LOG_LEVEL=info
```

Then run:

```bash
docker-compose up -d
```

## Capturing data for a new thermostat type

Supporting a new Mysa model means knowing exactly how it talks to the cloud. The baseboard and AC thermostats use a
custom `/v1/dev/{id}/...` MQTT protocol, but the central-HVAC **ST-V1** thermostats use a completely different one — AWS
IoT Device Shadows (`$aws/things/{id}/shadow/...`) — which mysa2mqtt does not model yet. Implementing it requires seeing
the real messages the device reports and the app sends.

The `mysa2mqtt-capture` tool gathers exactly that. It logs in to your Mysa account, dumps the REST metadata for the
target device(s), then **passively records every shadow message** to a file until you stop it. It needs no MQTT broker —
it only reads from Mysa.

> [!NOTE] The capture is passive: a device only publishes to its shadow when something changes it. You must exercise the
> thermostat from the Mysa mobile app while the capture runs, otherwise nothing is recorded.

Run it from a clone of the repository (no build step needed):

```bash
git clone https://github.com/bourquep/mysa2mqtt
cd mysa2mqtt
npm ci
# Pass the password via the environment so it stays out of your shell history and the process list.
export M2M_MYSA_PASSWORD='your-password'
npm run capture -w mysa2mqtt -- \
  --mysa-username you@example.com \
  --output mysa-capture.txt
```

By default it targets every central-HVAC (`ST-*`) device on the account. Use `--device <id-or-name>` to target a
specific one, `--all-devices` to capture from everything, or `--log-level debug` to see the per-topic subscribe results.
Run `npm run capture -w mysa2mqtt -- --help` for the full option list.

While it runs, drive the thermostat from the Mysa app so every interaction is recorded:

1. Turn the system **off**, then back **on**.
2. Switch modes: **Heat**, **Cool**, **Auto**, **Fan-only** (whatever it offers).
3. Change the **heat** setpoint, then the **cool** setpoint.
4. In **Auto**, change both setpoints (and the deadband if shown).
5. Change the **fan** mode (Auto / On / Circulate).
6. Leave it idle a few minutes to catch periodic telemetry.

Pause a few seconds between actions, then press **Ctrl+C**. Attach the resulting file to a
[GitHub issue](https://github.com/bourquep/mysa2mqtt/issues).

> [!IMPORTANT] The metadata dump can contain account identifiers (`Owner`, `Home`, `AllowedUsers`, `Zone`). Review the
> file before sharing it publicly. Authentication tokens and your password are **never** included.

## Contributing

If you want to contribute to this project, please read the [CONTRIBUTING.md](../../CONTRIBUTING.md) file for guidelines.

## License

`mysa2mqtt` is licensed under the MIT License. This is a permissive license that allows you to use, modify, and
redistribute this software in both private and commercial projects. You can change the code and distribute your changes
without being required to release your source code. The MIT License only requires that you include the original
copyright notice and license text in any copy of the software or substantial portion of it.

## Copyright

© 2025-2026 Pascal Bourque

## Support

- **Issues**: Report bugs and feature requests on [GitHub Issues](https://github.com/bourquep/mysa2mqtt/issues)
- **Discussions**: Join the conversation on [GitHub Discussions](https://github.com/bourquep/mysa2mqtt/discussions)

## Acknowledgments

- [mysa-js-sdk](https://github.com/bourquep/mysa2mqtt/tree/main/packages/mysa-js-sdk) - Mysa API client library
  - This library would not be possible without the amazing work by [@dlenski](https://github.com/dlenski) in his
    [mysotherm](https://github.com/dlenski/mysotherm) repository. He's the one who reversed-engineered the Mysa MQTT
    protocol which is being used by this library.
  - The REST fallback used to control thermostats whose MQTT topic rejects commands is based on the Mysa cloud API
    reverse-engineered by [@SokolskyNikita](https://github.com/SokolskyNikita) and documented in their
    [mysa-homeassistant](https://github.com/SokolskyNikita/mysa-homeassistant/tree/main/custom_components/mysa_local/protocols)
    repository. Thanks also to [@laurentlgm](https://github.com/laurentlgm) for diagnosing the rejected MQTT commands
    and validating the REST state endpoints on a `BB-V1` thermostat.

- [mqtt2ha](https://github.com/bourquep/mysa2mqtt/tree/main/packages/mqtt2ha) - MQTT to Home Assistant bridge library
- [Commander.js](https://github.com/tj/commander.js) - Command-line argument parsing
- [Pino](https://github.com/pinojs/pino) - Fast JSON logger

## Contributors ✨

This project follows the [all-contributors](https://github.com/all-contributors/all-contributors) specification. See the
[contributor list](https://github.com/bourquep/mysa2mqtt#contributors-) in the repository README. Contributions of any
kind welcome!
