# Adding a country to the map

The British and Irish parts are older and built differently. France predates this contract and is being moved onto it.
Every newer country is two new files, a recording, and one row in the test table:

1. `scripts/build_<cc>.mjs` writes `data/geo-<cc>.json`: zone outlines, stations, border lines. It runs once, when the
   inputs change.
2. `server/<cc>.mjs` exports `respond(t)`: the live figures, normalised. `server.mjs` serves it at `/api/<cc>`.
3. `test/fixtures/<cc>.json.gz` holds recorded replies of its sources, and `test/lib.mjs` holds the checks (below).

`<cc>` is the ISO 3166 code in lower case: `be`, `dk`, `no`. Zone keys are `_` plus the published zone or region code:
`_BE`, `_DK1`, `_DK2`, `_NO1` to `_NO5`.

## Rules

- **Data comes from the original publisher.** That means the grid operator (TSO), distribution operators, the regulator,
  the market operator, the national energy agency, ENTSO-E or Eurostat. Aggregators are never used: Energy-Charts,
  Electricity Maps, Open Power System Data, Nord Pool's API (its licence forbids republishing) and the like.
  Station coordinates are the one exception. Use the national register first, then the JRC Open Power Plants Database
  (`inputs/eu/jrc/JRC_OPEN_UNITS.csv`, EU Joint Research Centre, 2019), then a short hand-made table in the build
  script that names its source for each row.
- **Zones are only those the publisher gives measured figures for**: price zones, or one zone for the country.
  Never split a zone by population or by guesswork.
- **No packages.** Use Node 18+ built-ins only. Use `scripts/eu_proj.mjs` for every coordinate (`ll(lat, lon)`, which
  returns `[x, y]` in km), and for polygons (`geoRings`, `pathOf`, `labelPoint`, and `dissolve` to merge regions).
- **Cache downloads** under `inputs/<cc>/`, which is git-ignored, so a rebuild does not fetch them again.
- **Never edit** `server.mjs`, `src/*`, `data/geo.json`, `index.html` or another country's files. In `test/`, add only
  your fixture and your row of `COUNTRY` in `test/lib.mjs`. Never commit, push or deploy. Stop any server you start, by
  PID.
- Write plain comments for a reader who knows electricity but not this code. Name every source and its licence
  in a comment beside the code that uses it.

## Lessons from the first countries

- **Zone keys** are `_` plus the publisher's zone code for countries with price zones (`_SE1`, `_NO2`). Otherwise they
  are `_` plus the ISO code in capitals (`_PL`, `_AT`, `_ES`). Neighbours use the same convention.
- **Britain's links are never in `borders` or `netImport`.** Elexon meters every GB interconnector and the map applies
  them itself. Their flow still counts in your zone's production or demand. Say so in a note.
- **List a line for every border you have, including borders with countries already on the map.** Where both
  countries are on the map, the map keeps only the lines of the one whose code comes first alphabetically, and drops the
  other's. Set `to` to the neighbour's zone key if you know it, or else its country code; for a country on the map, the
  map joins a country code to that country's zone nearest the line's far end. Countries on the map, or being built
  alongside you, are listed in your brief.
- **Rate-limited sources** are shared by every module in one server process. Energinet allows about one call a
  minute per address, and `server/dk.mjs` already fetches its day-ahead table; ask your brief before calling it.
  Never call anything more often than its data changes.
- **Statnett's `Physicalflowmap/GetFlow?Ticks=…` is not history.** For past times it returns recent values that
  change with each request. Do not use it for past `t`. If a source has no history, answer 502 for past times and
  say so in your final message.
- **Figures that do not add up** are reported in `notes`. The map closes each country's gap itself, showing a
  shortfall as Other generation and a surplus as demand. Don't fudge the published figures to make them balance.
- **ENTSO-E** is read only through `server/entsoe.mjs` (see its header: token, zone codes, fuels, rate limit). Never
  call the API another way, never print the token, and run tests with `ENTSOE_PER_MIN=40` when several share it.
- **Cold starts:** the first reply after a server restart must arrive within the page's 30 s timeout. Cache whatever
  is slow, and refresh it behind the reply.

## Shared helpers: use these, don't copy them

Modules that are not two-letter names are not served; they hold what several countries read alike. Before writing a
helper, look here: most of the first countries' code was the same few functions copied.

- `server/util.mjs`: `bad(msg)` (the 502 error), `nap`, `sum`, `iso`/`isoMin`/`isoSec` (three text forms of a UTC time;
  publishers' URLs want a particular one), `num` (numbers only) and `numeric` (also numbers written as text),
  `fetchRetry(url, opts)` (one request with a timeout and one retry, as JSON, text or your own reader), `memo` (requests
  shared and kept a while; keys start with your cc), `soon` and `optionalBy` (give up waiting on a slow ENTSO-E request),
  `covering(points, t)`, and `replier`.
- `server/entsoe.mjs`: every ENTSO-E item, and output per station on the map from 16.1.A. `stationsPast` is for
  countries published a day or more late, `stationsListed` for a short list of stations by name, and `stationsMetered`
  for every station in your geo file. Each says which stations it gives and when.
- `server/nordic.mjs`: Statnett's national figures and flows, eSett's imbalance prices, and an ENTSO-E zone reader
  (Sweden, Norway, Finland).
- `server/smard.mjs`: SMARD's chart files (Germany, Luxembourg), each module with its own file cache.

## `data/geo-<cc>.json`

```jsonc
{
  "cc": "no", "name": "Norway",
  "view": [x0, y0, x1, y1],                 // bounding box of the country's zones, km
  "zones": {
    "_NO1": { "name": "NO1 Oslo", "d": "M…Z", "cx": 0, "cy": 0, "slug": "no1-oslo" }
  },
  // Indicative paths between zones, [a, b, rough transfer capability GW, label]. Only used when the server gives
  // no measured internal flows. Omit for a one-zone country.
  "links": [["_NO1", "_NO2", 2.5, "Oslo – Sørlandet"]],
  // Stations: [id, x, y, zone, fuel, name, capacity MW, landingX?, landingY?, landingName?]
  // fuel is one of Wind Hydro Gas Nuclear Solar Biomass Oil Coal Storage Other.
  // id is the EIC code where known (ENTSO-E uses it), otherwise "<CC>-<n>".
  // Offshore wind: x, y at the array, and the landing point where the cable comes ashore.
  "units": [["50WG000000008967", 61.2, -1130.4, "_NO5", "Hydro", "Kvilldal", 1240]],
  // Installed capacity of every size, by zone and fuel, MW: the base for sharing a zone's total between its stations
  "cap": { "_NO1": { "Hydro": 6200, "Wind": 300 } },
  // Border lines, for drawing and for sharing a border's flow. One entry per physical crossing, or per group of lines.
  // `to` is the neighbour's zone key if that country is on the map (_DK1, _BE, _FR32 …), otherwise its two-letter
  // code (DE, NL, SE, FI, LT …). Lines to Great Britain are left out: Elexon meters those and the map already has them.
  // List every border. Where both countries are on the map, the map keeps the alphabetically first country's lines.
  // `share` splits a country-to-country flow between that pair's lines when the data does not say which line.
  "lines": [{ "zone": "_NO2", "to": "DE", "label": "NordLink", "share": 1, "x1": 0, "y1": 0, "x2": 0, "y2": 0 }]
}
```

## `respond(t)` (in `server/<cc>.mjs`)

`t` is milliseconds since the epoch, or `null` for live. The function returns the figures for the latest moment at
or before `t` that has data, at most three hours before it. It throws `Object.assign(new Error(msg), { code: 502 })`
when there is nothing.

It caches in memory. Past times are kept for 6 hours and live data for 4 minutes. A failed fetch is never cached.
Two calls for the same moment share one fetch. When live data is being refreshed and takes more than 4 s, it answers
with the last good live reply. Don't write this yourself: write `build(t)`, which returns `{ reply, partial }`
(`partial` lists the requests that failed, so the reply is not kept), and export
`const respond = replier('<cc>', build, { … })` from `server/util.mjs`. Its options cover the variants other countries
needed (bucket size, when a time counts as past, which reply may be the last good one); see its comment.

`server.mjs`'s France code (`franceResponse`) does the same by hand.

```jsonc
{
  "t": 1796366700000,              // the moment the figures describe (start of the quarter-hour or hour)
  "source": "Statnett, Elhub",     // short credit line for the panel
  "zones": {
    "_NO1": {
      "demand": 5200,              // MW, or null
      "gen": { "Hydro": 4100, "Wind": 200 },   // MW by fuel (same fuel names as above), or null
      "charge": 0,                 // MW taken by pumping and batteries
      "t": 1796363100000,          // only when this zone's figures are older than the top-level t
      "est": true                  // only when demand or gen is the server's own estimate, not a published figure
    }
  },
  "national": { "demand": 15000, "gen": { "Hydro": 14000 }, "netImport": -1200, "co2": null },   // or null. netImport: metered, over every border except Britain's links
  // Cross-border flows, as published. mw is positive INTO the own zone.
  // `to` is the neighbour's zone key when the data names the zone (_DK1), otherwise its country code (FR, DE) – also
  // for a country on the map; the map shares a country-level flow between the matching lines. `zone` may be null when
  // only a country total is known.
  "borders": [{ "zone": "_NO2", "to": "DE", "mw": -1400, "kind": "metered" }],   // kind: metered | scheduled
  // Measured flows between this country's own zones, [a, b, MW from a to b]. Omit if not published.
  "internal": [["_NO1", "_NO2", 300]],
  "prices": { "_NO1": [[1796366700000, 98.4]] },          // day-ahead €/MWh, 50 h before t to 26 h after
  "imbalances": { "_NO1": [[1796366700000, 97.0, 101.2]] }, // [start, € long, € short], 50 h before t; may be {}
  "units": { "50WG000000008967": 1100 },                   // MW per station id, only where the publisher meters it
  "unitsAt": null,
  "notes": ["Zone demand is split by yesterday's metered shares (Elhub)."]   // what the panel should say about estimates
}
```

Consistency the test checks:
- For each zone with demand and gen: gen − charge − demand + (sum of borders into the zone) + (internal flows into
  the zone) is within 15% of demand. A note does not excuse a bigger gap. A source that cannot meet this gets its own
  limit, with the reason, in `COUNTRY` in `test/lib.mjs`.
- Where `national.netImport` is a published figure of its own (Romania), the border flows match it within 5%. Where the
  server adds up the borders itself there is nothing to check.

## Tests

```
node test/run.mjs [cc …]          # offline, seconds: replays the recordings
node test/run.mjs --live [cc …]   # respond(null) against the real sources, checks only
node test/record.mjs [cc …]       # records again (needs the ENTSO-E token)
```

- **Replay** serves each recorded request, freezes the clock and compares the reply with the recorded one exactly. A
  request that was not recorded fails the case. It also checks that two calls at once share one fetch, that a live reply
  survives hanging sources, and that a module with every source down answers 502.
- **Checks** are in `test/lib.mjs`: the reply's shape, zones and stations against `data/geo-<cc>.json`, fuel names, the
  balance limit, borders, station output within capacity × 1.1, price series, and the geo file itself. A country's own
  checks go in its row of `COUNTRY`. Bugs we have had are in `REGRESSIONS`.
- **A new country:** add its row to `COUNTRY` (plausible demand range at least), then `node test/record.mjs <cc>`.
- **Re-record** only when the requests or the figures change on purpose: the new replies become the truth, so read what
  the recorder prints. A recording proves the code has not changed, not that it was right.
