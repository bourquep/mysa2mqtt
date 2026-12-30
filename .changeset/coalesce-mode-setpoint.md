---
'mysa2mqtt': patch
---

Send a mode change and a temperature change that Home Assistant publishes together (for example `climate.set_temperature` with an `hvac_mode`) as a single command to the thermostat. Sent as two commands a few milliseconds apart, the new setpoint was often lost and a baseboard heater switched to heat stayed idle.
