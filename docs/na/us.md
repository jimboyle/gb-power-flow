# United States power (`us`)

## Files

- `scripts/na/build_us.mjs` writes `data/na/geo-us.json`. Run: `node scripts/na/build_us.mjs`.
- `server/na/us.mjs` serves `/api/na/us`.
- `test/na/us.cfg.mjs`. Run: `EIA_CACHE=1 node test/na/check.mjs us`.

## Sources (all U.S. federal, public domain)

- **Figures**: EIA-930 through the [Hourly Electric Grid Monitor](https://www.eia.gov/electricity/gridmonitor/). With an optional EIA key, API v2 uses `electricity/rto/region-data`, `fuel-type-data`, `interchange-data`.
  Credit: U.S. Energy Information Administration.
- **Outlines**: HIFLD "Control Areas", 2021 edition (71 areas, from FERC 714 and EIA-861). Read from a public copy:
  `https://services.arcgis.com/jDGuO8tYggdCCnUJ/arcgis/rest/services/HIFLD_control_areas_geojson/FeatureServer/0`.
- **Power plants**: EIA "Power Plants in the U.S." (EIA-860/860M/923, February 2025, 13,446 plants), Energy Atlas layer as
  re-hosted by Esri's Federal User Community:
  `https://services2.arcgis.com/FiaPA4ga0iQKduv3/arcgis/rest/services/Power_Plants_in_the_US/FeatureServer/0`.
- **Border crossings**: EIA "Border Crossings - Electricity" (DOE, 2017, 41 crossings), public copy:
  `https://services1.arcgis.com/ajkPMiuiqxF9xEgP/arcgis/rest/services/BorderCrossing_Electric_EIA/FeatureServer/0`.
- Prices: `server/na/us_prices.mjs` (see `docs/na/prices.md`).

NACEI (the brief's first choice for stations and crossings) was not used: `geoappext.nrcan.gc.ca` timed out after the
first request. The EIA layers are newer and include batteries. EIA's own ArcGIS org asks for a token for the crossings
layer, so the public copy above is used.

## Changes made to the source data

- **El Paso Electric**: HIFLD's outline runs down the Rio Grande over West Texas. Everything east of 104.8° W (Van Horn,
  the eastern end of the company's territory) is moved to ERCOT.
- **Folded** (no load of their own, or retired): AVRN, GRID into BPAT; GWA, WWA into NWMT; DEAA, HGMA into SRP; GRMA into
  AZPS; GRIF into WALC; GRIS into SWPP; SEPA into SOCO; YAD into DUK; EEI into MISO; NSB into FPL; AEC into SOCO. The
  list is `fold` in the geo file. The server adds their output and flows to the host.
- **Overlaps**: many territories overlap. Zones are ordered largest first, so the smaller one is drawn on top. Label
  points sit in the visible part.

## Estimated

- The October 2026 EIA generator inventory supplied balancing authority codes for 12,867 of 13,158 plants.
  The build assigned 5 others by owner and 286 by location. These assignments affect capacity and station
  estimates. The hourly totals come directly from EIA-930.
- Capacity is net summer capacity. 3,000 station rows are drawn (74.5 MW and up); the rest are only in `cap`.
- Border line `share` is by circuits × voltage. Lines are drawn as short north-south strokes at the crossing point.
- No output per station: `units` is `{}`.

## Server behaviour

- Use the latest hour with both generation by fuel and demand for at least 80% of the reporting load,
  looking back up to 32 hours. If necessary use the best available coverage. Older readings carry their own timestamp.
- The EIA's Grid Monitor includes imputed data. Net generation can be revised independently of the mix.
  Material shortfalls appear as Other. An excess mix is scaled to net generation plus charging. Both are marked estimated.
- SPP West and Black Hills share an approximate territory from legacy WAPA outlines. Sikeston is included with MISO.
  The historical OVEC outline stays grey without current readings.
- `recentDemand` reports a newer load when available. `flowsAt` is the latest hour with at least 97% of the peak
  pair count within the last 47 hours. Use the smaller operator's report when neighbours disagree.
  The balance check uses a zone's published total interchange for the generation hour. A missing total can only
  be checked against pairwise flows for that same hour.
- With no key, three shared requests cover demand, fuel and interchange. Each is cached for ten minutes.
  To use API v2, point `EIA_KEY_FILE` at a plain text key file, set `EIA_KEY`, use the systemd credential
  `eia` or supply an ignored `eia.key` at the project root. Both the server and the US build use this setting.
  The generator inventory is cached in `inputs/na/us/eia_plant_ba.json`. Remove that cache before refreshing
  the assignments with `node scripts/na/build_us.mjs`, then rebuild the page with `python scripts/assemble_na.py`.
