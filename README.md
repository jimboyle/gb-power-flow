# European and North American energy maps

Open `/` for Europe or `/na` for the United States, Canada and Mexico. Both maps offer Power and Gas.
North American readings have separate publication times. Demand, generation, interchange, prices and gas trade can refer to different periods.
See [North America](docs/NA.md) for coverage, data sources and tests.

This is a copy of [timdaw37/gb-power-flow](https://github.com/timdaw37/gb-power-flow) (live page: https://trath.io/) with Ireland, north and south, added.

## Run it

```
node server.mjs
```

then open http://localhost:5190. Needs Node 18 or later; no packages and no API keys.

The page (`index.html`) fetches Elexon and NESO data directly in the browser, and a few files of its own when it needs them: station tables, sea depth and country explainers from `static/`, town populations from `data/pop.json`. The small server relays the feeds a browser cannot use well: EirGrid's dashboard figures send no CORS headers, SEMO and SEMOpx send large files uncompressed, and the European countries need their modules in `server/`. Hosted statically instead (serve `index.html`, `static/` and `data/pop.json`), the page still shows Britain, and Ireland straight from SEMO's schedule topped up to SEMO's load forecast, and says so.

The server compresses its files once at start, so restart it after a rebuild. It keeps the last good live reply for each country in `cache/` (or systemd's state directory), serves it at once and renews it every few minutes; a reply that has not changed for 3 hours is dropped.

## Put it on a server

`deploy/setup.sh` installs the map on a Debian or Ubuntu server with systemd and Caddy (HTTPS). From this folder on your computer, with the domain already pointing at the server:

```
tar -czf power-flow.tgz index.html na.html static server.mjs server src/ireland.js LICENSE preview.png data/pop.json data/geo-*.json data/na/geo-*.json deploy
scp power-flow.tgz root@SERVER:/tmp/
ssh root@SERVER "rm -rf /tmp/pf && mkdir /tmp/pf && tar -xzf /tmp/power-flow.tgz -C /tmp/pf && bash /tmp/pf/deploy/setup.sh example.com"
```

It stops if something else already serves the web ports. Run the same commands again to publish a new version.

Several countries need an ENTSO-E Transparency Platform token. On the server, put it in `/etc/power-flow/entsoe.key`
(owned by root, mode 600) before running `setup.sh`, which hands it to the service as a systemd credential. Locally, put
it in `entsoe.key` at the repository root (git-ignored) or set `ENTSOE_TOKEN`. It is never in the bundle.

Gas storage and LNG terminals need a free GIE API key (register at https://agsi.gie.eu/account). On the server put it in
`/etc/power-flow/gie.key` (root only) and re-run `deploy/setup.sh`; locally use `gie.key` (git-ignored) or `GIE_KEY`.

US electricity uses the public EIA Grid Monitor by default. To use EIA API v2, set `EIA_KEY_FILE` to the path
of a plain text key file before starting Node. On the server, use `/etc/power-flow/eia.key` (root only) and
rerun `deploy/setup.sh`. Keep the key outside the deployment archive.

## Europe (branch `europe`)

29 countries (78 zones) are on the same map, each from its grid operator, market operator or ENTSO-E only (no
aggregators). Italy, Bulgaria, Cyprus and Malta run wholly on ENTSO-E; most others use their TSO for live figures and
ENTSO-E for prices, per-station output and history where the TSO has none. Every ENTSO-E call goes through
`server/entsoe.mjs`, which keeps the whole process under ENTSO-E's rate limit.
The map is drawn on a Lambert azimuthal equal-area projection centred on 52°N 2°E (`scripts/eu_proj.mjs`), so Britain
leans about 3°. Adding a country is two files, a test recording and one test table row: see `docs/COUNTRY.md`. Borders between countries are
resolved once per pair in `src/countries.js` (metered beats scheduled); Britain's links stay with Elexon.

Rebuild order: `build_geo.py`, `build_ie.py`, `node scripts/reproject_eu.mjs`, `node scripts/build_sea.mjs`,
`node scripts/build_fr.mjs`, `node scripts/build_<cc>.mjs` for each country, `node scripts/build_pop.mjs`, `node scripts/build_regions.mjs`, then
`python3 scripts/assemble.py`. `node test/run.mjs` replays recorded
source replies against every country module, offline (`--live` asks the real sources). The deploy commands above ship every country module and its data.

Known limits: ENTSO-E answers in 10–20 s a request, so on a first start (nothing in `cache/` yet) the slowest countries
(Italy, Austria) take a minute or two to warm up, and a past time not yet cached can outlast the page's 30 s timeout (a retry gets it). Per-station output
from ENTSO-E is 13 h to 5 days late, so it shows only for past times, except in France, Poland, Hungary and Estonia.
Belgium's published figures do not balance (the gap is shown as Other). Energinet allows about one call a minute
(Denmark's module also fetches Norway's NO2 prices). Malta publishes only its cable flow.

## Ireland

- Nine zones: Northern Ireland, and the Republic's eight NUTS 3 regions (Border, West, Mid-West, South-West, South-East, Dublin, Mid-East, Midlands).
- Moyle, East–West and Greenlink now run between the two maps, and supply is traced through them in both directions.
- Every registered SEM generating unit; 305 of 354 are placed on the map. The rest are counted but not drawn.
- Dot speed on flows between regions has its own scale in Ireland, so it compares flows within one island only. Line widths use one scale for both.
- An Ireland panel: demand, exchange with Britain, north–south flow, carbon intensity, day-ahead and imbalance prices, supply by fuel.
- Region panels, the carbon, supply-origin and money views, the relief and 3D views, and the 48-hour history all include Ireland.
- Money for Ireland is wholesale only, in euro, at the Single Electricity Market price. Britain's money figures are unchanged.

| Irish figure | Source | Treatment |
|---|---|---|
| Unit output | SEMO BM-163, 15-minute operational schedule | The plan for each unit, not a meter reading. Scaled to EirGrid's metered generation, wind and solar for each jurisdiction. Generation that is not scheduled is spread across regions. |
| Totals | EirGrid Smart Grid Dashboard (via `server.mjs`) | Any series that is missing falls back to the schedule; the page names what is missing. |
| Demand | Residual of generation, links and storage | Split north/south by metered or forecast demand (BM-010); within the Republic 78% by 2022 census population, 22% by an assumed data-centre spread. |
| Flows | — | DC power flow on 9 nodes and 16 indicative paths, separate from the British network. |
| Unit fuel | SEMO BM-091, with BM-086 meter data to separate solar from wind | Multi-fuel units are counted as gas, apart from biomass and waste plants. |
| Unit location | OpenStreetMap power plants, matched by hand in `scripts/build_ie_units.py` | A few are placed approximately. |
| Prices | SEMOpx day-ahead, SEMO imbalance price (BM-026) | Shown in euro, with a two-day chart. Day-ahead results are listed about a day late, so the live view shows the latest listed value for the same time of day, with its date, and the day-ahead line stops short of the present. |

Irish limitations: regional demand shares are assumptions, so Irish inter-regional flows are the roughest figures on the map. The map's carbon estimate has run below EirGrid's own all-island figure (for example 116 against 139 g/kWh by day, 88 against 133 overnight); both are shown. The map has been checked only on live data from late November.

---

The rest of this file describes the original British map.

## Features

- Animated flows between the 14 DNO areas, and across each interconnector.
- Regions can be coloured by export/import balance, by the carbon intensity of their supply, or by their share of the selected region's supply.
- Moving dots: a switch beside the map. It starts off when the device asks for reduced motion (for example Windows with animation effects off), and the choice is remembered in the browser.
- Zoom and pan: mouse wheel, double-click, drag, pinch on touch screens, the + / − / ⤢ buttons, or the + − 0 keys. Lines, dots and text keep their on-screen size, and stations are named once zoomed in.
- Prices: wholesale market index and imbalance (cash-out) price for the half-hour, with a chart of the 48 hours up to the half-hour on screen (click it to jump to that time).
- Currency: a menu in the header shows every price and payment in pounds, euro, or the currency of a country on the map outside the euro (złoty, Czech koruna, forint, lei, Danish, Swedish and Norwegian kroner). Britain's figures are published in pounds and everyone else's in euro; each is converted at the European Central Bank's euro reference rate for its own day (the last working day's at weekends), with a line saying so and the rate used. If the rates cannot be read, figures stay as published. With nothing chosen, the browser's time zone decides: £ in London, a national currency in its capital, € otherwise.
- Price units: switch between per kWh (as on a household bill; the default) and per MWh (as traded) from the header: p/kWh and £/MWh, c/kWh and €/MWh, gr/kWh and zł/MWh, øre or öre/kWh and kr/MWh, and whole Kč, Ft and lei. The choice is remembered in the browser.
- Time: a UK | CET switch shows every time in UK time or central European time (labelled CEST in summer). UK time is the default in the London and Dublin time zones, CET elsewhere. Britain's settlement periods keep their UK numbering.
- Tap a power station or payment mark to see its details; on a phone this no longer jumps down to the region panel.
- Balancing payments: what each unit was paid (or paid back) by the system operator to increase or reduce output, as up or down block arrows with the currency inside, sized by amount, a national summary, the largest payments and a per-region line.
- Interconnector payments: a block arrow on each country's links shows what Britain paid abroad for imports (pointing out) or was paid for exports (pointing in) in the half-hour, valued at the GB market index price; the tooltip breaks it down by link. Shown with the balancing arrows (the "Payments" switch).
- Click a region to see its traced supply by region and by fuel, with its carbon intensity.
- **Landscape view** (switch at the top of the map panel, or `#landscape` in the address): an indicative relief map with hills where more electricity is made than used nearby and valleys where more is used, so power runs downhill. Output is placed at each station (offshore wind counted at its landing point and drawn as a narrow spike at sea, imports at their landing), small local generation evenly over its region, and regional demand 80% by town population (GeoNames, `data/pop.json` built by `scripts/build_pop.mjs`) and 20% evenly; the net is smoothed with a 35 km Gaussian and shown on a fixed scale with fixed contours. Same model and data as the flow map. A **Flat | 3D** switch gives a tilted 3D version (`#landscape3d`) built with [three.js](https://threejs.org/) (MIT), loaded from jsDelivr only when 3D is first chosen and abandoned after 20 s if it doesn't arrive; drag to turn, scroll or pinch to zoom. Heights are exaggerated (full scale = 48 km).
- **Money in / out:** a fourth colouring that shows the £ for the half-hour instead of the MW: gold arrows run against the power (the importing region pays the exporting one, GB pays abroad for imports), regions are coloured by net £ received or paid, and each region's panel breaks it down into wholesale, CfD difference payments and balancing, with its share of the CfD levy and balancing costs.
- ◀ ▶ (or the arrow keys) step one half-hour settlement period at a time. **Live** returns to now.
- **Go to** a past half-hour: pick a date and a time in UK time (Greenwich or British Summer Time) and press Show. Anything from 1 March 2016 onwards. The address bar records it as `?t=YYYY-MM-DDTHH:mm` and keeps a view hash, so a link opens that half-hour. For example the early evening of 23 June 2026, with London selected: <https://trath.io/?t=2026-06-23T18:00#london>. A very high balancing-cost day that autumn: <https://trath.io/?t=2026-11-26T17:00>. Nothing is stored; each half-hour is fetched when you open it.
- Deep links to a region, e.g. `#london` or `#north-scotland`, or to the landscape, `#landscape` and `#landscape3d`. These combine with `?t=`.

## Method

| Step | Source | Treatment |
|---|---|---|
| Unit output | Elexon BMRS: Physical Notifications (PN) and bid-offer acceptances (BOALF) for the current settlement period | Each unit's level is interpolated at the current time. Where a unit has an accepted bid-offer, the latest acceptance replaces its notification. |
| Unit location | OSUKED Power Station Dictionary, plus about 90 newer plants located by hand (`data/manual_locations.json`); locations found to be wrong are corrected in `data/location_overrides.json` (checked in Nov 2026 against Wikidata and the DESNZ Renewable Energy Planning Database: about 100 sites moved, mostly by 2–90 km) | Each unit is assigned to a DNO licence area by point-in-polygon. Units at the same site are drawn as one circle. Offshore wind is drawn at its array, with a dashed line to its onshore grid connection, and is assigned to the area of that connection (`data/offshore.json`; positions approximate). |
| National totals | Elexon FUELINST (5-minute metered generation by fuel, and each interconnector) | Located unit output is scaled to the metered total. Interconnector flows come from FUELINST. |
| Embedded generation | NESO embedded wind and solar forecast (national) | Split between areas using indicative capacity shares. |
| Regional demand | Supplier BM units' PN for each GSP group | Total demand is generation plus net imports, less storage charging. It is split between areas in proportion to the suppliers' notified demand. |
| Inter-regional flow | — | DC power flow on a reduced network of 14 nodes and 23 paths. Each path is weighted by a rough transfer capability. |
| Origin of supply | — | Proportional-sharing flow tracing (Bialek). This is an accounting convention: power does not travel from a specific source to a specific consumer. |
| Carbon intensity | Approximate emission factors (after NESO's Carbon Intensity API methodology); a separate factor for each interconnector's country | Applied to the traced fuel mix. |
| Prices | Elexon market index data (APX) and system prices | National figures; no regional price exists in GB. |
| Balancing payments | Elexon indicative bid and offer cashflows per BM unit | Summed per unit; offers = paid to increase output; bids = paid to reduce output (typically wind, with negative bid prices, as it loses subsidy when switched off) or paid back (positive bid prices: the unit had already sold that power and no longer makes it). Latest published half-hour in live view. |
| Money | Market index price; LCCC current CfD strike prices and CfD→BM unit mapping (`data/cfd.json`, built by `scripts/build_cfd.py`); balancing cashflows above | Wholesale = MWh × market index for use and generation; CfD = (strike − reference price) × output per contracted unit (no payment at negative prices for AR4+), funded by all demand pro rata; balancing funded by all demand pro rata. Sums to zero with money paid abroad. About 1.3 GW of small distribution-connected CfDs are not counted. |
| Check | NESO day-ahead constraint flows (SCOTEX / B6) | Shown beside the model's Scotland→England flow. |

### Limitations

- Flows are a zonal approximation. They are not the flows on any real circuit.
- The Western HVDC Link is a controlled link, but it is treated as an ordinary path.
- Regional shares of embedded generation are fixed, not live.
- PN is planned output. Actual metered output differs, especially for units responding to frequency.
- History is only as long as each open feed. See below. Where a feed has nothing for the date, that part of the page says it is unavailable and the rest still loads.
- CfD amounts use the strike prices bundled in `data/cfd.json` (current as of the date in that file), not the strikes that were in force on the day you are looking at.

### How far back

Checked against the Elexon Insights and NESO APIs. The page does not keep its own copy.

| Feed | How far back | Notes |
|---|---|---|
| Metered generation (FUELINST) and unit notifications (PN) | 1 March 2016 | This is what the date box allows. Earlier than that, the picker will not go. |
| Bid-offer acceptances (BOALF) | October 2016 | Before that, stations are shown from their notifications only. |
| Wholesale market index | November 2016 | One request can cover at most 7 days. The chart asks for about two and a half, so stepping does not hit that cap. |
| Imbalance (system) prices | 2016 | One settlement day per request. |
| Balancing payments | 2016, and published for the half-hour you are viewing | Indicative cashflows for that settlement period. On the live view they can lag the clock by a few half-hours; a past half-hour is the period itself. |
| Embedded wind and solar | 2019–2026, as yearly NESO archives | The 2026 archive answers quickly. Earlier years often time out, in which case the estimate is shown as unavailable and is not retried for that year during the visit. The live feed only holds about the next fortnight. |
| Day-ahead Scotland→England forecast | 1 January 2023 | Before that, the comparison line says the forecast is unavailable. |

Elexon does not publish a numeric rate limit. A half-hour is a handful of requests, and a half-hour already fetched is reused until you reload the page. A burst of requests can still be refused; the map then shows that feed as unavailable.

## Layout

```
index.html                 the published page (built)
server.mjs                 serves the page; relays EirGrid and SEMO; keeps the last good replies
static/                    files the page fetches as needed (built by assemble.py)
src/page.html              page template
src/model.js               zonal balance, DC power flow, flow tracing
src/ireland.js             Irish data loading and zone balances
data/ie_units.json         Irish units: name, fuel, position (built)
scripts/fetch_ie_inputs.mjs downloads Irish build inputs into ./inputs/ie
scripts/build_ie_units.py  builds data/ie_units.json (hand matching of units to sites)
scripts/build_ie.py        adds Irish regions and units to data/geo.json
scripts/build_pop.mjs      builds data/pop.json (towns, for the landscape view)
data/geo.json              projected DNO areas, coastline, plant locations, interconnectors (built)
data/manual_locations.json hand-located BM units
scripts/fetch_inputs.sh    downloads build inputs into ./inputs (NESO DNO GeoJSON, Elexon BMU reference, Power Station Dictionary)
scripts/build_geo.py       builds data/geo.json from ./inputs
scripts/build_cfd.py       builds data/cfd.json from the LCCC data portal (re-run when contracts start, and after April indexation)
scripts/assemble.py        inlines the data and src/*.js into index.html, and writes static/
blog/                      stills used in the explanatory blog post
```

## Rebuilding

```
scripts/fetch_inputs.sh
python3 scripts/build_geo.py
python3 scripts/build_cfd.py
node scripts/fetch_ie_inputs.mjs
python3 scripts/build_ie_units.py inputs/ie
python3 scripts/build_ie.py inputs/ie/nuts.geojson   # after build_geo.py
node scripts/reproject_eu.mjs                        # after both: into the European frame
node scripts/build_pop.mjs                           # rarely: town populations for the landscape view
python3 scripts/assemble.py
```

Only needed when plant locations, boundaries or CfD contracts change; the page itself fetches live data on load.

## Licence

The code (everything in this repository apart from the data noted below) is released under the [MIT licence](LICENSE): free to use, copy and adapt, provided the copyright notice is kept.

## Data licences

- Elexon BMRS data: Elexon BMRS licence.
- NESO data: NESO Open Data Licence.
- Power Station Dictionary: see the OSUKED repository.
- CfD data: Low Carbon Contracts Company data portal (Open Government Licence).
- 3D rendering: three.js (MIT), loaded on demand from jsDelivr.
- Town populations: GeoNames (CC BY 4.0), via the all-the-cities npm package (MIT).
- Location checks: Wikidata (CC0) and DESNZ Renewable Energy Planning Database (Open Government Licence).
- Coastlines: Natural Earth (public domain).
- SEMO and SEMOpx market data; EirGrid Smart Grid Dashboard: subject to those publishers' terms.
- Irish station locations: © OpenStreetMap contributors (ODbL).
- Exchange rates: European Central Bank euro foreign exchange reference rates (`eurofxref-hist-90d.xml`), free to reuse with the source named. Read by `server.mjs` and served at `/api/fx`; the only source of rates on the page. (Poland's złoty prices are turned into euro in `server/pl.mjs` at the National Bank of Poland's rate, as before.)
- Irish region boundaries: © EuroGeographics, via Eurostat GISCO (check its terms before commercial use).
- Region borders inside single-zone countries (NUTS 2024 level 2): © EuroGeographics, via Eurostat GISCO.
- Gas flows (`server/gas.mjs`, `/api/gas`): ENTSOG Transparency Platform, Physical Flow (yesterday, measured) and Renomination (today, scheduled), per metered point and per border, in GWh/d; "ENTSOG TP [date] https://transparency.entsog.eu/". Read slowly and cached server-side.
- Gas pipelines on land and compressor stations (`data/gas-osm.json`, ODbL): © OpenStreetMap contributors, from Geofabrik's Europe extract reduced by `scripts/extract_osm_gas.py` (pyosmium, on a big machine; two passes, about 2 GB) and drawn by `scripts/build_osm_gas.mjs`. France uses ODRÉ instead; lines at sea come from Sodir and EMODnet. Routes only: no flow is attributed to a pipe.
- Gas storage and LNG terminals (`server/gie.mjs`, `/api/gas-storage`): GIE AGSI+ and ALSI, per site at the operator's reported position, for the gas day before; GIE must be credited. `node test/gie.mjs` checks it offline.
- Gas prices (`/api/gas-prices`), official ones only, never exchange hub prices: ACER LNG price assessment; National Gas SAP/SMP (Britain, converted at the ECB rate); Energinet balancing prices (CC BY 4.0, at Energinet's own rate); Trading Hub Europe imbalance prices (Germany).
