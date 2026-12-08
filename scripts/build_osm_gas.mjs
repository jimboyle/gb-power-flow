// Writes data/gas-osm.json: Europe's gas pipelines on land and its compressor stations, from OpenStreetMap. Node built-ins only.
//   node scripts/build_osm_gas.mjs
//
// Source: OpenStreetMap, from Geofabrik's Europe extract (download.geofabrik.de, ODbL 1.0), reduced on a big machine by
// scripts/extract_osm_gas.py to inputs/gas/osm/osm-gas-raw.json (git-ignored): the public Overpass servers turned away
// even small tiles on 2026-12-08. The page credits "© OpenStreetMap contributors", and data/gas-osm.json, being drawn
// from OpenStreetMap, is itself under the ODbL.
// The owner chose OpenStreetMap for pipe routes on 2026-12-08: no official open source draws Europe's network. Flows,
// storage and prices stay with the regulators and operators (ENTSOG, GIE); nothing here carries a figure.
//
// What is kept:
//   transmission  man_made=pipeline carrying gas with usage=transmission, or with no usage but run by a transmission
//                 operator (TSO, below): the high-pressure network
//   other         gas lines with no usage and another or no operator; drawn faint. Distribution, facility and
//                 gathering lines are left out.
//   compressors   compressor stations (pipeline=substation + substation=compression, or man_made=compressor_station)
// Left out: France, where ODRÉ's official NaTran and Teréga networks are drawn instead (data/gas.json), and lines under
// the sea, which Sodir and EMODnet draw.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { ll, simplify } from './eu_proj.mjs';

const root = new URL('../', import.meta.url), cache = new URL('inputs/gas/osm/', root);
mkdirSync(cache, { recursive: true });

// transmission operators by name, as OpenStreetMap writes them (Germany, Benelux, Britain, the Alps, the east and south)
const TSO = new RegExp(['Open ?Grid ?Europe', 'OGE', 'Gasunie', 'Fluxys', 'Thyssengas', 'GASCADE', 'NEL Gastransport', 'OPAL', 'ONTRAS', 'terranets',
  'Nowega', 'bayernets', 'GRTgaz', 'NaTran', 'Ter[eé]ga', 'Gas Connect', 'Trans Austria', 'TAG GmbH', 'National Gas', 'National Grid', 'Gas Networks Ireland', 'Gaslink',
  'GNI', 'Snam', 'Enagas', 'Enagás', 'REN Gasodutos', 'Gaz-System', 'GAZ-SYSTEM', 'NET4GAS', 'eustream', 'Eustream', 'FGSZ', 'Transgaz', 'Bulgartransgaz',
  'DESFA', 'Plinacro', 'Plinovodi', 'Swissgas', 'Transitgas', 'FluxSwiss', 'Gasgrid', 'Elering', 'Conexus', 'Amber Grid', 'Energinet', 'Swedegas', 'Nordion',
  'Gas Transmission System Operator', 'GTSOU', 'Srbijagas', 'Transbalkan', 'TAP', 'Trans Adriatic', 'BOTAŞ', 'BOTAS', 'Gassco', 'Gasum', 'Creos', 'Interconnector',
  'BBL', 'Moldovatransgaz', 'Vestmoldtransgaz', 'Teréga'].join('|'), 'i');
const SEA = /underwater|submarine|offshore/i;

const geo = JSON.parse(readFileSync(new URL('data/geo.json', root), 'utf8'));
const parse = d => d.split('M').filter(Boolean).map(r => r.replace(/Z\s*$/, '').split('L').map(p => p.split(',').map(Number)));
const land = geo.land.map(l => ({ id: l.id, rings: parse(l.d) }));
const inside = (p, rings) => { let c = false; for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++)
  if ((r[i][1] > p[1]) !== (r[j][1] > p[1]) && p[0] < (r[j][0] - r[i][0]) * (p[1] - r[i][1]) / (r[j][1] - r[i][1]) + r[i][0]) c = !c; return c; };
const france = land.find(l => l.id === 'FR').rings;
const onLand = p => land.some(l => inside(p, l.rings));
const [X0, Y0, X1, Y1] = geo.extent;
const inFrame = ([x, y]) => x >= X0 - 200 && x <= X1 + 200 && y >= Y0 - 200 && y <= Y1 + 200;
const lineKm = pts => pts.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]), 0);
const r1 = v => Math.round(v * 10) / 10;
const lineD = pts => 'M' + pts.map(p => `${r1(p[0])},${r1(p[1])}`).join('L');

const lines = { transmission: [], other: [] }, comp = [], stats = { transmission: 0, other: 0, dropped: {} };
const drop = why => { stats.dropped[why] = (stats.dropped[why] || 0) + 1; };
const raw = JSON.parse(readFileSync(new URL('osm-gas-raw.json', cache), 'utf8'));
for (const st of raw.stations) {
  const t = st.tags, p = ll(st.lat, st.lon);
  if (!inFrame(p)) continue;
  comp.push({ x: p[0], y: p[1], name: t.name || null, operator: t.operator || null, osm: st.osm });
}
for (const el of raw.ways) {
  {
    const t = el.tags || {};
    if (/distribution|facility|gathering|injection|branch/.test(t.usage || '')) { drop('usage ' + t.usage); continue; }
    if (SEA.test(t.location || '')) { drop('under the sea'); continue; }
    if (/^(disused|abandoned|proposed|construction)/.test(t.lifecycle || '') || t['disused:man_made'] || t.disused === 'yes') { drop('disused'); continue; }
    const pts = el.coords.map(([lon, lat]) => ll(lat, lon)); if (!pts.some(inFrame)) continue;
    const mid = pts[Math.floor(pts.length / 2)];
    if (inside(mid, france)) { drop('France (ODRÉ)'); continue; }
    if (!onLand(mid) && !onLand(pts[0]) && !onLand(pts.at(-1))) { drop('at sea'); continue; }
    const cls = t.usage === 'transmission' || TSO.test(t.operator || '') ? 'transmission' : 'other';
    lines[cls].push(pts); stats[cls] += lineKm(pts);
  }
}

// one path per class; simplified to 0.6 km (transmission) and 1.5 km (other), pieces under 0.5 km dropped
const path = (ls, tol) => ls.filter(p => lineKm(p) >= 0.5).map(p => lineD(simplify(p, tol))).join('');
const out = {
  source: { name: 'OpenStreetMap', url: 'https://www.openstreetmap.org/copyright', licence: 'ODbL 1.0', credit: '© OpenStreetMap contributors', via: 'Geofabrik ' + raw.source, date: String(raw.date).slice(0, 10) },
  transmission: path(lines.transmission, 0.6), other: path(lines.other, 1.5),
  compressors: comp.map(c => ({ x: r1(c.x), y: r1(c.y), name: c.name, operator: c.operator, osm: c.osm })),
};
writeFileSync(new URL('data/gas-osm.json', root), JSON.stringify(out));
console.log(`transmission ${Math.round(stats.transmission)} km in ${lines.transmission.length} ways, other ${Math.round(stats.other)} km in ${lines.other.length}, ${comp.length} compressor stations`);
console.log('left out:', stats.dropped);
console.log(`data/gas-osm.json: ${Math.round(JSON.stringify(out).length / 1024)} KB`);
