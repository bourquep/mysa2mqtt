---
'mysa2mqtt': minor
---

`--heater-watts` (`M2M_HEATER_WATTS`) now also applies to V1 baseboard thermostats. Some report a current based on a wrong maximum stored in the Mysa account, which made their **Current power** sensor read too high or too low. Set the rated wattage of the attached heaters to correct it. V1 thermostats with no configured wattage are unchanged.
