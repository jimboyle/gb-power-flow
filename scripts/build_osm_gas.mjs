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

// Bridging. OpenStreetMap often maps a pipeline in pieces that stop short of each other (Ireland: 610 pieces, 347 under
// 500 m, and 191 piece ends 50 m to 2 km from the next piece), so the drawn network looks broken where the pipe is not.
// Each piece end is joined to the nearest end of another piece within 2 km, if the join carries on roughly the way the
// piece was heading (within 50 degrees), so two parallel pipes are not cross-linked; and to the nearest point of any
// other piece within 0.3 km (a pipe meeting another mid-way). Longer gaps stay open: those pipes are not mapped.
// Each bridge is drawn in its piece's class. The page says small gaps were bridged.
const BR_END = 2, BR_MID = 0.3, BR_COS = Math.cos(50 * Math.PI / 180);
const all = [...lines.transmission.map(p => ['transmission', p]), ...lines.other.map(p => ['other', p])];
const cell = 2, grid = new Map(), key = (x, y) => Math.floor(x / cell) + ',' + Math.floor(y / cell);
all.forEach(([, p], i) => p.forEach((q, j) => { const k = key(q[0], q[1]); (grid.get(k) || grid.set(k, []).get(k)).push([i, j]); }));
const near = (q, i) => { const out = [], cx = Math.floor(q[0] / cell), cy = Math.floor(q[1] / cell);
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const h of grid.get((cx + dx) + ',' + (cy + dy)) || []) if (h[0] !== i) out.push(h);
  return out; };
const bridges = { transmission: [], other: [] }, seen = new Set(), linked = new Set(); let bKm = 0;
all.forEach(([cls, p], i) => {
  if (p.length < 2) return;
  for (const [e, prev] of [[p[0], p[1]], [p.at(-1), p.at(-2)]]) {
    let dl = Math.hypot(e[0] - prev[0], e[1] - prev[1]) || 1; const hx = (e[0] - prev[0]) / dl, hy = (e[1] - prev[1]) / dl;
    let best = null, bd = Infinity, touch = false;
    for (const [k, j] of near(e, i)) {
      const o = all[k][1], q = o[j], d = Math.hypot(q[0] - e[0], q[1] - e[1]);
      if (d < 0.01) { touch = true; linked.add(i).add(k); break; }   // already joined
      const isEnd = j === 0 || j === o.length - 1;
      if (isEnd ? d > BR_END || ((q[0] - e[0]) * hx + (q[1] - e[1]) * hy) / d < BR_COS : d > BR_MID) continue;
      if (d < bd) { bd = d; best = [k, q]; }
    }
    if (touch || !best) continue;
    const id = [Math.min(i, best[0]), Math.max(i, best[0])].join('-'); if (seen.has(id)) continue; seen.add(id);
    bridges[cls].push([e, best[1]]); bKm += bd; linked.add(i).add(best[0]);
  }
});
stats.bridges = bridges.transmission.length + bridges.other.length; stats.bridgeKm = Math.round(bKm);
// short pieces are kept when they join or are bridged to another (they carry the network); lone ones under 0.5 km are dropped
const keep = new Set(all.filter(([, p], i) => linked.has(i) || lineKm(p) >= 0.5).map(([, p]) => p));
for (const c of ['transmission', 'other']) lines[c] = lines[c].filter(p => keep.has(p)).concat(bridges[c]);
// one path per class; simplified to 0.6 km (transmission) and 1.5 km (other)
const path = (ls, tol) => ls.map(p => lineD(simplify(p, tol))).join('');
const out = {
  source: { name: 'OpenStreetMap', url: 'https://www.openstreetmap.org/copyright', licence: 'ODbL 1.0', credit: '© OpenStreetMap contributors', via: 'Geofabrik ' + raw.source, date: String(raw.date).slice(0, 10) },
  transmission: path(lines.transmission, 0.6), other: path(lines.other, 1.5),
  compressors: comp.map(c => ({ x: r1(c.x), y: r1(c.y), name: c.name, operator: c.operator, osm: c.osm })),
};
writeFileSync(new URL('data/gas-osm.json', root), JSON.stringify(out));
console.log(`bridged ${stats.bridges} gaps, ${stats.bridgeKm} km in all`);
console.log(`transmission ${Math.round(stats.transmission)} km in ${lines.transmission.length} ways, other ${Math.round(stats.other)} km in ${lines.other.length}, ${comp.length} compressor stations`);
console.log('left out:', stats.dropped);
console.log(`data/gas-osm.json: ${Math.round(JSON.stringify(out).length / 1024)} KB`);
