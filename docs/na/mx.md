# Mexico

Build with `node scripts/na/build_mx.mjs`. CENACE's node catalogue assigns INEGI municipalities to nine control regions.
Stations come from the 2017 NACEI inventory. Capacity weights use CENACE's August 2022 planning report.

[CENACE demand charts](https://www.cenace.gob.mx/GraficaDemanda.aspx) report demand and total generation.
The current day is available on startup. The server keeps up to 72 hours of observed reports in memory.
Prices are the mean day-ahead SWPEND price across each region's reporting load zones, in MXN/MWh.

Regional generation by fuel is an estimate fitted to measured total generation, regional capacity and
the latest available CENACE monthly national profile by hour. A copy of the profile is stored in the built data.
No measured inter-regional flow series is used. Baja California's demand less its generation is an indicative
California exchange when EIA metered reports are absent.
