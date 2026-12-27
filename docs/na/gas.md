# North American gas (`data/na/gas.json`, `server/na/gas.mjs`)

Coordinates are km in the `scripts/na_proj.mjs` frame.
Flows are **MMcf/d** (million cubic feet per day). Storage is **Bcf** in the reply, **MMcf** per site in the data file.
Any figure may be `null`; any reply block may be `null` when its source fails (the reason is in `notes`).

## Sources and timing

- [EIA Natural Gas bulk release](https://www.eia.gov/opendata/bulk/NG.zip), cached six hours.
  The weekly stock comparison uses the nearest Friday to the calendar date one through five years ago.
  Monthly totals use the reported national series, divided by the calendar days in the month. Some point series
  are missing or have no matching coordinate. Route arrows show net volumes where mapped.
- [Canada Energy Regulator](https://www.cer-rec.gc.ca/open/energy/throughput-capacity/ngtl-throughput-and-capacity.csv)
  NGTL, Foothills, Alliance and Westcoast reports, cached daily. Multiply thousands of cubic metres per day by
  0.0353146667 for MMcf/d. The same gas may pass several key points. Do not sum them.
- [NACEI workbooks](https://ftp.maps.canada.ca/pub/nacei_cnaie/energy_infrastructure/) supply the 2017 inventory.
  Pipeline paths use EIA and CER data. Mexico has border trade and LNG sites, without internal network geometry.
  Locations of points named only in reports are approximate. Site fill is a regional estimate using older capacities.

## `data/na/gas.json` (static, built by `node scripts/na/build_gas.mjs`)

```jsonc
{
  "built": "2026-12-27",
  "view": [x0, y0, x1, y1],                    // box around everything drawn
  "sources": [{ "id", "text", "url", "licence" }],   // credit these on the page
  "pipes": [                                   // one path per operator and type, to stroke, not fill
    { "cc": "US", "operator": "Transco", "type": "interstate", "d": "M…L…" }
    // type: interstate | intrastate | gathering | other (US), federal (CA: CER-regulated, adds "name")
    // Mexico has no pipeline lines (no official publisher reachable)
  ],
  "regions": [{ "id": "east", "name": "East", "d": "M…Z", "x", "y" }],
    // EIA weekly storage regions, lower 48: east midwest mountain pacific south_central (x,y = label point)
  "storage": [{ "cc", "name", "operator", "type": "depleted|salt|aquifer|other", "x", "y", "workMMcf", "deliverMMcfd", "region": "east"|null }],
  "lng": [{ "id": "sabine-pass", "cc", "name", "operator", "kind": "export|import|both", "x", "y",
            "liqBcfd", "regasBcfd", "storageMMcf", "period": "201707" }],   // NACEI: capacities as of `period`
  "crossings": [{ "id": "x12", "operator", "name", "x", "y", "border": "CA-US"|"MX-US",
                  "from": { "cc", "state" }, "to": { "cc", "state" }, "capMMcfd", "point": "eastport-id"|null }],
  "points": [{ "key": "eastport-id", "name": "Eastport, ID", "border": "CA-US"|"MX-US", "x", "y", "crossings": ["x12"] }],
    // EIA's points of entry/exit; reply.borders.points uses the same keys
  "plants": [[x, y, capMMcfd, "name", "cc"]]   // gas processing plants, optional to draw
}
```

## `respond(t, params)` at `/api/na/gas`

`t`: moment in ms, or null for now. Each block uses the latest available observation dated on or before `t`. Historical releases are not reconstructed. No params are used.

```jsonc
{
  "t": 1798360000000,
  "source": "…",                               // one line to show
  "storage": {                                 // EIA Weekly Natural Gas Storage Report
    "week": "2026-12-18", "unit": "Bcf",       // week = the Friday the stocks are for
    "total": { "bcf", "change", "yearAgo", "avg5" },   // change = on the week before; avg5 = same week, 5 earlier years
    "regions": { "east": {…same four…}, "midwest", "mountain", "pacific", "south_central" }
  },
  "borders": {                                 // EIA monthly pipeline imports/exports by point
    "month": "2026-10", "unit": "MMcf/d",
    "points": { "eastport-id": { "name", "border", "in": 2100, "out": 0 } },   // in = into the US, out = out of it
    "totals": { "caToUs", "usToCa", "mxToUs", "usToMx" }
  },
  "lng": {                                     // EIA monthly LNG exports by terminal
    "month": "2026-10", "unit": "MMcf/d", "total",
    "terminals": { "sabine-pass": { "name": "Sabine Pass, LA", "out": 4300, "in": 0 } }
      // key = lng[].id in gas.json where matched, else the EIA name slugged ("x", "y" then given here if known)
  },
  "canada": {                                  // CER throughput at key points, latest day each (published months late)
    "day": "2026-09-30", "unit": "MMcf/d",
    "points": [{ "id", "system": "NGTL", "name", "x", "y", "day", "mmcfd", "capacity", "direction", "trade" }]
  },
  "price": { "hub": "Henry Hub", "unit": "$/MMBtu", "day", "value", "series": [["2026-12-01", 3.1]], "credit": "EIA" },
  "notes": ["…"]
}
```
