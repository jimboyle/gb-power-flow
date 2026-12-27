# North American gas (`data/na/gas.json`, `server/na/gas.mjs`)

Coordinates are km in the `scripts/na_proj.mjs` frame.
Flows are **MMcf/d** (million cubic feet per day). Storage is **Bcf** in the reply, **MMcf** per site in the data file.
Any figure may be `null`; any reply block may be `null` when its source fails (the reason is in `notes`).

## Sources and timing

- [EIA Natural Gas bulk release](https://www.eia.gov/opendata/bulk/NG.zip), cached six hours.
  The weekly stock comparison uses the nearest Friday to the calendar date one through five years ago.
  Monthly totals use the reported national series, divided by the calendar days in the month. Some point series
  are missing or have no matching coordinate. Route arrows show net volumes where mapped.
- [EIA weekly storage release file](https://ir.eia.gov/ngs/wngsr.json) (public domain), cached 15 minutes. Used for its own
  week: stocks, net change, year-ago and five-year average as EIA states them (billion cubic feet). It is ahead of the bulk
  file on release day. The bulk file gives every other week, and takes over if the release file fails. `net_change` can
  differ from the difference of the two stocks when EIA reclassifies gas.
- [Canada Energy Regulator](https://www.cer-rec.gc.ca/open/energy/throughput-capacity/ngtl-throughput-and-capacity.csv)
  NGTL, Foothills, Alliance and Westcoast reports, cached daily. Multiply thousands of cubic metres per day by
  0.0353146667 for MMcf/d. The same gas may pass several key points. Do not sum them.
- [NACEI workbooks](https://ftp.maps.canada.ca/pub/nacei_cnaie/energy_infrastructure/) supply the 2017 inventory.
  Pipeline paths use EIA and CER data. Mexico has border trade and LNG sites; its internal network comes from CENAGAS (`CENAGAS=0` turns it off).
  Locations of points named only in reports are approximate. Site fill is a regional estimate using older capacities.

## Mexico: CENAGAS (on; `CENAGAS=0` turns it off)

**On, citing the address and date consulted.** The bulletin links [gob.mx's terms](https://www.gob.mx/terminos). Under use they
allow viewing and downloading for personal, non-commercial use only, and forbid showing the material publicly or using it
for a public purpose. Their intellectual-property section says the opposite in part: gob.mx information is public unless
stated otherwise, and whoever reproduces it must give the address and date consulted. The owner chose the second clause on 2026-12-27, so the page cites both. The reply already carries `url` and `retrieved`.
Nothing from CENAGAS is committed: the repository is public, so flows and geometry are both fetched at run time.

- [Inyecciones y extracciones](https://boletin-gestor.cenagas.gob.mx/Multimedia/InyeccionesExtracciones):
  `/Multimedia/DescargarExcel?tipo=Inyecciones|Extracciones&fechaInicio=&fechaFin=`. One row per commercial node per day in
  **GJ/d**, since October 2018, published monthly (on 2026-12-27 it ran to 2026-11-30). About 29 injection and 196
  extraction nodes. Cached 6 hours. The reply shows the latest day in both files at or before `t`.
- [CENAGAS's SISTRANGAS map](https://boletin-gestor.cenagas.gob.mx/Map/MapBase/Map-GD.html): its seven GeoJSON layers
  (37 MB), thinned to 1.5 km, cached 7 days. SISTRANGAS only: other private lines are not on it. The first reply after a
  start may come without it.
- Conversion: MMcf = GJ / 1094.09 (1,037 Btu per cubic foot, EIA's average, assumed; CENAGAS publishes energy only).
- **Approximate:** node and zone positions. CENAGAS publishes none. Nodes are at the named place, partly checked against
  the ends of named stretches on the map. Nodes without a safe place (Playuela, Gaza, Campo Nejo, Raudal, Mareógrafo,
  Juan Díaz) are listed, not drawn. Exits are summed to one marker per tariff zone (1 to 9).
- Not used: line pack, nominations and imbalance pages (documents and dashboards, not looked into further than needed).
  `ObtenerMetadata*` is not used: it takes up to 30 s.

```jsonc
"mexico": {                                     // null when CENAGAS=0
  "day": "2026-11-30", "unit": "MMcf/d", "published": "GJ/d", "gjPerMMcf": 1094.09, "retrieved", "url",
  "total": { "injection", "imports", "extraction" },
  "points": [{ "id": "V061", "name", "zone": "3", "origin": "import|national", "gj", "mmcfd", "x", "y" }],  // injections
  "zones": [{ "id": "3", "x", "y", "injection", "extraction", "nodes", "top": [{ "name", "gj", "mmcfd" }] }],
  "pipes": [{ "operator", "type": "interstate", "d" }]                                                      // or null
}
```

## `data/na/gas.json` (static, built by `node scripts/na/build_gas.mjs`)

```jsonc
{
  "built": "2026-12-27",
  "view": [x0, y0, x1, y1],                    // box around everything drawn
  "sources": [{ "id", "text", "url", "licence" }],   // credit these on the page
  "pipes": [                                   // one path per operator and type, to stroke, not fill
    { "cc": "US", "operator": "Transco", "type": "interstate", "d": "M…L…" }
    // type: interstate | intrastate | gathering | other (US), federal (CA: CER-regulated, adds "name")
    // Mexico's lines are not in this file: they come in the reply's `mexico.pipes`, unless CENAGAS=0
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
