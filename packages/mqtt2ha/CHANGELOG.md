# mqtt2ha

## 5.1.5

### Patch Changes

- [#333](https://github.com/bourquep/mysa2mqtt/pull/333) [`423a278`](https://github.com/bourquep/mysa2mqtt/commit/423a2781ac0209c4484529bc1a0331e42e080868) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): Bump mqtt from 5.16.0 to 5.16.1

## 5.1.4

### Patch Changes

- [#291](https://github.com/bourquep/mysa2mqtt/pull/291) [`1c5f22b`](https://github.com/bourquep/mysa2mqtt/commit/1c5f22be893cde339e00ec3bf2d1a9081fe0b7d8) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): Bump mqtt from 5.15.2 to 5.16.0

## 5.1.3

### Patch Changes

- [#258](https://github.com/bourquep/mysa2mqtt/pull/258) [`9a5973c`](https://github.com/bourquep/mysa2mqtt/commit/9a5973cc93a170e70a0a1d9dfd215e0007d73317) Thanks [@bourquep](https://github.com/bourquep)! - security: Update js-yaml to address CVE-2026-59870

- [#250](https://github.com/bourquep/mysa2mqtt/pull/250) [`a5ee5d6`](https://github.com/bourquep/mysa2mqtt/commit/a5ee5d651d28f2e15e280dfa46a3c76876f650c5) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): Bump brace-expansion from 5.0.8 to 5.0.9

## 5.1.2

### Patch Changes

- [#232](https://github.com/bourquep/mysa2mqtt/pull/232) [`ec4842d`](https://github.com/bourquep/mysa2mqtt/commit/ec4842da2d7854f68b32a2cae684e486320577ff) Thanks [@bourquep](https://github.com/bourquep)! - Updates the brace-expansion package to address this security alert: https://github.com/bourquep/mysa2mqtt/security/dependabot/128

## 5.1.1

### Patch Changes

- [#196](https://github.com/bourquep/mysa2mqtt/pull/196) [`169272d`](https://github.com/bourquep/mysa2mqtt/commit/169272d366dc76cb3d07831d752b83a7f9f57733) Thanks [@vavallee](https://github.com/vavallee)! - setState now awaits the state-changed handler, so callers that await setState observe handler completion and failures instead of racing it. setStateSync keeps its synchronous shape but attaches error logging to the handler promise, so a rejection is surfaced through the logger instead of escaping as an unhandled rejection that can terminate the process.

- [#217](https://github.com/bourquep/mysa2mqtt/pull/217) [`0da4a1d`](https://github.com/bourquep/mysa2mqtt/commit/0da4a1d4e95dddf9638ec00747895008a10f7ba8) Thanks [@bourquep](https://github.com/bourquep)! - Updated dependencies to latest versions

- [#197](https://github.com/bourquep/mysa2mqtt/pull/197) [`02ad499`](https://github.com/bourquep/mysa2mqtt/commit/02ad49990fd3f3b79f8c7d302fb461d29b5fb542) Thanks [@vavallee](https://github.com/vavallee)! - Climate and Switch no longer publish the commanded state before the command callback has run. Unless the component is configured as optimistic, the new state is now applied only after the callback succeeds, so a failed device command no longer leaves Home Assistant showing a state the device never reached. Optimistic components keep the previous assume-and-publish behaviour.

  Command handling for Climate and Switch is now serialized per component, so overlapping commands complete in the order they arrived and a slower earlier command can no longer publish a stale confirmed state after a newer one.

- [#194](https://github.com/bourquep/mysa2mqtt/pull/194) [`b89b238`](https://github.com/bourquep/mysa2mqtt/commit/b89b238741f94cd9557c2795929f0a7c7a60d341) Thanks [@vavallee](https://github.com/vavallee)! - Numeric climate command payloads (target temperature, humidity, high/low bounds) are now validated: a payload that does not parse to a finite number is logged and ignored instead of storing NaN in state and republishing it.

## 5.1.0

### Minor Changes

- [#215](https://github.com/bourquep/mysa2mqtt/pull/215) [`d578966`](https://github.com/bourquep/mysa2mqtt/commit/d5789661c7f134e183102291cdce09fc4364d8eb) Thanks [@bourquep](https://github.com/bourquep)! - Implement the remaining Home Assistant MQTT components ([#180](https://github.com/bourquep/mysa2mqtt/issues/180)).

  Adds `alarm_control_panel`, `camera`, `cover`, `event`, `fan`, `humidifier`, `image`, `lawn_mower`, `light`, `lock`, `number`, `scene`, `select`, `siren`, `text`, `update`, `vacuum`, `valve` and `water_heater`, completing the set of discoverable entity types. Each follows the existing component conventions: state-only entities extend `Discoverable`, while entities that accept commands extend `Subscriber`, exposing typed configuration interfaces and convenience accessors that publish state and reflect incoming commands.

  The `number` component is exported as `NumberEntity` to avoid shadowing the built-in `Number` global.

### Patch Changes

- [#213](https://github.com/bourquep/mysa2mqtt/pull/213) [`42b7008`](https://github.com/bourquep/mysa2mqtt/commit/42b7008a4b5f71a27f6b041a9fd0811a7efc0f4a) Thanks [@bourquep](https://github.com/bourquep)! - Stop `JSON.parse`-ing command payloads, which changed their runtime type ([#163](https://github.com/bourquep/mysa2mqtt/issues/163)).

  `Subscriber` used to `JSON.parse` each incoming command payload and fall back to the raw string, then cast the result to the command-map type. Because Home Assistant MQTT command payloads are strings, this meant `'123'` reached handlers as a `number` and `'true'` as a `boolean`, while `'ON'` stayed a `string` — the runtime type depended on the payload's content, contradicting the declared type. The raw string is now passed through unchanged, and `CommandCallback`/`Subscriber` constrain command-map values to `string`. Components that carry a JSON-encoded payload on a command topic are responsible for decoding it in their own handler.

## 5.0.0

### Major Changes

- [#206](https://github.com/bourquep/mysa2mqtt/pull/206) [`49fb518`](https://github.com/bourquep/mysa2mqtt/commit/49fb5186e383fb112240a87c6bdeb0fd23712a63) Thanks [@bourquep](https://github.com/bourquep)! - Fix colliding MQTT discovery topics produced by `cleanString` ([#153](https://github.com/bourquep/mysa2mqtt/issues/153)).

  Previously every unsupported character was replaced with a single hyphen, so distinct inputs collided (`cleanString('a/b') === cleanString('a b')`). Two entities whose names differed only in punctuation received the **same** discovery topic and silently overwrote each other in Home Assistant.

  `cleanString` now uses a reversible, collision-free percent-style encoding: alphanumerics and underscores pass through unchanged, while every other character (including a literal hyphen) is escaped as `-XX`, where `XX` is the uppercase hex value of each UTF-8 byte. A hyphen is used as the escape sigil instead of `%` because Home Assistant only accepts `[A-Za-z0-9_-]` in discovery `node_id`/`object_id` segments.

  **Breaking change / migration:** any topic segment derived from a device or entity name that contained characters outside `[A-Za-z0-9_]` will now have a different name (e.g. `Living-Room` becomes `Living-20Room`). Home Assistant will create new entities under the new topics. After upgrading, delete the now-orphaned MQTT devices/entities from Home Assistant (Settings → Devices & services → MQTT) so the stale duplicates are removed.

### Patch Changes

- [#210](https://github.com/bourquep/mysa2mqtt/pull/210) [`3229264`](https://github.com/bourquep/mysa2mqtt/commit/32292646a27ea8d58a43864bb9255553114df4b7) Thanks [@bourquep](https://github.com/bourquep)! - Stop publishing a meaningless `state_topic` for buttons ([#157](https://github.com/bourquep/mysa2mqtt/issues/157)).

  A button is command-only in the Home Assistant MQTT spec, but `Button` was passing a placeholder `state_topic` to satisfy the `Subscriber`/`Discoverable` base classes, which added a retained topic per button. `Subscriber` now supports command-only entities with no state topics (a subscriber is already interactive through its command topics), and `Button` no longer declares a state topic. Stateful subscribers (`Switch`, `Climate`) are unchanged.

## 4.2.0

### Minor Changes

- [#200](https://github.com/bourquep/mysa2mqtt/pull/200) [`61dc2a2`](https://github.com/bourquep/mysa2mqtt/commit/61dc2a2b395397e9e5245098bfd31b49b501fd7d) Thanks [@bourquep](https://github.com/bourquep)! - V2 thermostats can now report power. These devices have no current sensor and only report the duty cycle of their heating relay, which is why their **Current power** sensor has always been unavailable. Set the new `--heater-watts` option (`M2M_HEATER_WATTS`) to the rated wattage of the heaters each thermostat controls — for example `M2M_HEATER_WATTS="Kitchen=1500,<device-id>=750"`, matching devices by name or id — and power is estimated as `duty cycle × rated wattage`. V1 thermostats measure their own current and continue to work with no configuration.

  The power sensor is now only created for devices that can actually report a value. If you have AC devices, or V2 thermostats for which you have not configured a wattage, their **Current power** entity is removed from Home Assistant on startup; it only ever showed as unavailable.

  `mqtt2ha` gains a `Discoverable.removeConfig()` method, which clears an entity's retained discovery topic so Home Assistant drops the entity. This is what makes the removal above take effect: because `writeConfig()` retains its payload, an entity published by an earlier run persists until its topic is explicitly cleared.

### Patch Changes

- [#195](https://github.com/bourquep/mysa2mqtt/pull/195) [`4911b04`](https://github.com/bourquep/mysa2mqtt/commit/4911b04c15349e6d508717bf0880346fa1ed9b80) Thanks [@vavallee](https://github.com/vavallee)! - The tls_key, tls_certfile and tls_ca_cert settings are now actually forwarded to the MQTT client when use_tls is enabled. They were previously accepted and silently ignored, so mutual TLS setups connected without their configured certificates. The files are read at client creation and an unreadable path now fails loudly instead of degrading silently.

## 4.1.5

### Patch Changes

- [#187](https://github.com/bourquep/mysa2mqtt/pull/187) [`7affd92`](https://github.com/bourquep/mysa2mqtt/commit/7affd92614ee6f8ac160afacae7c7ea1c3a2a9e9) Thanks [@vavallee](https://github.com/vavallee)! - Errors thrown while subscribing to command topics or handling a received command are now caught and logged instead of escaping as unhandled promise rejections, which could terminate the process under Node's default rejection policy.

## 4.1.4

### Patch Changes

- [#149](https://github.com/bourquep/mysa2mqtt/pull/149) [`89e2950`](https://github.com/bourquep/mysa2mqtt/commit/89e2950c4874db14ea9b682380c63984aaf7a9f4) Thanks [@bourquep](https://github.com/bourquep)! - Moved development into the [mysa2mqtt monorepo](https://github.com/bourquep/mysa2mqtt).

  There are no functional changes in this release. The package's repository and homepage links now point at the monorepo, and issues for all three packages are tracked at https://github.com/bourquep/mysa2mqtt/issues.

## Releases prior to 4.1.3

This package previously lived in its own repository and used semantic-release, which published its release notes to GitHub Releases rather than to a changelog file.

See the [release history of the archived repository](https://github.com/bourquep/mqtt2ha/releases) for notes on versions up to and including 4.1.3.
