# North America

North America is its own page, `/na` (`na.html`, built by `scripts/assemble_na.py` from `src/na.html`), with its own map
frame. It reuses Europe's contract (`docs/COUNTRY.md`) wherever it can: read that first. This file says only what differs.

## Run and verify

Start `node server.mjs` and open `/na` for electricity or `/na#gas` for gas. No keys required.
Build the two pages independently with `python scripts/assemble.py` and `python scripts/assemble_na.py`.
Restart the server after rebuilding. Only the matching assembler owns the hashed files for its region.

- `node test/na/check.mjs --geo-only` validates the three country maps offline.
- `node test/na/check.mjs` asks the publishers for current electricity readings.
- `node test/na/check.mjs us --t=<epoch-ms>` checks historical values.
- `node test/na/us_prices.check.mjs` checks price feeds and clock changes.
- `node test/na/mx.check.mjs` checks, offline, what is shown when CENACE gives old figures, or none, for a region.
- `node test/na/gas.check.mjs` checks geography and conversion. Add `--live` for the published reports.

## Coverage

The power map covers the contiguous US, ten Canadian provinces and nine Mexican control regions.
Provinces with no timely reading are grey. Canadian and continental demand are subtotals of reporting zones,
with separate publication times. Prices have their own time axis. See [US](na/us.md), [price coverage](na/prices.md),
[Canada](na/ca.md), [Mexico](na/mx.md) and [gas](na/gas.md).

## Layout

| What | Where |
|---|---|
| Frame | `scripts/na_proj.mjs`: `ll(lat, lon)` -> `[x, y]` km, LAEA centred 45°N 98°W; `geoRings`, `geoLines`, `linePath`, plus Europe's path helpers |
| Build scripts | `scripts/na/build_<name>.mjs` |
| Built data | `data/na/geo-<cc>.json` (`us`, `ca`, `mx`), `data/na/gas.json`, `data/na/land.json` |
| Server modules | `server/na/<cc>.mjs` and `server/na/gas.mjs`, each exporting `respond(t, params)`; served at `/api/na/<name>` |
| Helpers | `server/na/eia.mjs` (every EIA call), `server/na/<longer-name>.mjs` (not served) |
| Downloads | `inputs/na/<name>/` (git-ignored) |
| Checks | `node test/na/check.mjs [cc]`, limits in `test/na/<cc>.cfg.mjs` |
| Notes per work package | `docs/na/<package>.md`: sources, licences, what is estimated, open issues |

`server.mjs` keeps each module's live reply warm (`respond(null, {})` every 4.5 minutes). A module must therefore cache its
upstream calls for as long as the data stays the same: EIA's hourly data at least 10 minutes.

## Rules (as Europe, plus)

- **Original publishers only**: the balancing authority or ISO, the provincial operator or utility, the regulator (FERC,
  CER, provincial boards, CRE), the market operator, the national agency (EIA, Statistics Canada, NRCan, SENER, CENACE,
  CENAGAS), or NACEI (the three governments' joint North American energy maps). No aggregators: no Electricity Maps,
  GridStatus, Grid Status API, EIA data re-served by third parties, Esri "policy maps" layers, Wikipedia, or the like.
- **Geometry**: government sources (U.S. Census, HIFLD/ORNL, EIA Atlas, Statistics Canada, NRCan, INEGI) or Natural
  Earth (public domain) for background land only. A faithful copy of a federal public-domain layer (for example HIFLD
  Control Areas re-hosted on ArcGIS Online with its attributes intact) is acceptable; credit the original.
- **No packages.** Node 18+ built-ins (Node 24 here). Python 3 standard library is fine for one-off build steps.
- All EIA calls use `server/na/eia.mjs`. Without a key the server reads EIA's public Hourly Electric Grid Monitor and
  gas bulk archive. Development only, `EIA_CACHE=1` saves monitor and v2 responses under the ignored inputs folder.
- Skip sources that refuse automated access.

## Zones

- **United States**: one zone per EIA-930 balancing authority that has a territory, key `_` + EIA respondent code:
  `_CISO`, `_ERCO`, `_PJM`, `_MISO`, `_SWPP`, `_NYIS`, `_ISNE`, `_BPAT`, `_TVA`, `_SOCO`, `_DUK`, `_FPL` ... Generation-only
  BAs (no load of their own) fold into the BA they sit in, with a note.
- **Canada**: one zone per province that has its own figures: `_BC`, `_AB`, `_SK`, `_MB`, `_ON`, `_QC`, `_NB`, `_NS`,
  `_PE`, `_NL`. Territories (`_YT`, `_NT`, `_NU`) are drawn as `island: true` (no data).
- **Mexico**: `_MX` + CENACE's region code (for example `_MXBCA` for Baja California), or one `_MX` zone.
- Neighbours are named by zone key when the data names the zone (`to: '_BC'`, `to: '_BPAT'`), else by country code
  (`'CA'`, `'US'`, `'MX'`). As in Europe, where both sides publish a border, the page keeps one figure (metered over
  scheduled, then the alphabetically first country: `ca`, then `mx`, then `us`).

## Reply (`respond(t, params)`)

As `docs/COUNTRY.md`'s `respond(t)`, with these differences:

- `t` is the start of the hour (US, EIA-930) or of the 5-minute interval (Canadian operators). The figures are for the
  latest moment at or before `t` with data, up to six hours earlier for Canada and Mexico or 32 hours for US generation. A zone whose figures are older carries its own
  `t` (up to 48 h old, for BAs that report late).
- `prices` are in the zone's own currency per MWh, with `currency: { "_CISO": "USD", "_ON": "CAD", "_MXBCA": "MXN" }`.
  Rows may be hourly or 5-minute, 50 h before `t` to 26 h after. Name the price in `priceKind`: `{ "_CISO": "day-ahead,
  hub TH_SP15" }`.
- `imbalances` may be omitted.
- `internal` carries measured flows between the country's own zones (EIA-930 interchange between US BAs; inter-provincial
  flows). It is the main flow layer for the US.

## Gas (`server/na/gas.mjs`, `data/na/gas.json`)

Shape defined by the gas package in `docs/na/gas.md`. Units: million cubic feet per day (MMcf/d) as published by EIA,
with the page converting for display; Canadian figures in their published units converted with the factor named.
