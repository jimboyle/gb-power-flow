// Writes data/geo-se.json (docs/COUNTRY.md): Sweden's four bidding zones, the nuclear and large hydro stations, wind farms
// over 100 MW, installed capacity by zone, and the lines to Norway, Finland, Denmark, Germany, Poland and Lithuania.
//   node scripts/build_se.mjs
// Sources (downloaded on first run into inputs/se, the county outlines into inputs/eu):
//   Outline     Eurostat GISCO, NUTS 2024 level 3, Sweden's 21 counties merged, 1:1 million, © EuroGeographics
//   Zones       Svenska kraftnät, grid-area map service Natomraden_250526 (ArcGIS, keyless; no licence stated): layer 0, the
//               bidding-zone borders ("approximate", it says), cuts the outline; layer 3, 280 grid areas each with its
//               bidding zone, gives each station's zone
//   Wind        Vindbrukskollen, the county boards' (Länsstyrelsen) register of every turbine, with bidding area. CC0 1.0
//   Hydro,      EU Joint Research Centre, Open Power Plants Database 2019 (CC BY 4.0), inputs/eu/jrc: plants with units of
//   nuclear     100 MW and over, EIC codes; hand corrections below
//   Hydro       capacity of every size: no keyless register gives it by zone, so it is the highest quarter-hour of hydro
//   capacity    output eSett metered in each zone in a year (api.opendata.esett.com EXP16). A floor, not the nameplate sum.
//   Lines       end points hand-read, approximate (table below)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, dissolve, area } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IN = path.join(ROOT, 'inputs', 'se');
const GISCO = 'https://gisco-services.ec.europa.eu/distribution/v2/nuts/geojson/NUTS_RG_01M_2024_4326_LEVL_3.geojson';
const SVK = 'https://services2.arcgis.com/L8WLzcxhwLqd80Jx/arcgis/rest/services/Natomraden_250526/FeatureServer';
const WIND = 'https://ext-geodata-nationella-visning.lansstyrelsen.se/arcgis/rest/services/LST/LST_Vindbrukskollen_vindkraftverk_och_projekteringsomraden_EXT/FeatureServer/0';
const ESETT = 'https://api.opendata.esett.com/EXP16/Volumes';

const ZONES = {   // zone -> [name, slug, eSett code, the register's bidding-area name]
  _SE1: ['SE1 Luleå', 'se1-lulea', '10Y1001A1001A44P', 'Luleå'],
  _SE2: ['SE2 Sundsvall', 'se2-sundsvall', '10Y1001A1001A45N', 'Sundsvall'],
  _SE3: ['SE3 Stockholm', 'se3-stockholm', '10Y1001A1001A46L', 'Stockholm'],
  _SE4: ['SE4 Malmö', 'se4-malmo', '10Y1001A1001A47J', 'Malmö'],
};
// Indicative paths between zones, rough transfer capability in GW (only used if no measured internal flows)
const LINKS = [['_SE1', '_SE2', 3.3, 'SE1 – SE2'], ['_SE2', '_SE3', 7.3, 'SE2 – SE3'], ['_SE3', '_SE4', 5.4, 'SE3 – SE4']];

// Reactors the JRC (2019) still lists as running: Oskarshamn 1 and 2 closed (2017, 2015), Ringhals 2 and 1 (2019, 2020)
const CLOSED = /Oskarshamn [12]$|Ringhals [12]$/;
// Two stations the JRC puts in Norrbotten, 300 km and more from their rivers. Swedish Wikipedia's list of hydro stations
// (CC BY-SA) gives Stadsforsen on the Indalsälven in Ragunda and Olden on the Långan in Krokom; the positions within those
// valleys are hand-read approximations.
const FIX = { 'Stadsforsen': [63.00, 16.68], 'Olden (Oldå og Långså)': [63.73, 13.70] };
// Lillgrund (offshore, 110 MW) is not among the register's turbines: position and size from the JRC; the landing point at
// Klagshamn is hand-read, approximate
const LILLGRUND = { jrc: 'Lillgrund', land: [55.522, 12.915, 'Klagshamn'] };

// Lines: [zone, to, label, share of that zone pair's or country's flow, Swedish end lat, lon, far end lat, lon].
// All end points are hand-read approximate substation or converter positions (Svenska kraftnät, Statnett, Fingrid,
// Energinet, TenneT/Baltic Cable, PSE, Litgrid station names). Shares are indicative capacities; the map uses them only
// when a flow does not say which line it is on.
const LINES = [
  ['_SE1', '_NO4', 'Ritsem – Ofoten', 1, 67.725, 17.470, 68.380, 17.250],
  ['_SE2', '_NO4', 'Ajaure – Røssåga', 1, 65.500, 15.730, 65.920, 13.800],
  ['_SE2', '_NO3', 'Järpströmmen – Nea', 1, 63.340, 13.470, 63.050, 11.650],
  ['_SE3', '_NO1', 'Borgvik – Hasle', 1, 59.355, 12.960, 59.340, 11.160],
  ['_SE1', 'FI', 'Svartbyn – Keminmaa', 0.65, 66.050, 22.850, 65.800, 24.550],
  ['_SE1', 'FI', 'Aurora Line (Messaure – Finland)', 0.35, 66.690, 20.340, 65.870, 24.450],
  ['_SE3', 'FI', 'Fenno-Skan (Dannebo – Rauma)', 1, 60.390, 18.130, 61.120, 21.510],
  ['_SE3', '_DK1', 'Konti-Skan (Lindome – Vester Hassing)', 1, 57.570, 12.080, 57.070, 10.120],
  ['_SE4', '_DK2', 'Øresund cables', 0.97, 55.800, 13.050, 55.900, 12.450],
  ['_SE4', '_DK2', 'Borrby – Bornholm', 0.03, 55.460, 14.180, 55.200, 14.750],
  ['_SE4', 'DE', 'Baltic Cable (Trelleborg – Lübeck)', 1, 55.420, 13.100, 53.900, 10.800],
  ['_SE4', 'PL', 'SwePol (Karlshamn – Słupsk)', 1, 56.160, 14.830, 54.500, 17.050],
  ['_SE4', 'LT', 'NordBalt (Nybro – Klaipėda)', 1, 56.740, 15.900, 55.700, 21.250],
];

// ---------- downloads, cached
async function fetchJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'power-flow map build' }, signal: AbortSignal.timeout(180000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const j = await r.json();
  if (j.error) throw new Error(`failed reply: ${url}`);
  return j;
}
async function cached(file, make) {
  if (!fs.existsSync(file)) {
    const j = await make();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.part' + process.pid, JSON.stringify(j));   // then renamed: other builds share inputs/eu
    fs.renameSync(file + '.part' + process.pid, file);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
async function features(layer, fields) {   // every feature of an ArcGIS layer, 2000 at a time
  const all = [];
  for (;;) {
    const j = await fetchJson(`${layer}/query?where=1%3D1&outFields=${fields}&orderByFields=OBJECTID&resultOffset=${all.length}&resultRecordCount=2000&outSR=4326&f=geojson`);
    all.push(...j.features);
    if (!(j.exceededTransferLimit || j.properties?.exceededTransferLimit) || !j.features.length) return { type: 'FeatureCollection', features: all };
  }
}
async function hydroPeaks() {
  const end = new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 10), start = new Date(Date.parse(end) - 365 * 864e5).toISOString().slice(0, 10), out = { start, end, mw: {} };
  for (const [z, [, , mba]] of Object.entries(ZONES)) {
    const rows = await fetchJson(`${ESETT}?start=${start}T00:00:00.000Z&end=${end}T00:00:00.000Z&mba=${mba}`);
    if (rows.length < 30000) throw new Error(`eSett: only ${rows.length} quarter-hours for ${z}`);
    out.mw[z] = Math.round(4 * rows.reduce((m, r) => Math.max(m, r.hydro || 0), 0));   // MWh in a quarter-hour -> MW
  }
  return out;
}

// ---------- geometry (in lon/lat)
const inRing = (x, y, r) => { let v = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [a, b] = r[i], [c, d] = r[j]; if ((b > y) !== (d > y) && x < (c - a) * (y - b) / (d - b) + a) v = !v; } return v; };
const inGeom = (lon, lat, g) => (g.type === 'Polygon' ? [g.coordinates] : g.coordinates).some(p => p.reduce((v, r) => v !== inRing(lon, lat, r), false));
const signed = r => r.reduce((s, [x, y], i) => { const [a, b] = r[(i + 1) % r.length]; return s + x * b - a * y; }, 0) / 2;
function cross(a, b, c, d) {   // where segments ab and cd cross: [position along ab, along cd, point], or null
  const rx = b[0] - a[0], ry = b[1] - a[1], sx = d[0] - c[0], sy = d[1] - c[1], den = rx * sy - ry * sx;
  if (!den) return null;
  const t = ((c[0] - a[0]) * sy - (c[1] - a[1]) * sx) / den, u = ((c[0] - a[0]) * ry - (c[1] - a[1]) * rx) / den;
  return t >= 0 && t < 1 && u >= 0 && u < 1 ? [t, u, [a[0] + t * rx, a[1] + t * ry]] : null;
}
// Cut one closed ring (lon/lat) along open lines that start and end outside the country: returns the pieces as rings.
// The ring's edges (run anticlockwise) and the stretches of each line inside it (both ways) form a graph; each piece is
// found by walking it, turning as far right as possible from the way just come.
function cut(ring, lines) {
  const r = ring.slice(0, -1); if (signed(r) < 0) r.reverse();
  const onEdge = r.map(() => []), chords = [];
  let n = 0;
  for (const line of lines) {
    const hits = [];
    for (let k = 0; k + 1 < line.length; k++) {
      const here = [];
      for (let i = 0; i < r.length; i++) { const h = cross(r[i], r[(i + 1) % r.length], line[k], line[k + 1]); if (h) here.push({ i, t: h[0], k, u: h[1], p: h[2] }); }
      hits.push(...here.sort((a, b) => a.u - b.u));
    }
    for (const h of hits) { h.id = 'x' + n++; onEdge[h.i].push(h); }
    for (let j = 0; j + 1 < hits.length; j++) {
      const a = hits[j], b = hits[j + 1], pts = [a.p, ...line.slice(a.k + 1, b.k + 1), b.p];
      const m = (pts.length - 1) >> 1, mid = [(pts[m][0] + pts[m + 1][0]) / 2, (pts[m][1] + pts[m + 1][1]) / 2];
      if (inRing(mid[0], mid[1], r)) chords.push([a.id, b.id, pts], [b.id, a.id, [...pts].reverse()]);
    }
  }
  if (!chords.length) return [ring];
  const nodes = r.flatMap((p, i) => [{ id: 'v' + i, p }, ...onEdge[i].sort((a, b) => a.t - b.t)]);
  const out = new Map(), add = (from, to, pts) => (out.get(from) || out.set(from, []).get(from)).push({ to, pts, used: false });
  nodes.forEach((a, i) => { const b = nodes[(i + 1) % nodes.length]; add(a.id, b.id, [a.p, b.p]); });
  for (const c of chords) add(...c);
  const dir = (a, b) => Math.atan2(b[1] - a[1], b[0] - a[0]), turn = 2 * Math.PI;
  const pieces = [];
  for (const list of out.values()) for (const first of list) {
    if (first.used) continue;
    const piece = [];
    for (let e = first; e && !e.used;) {
      e.used = true; piece.push(...e.pts.slice(0, -1));
      const end = e.pts.at(-1), back = dir(end, e.pts.at(-2));
      const angle = o => { const a = (back - dir(o.pts[0], o.pts[1]) + 2 * turn) % turn; return a < 1e-9 ? turn : a; };
      e = out.get(e.to).reduce((best, o) => (!best || angle(o) < angle(best) ? o : best), null);
    }
    if (piece.length >= 3) pieces.push([...piece, piece[0]]);
  }
  return pieces;
}
// a point just inside an anticlockwise ring: left of the middle of its longest edge
function inside(ring) {
  let best = 0, L = -1;
  for (let i = 0; i + 1 < ring.length; i++) { const d = Math.hypot(ring[i + 1][0] - ring[i][0], ring[i + 1][1] - ring[i][1]); if (d > L) { L = d; best = i; } }
  const [a, b] = ring[best], [c, d] = ring[best + 1], e = Math.min(1e-6, L / 100);
  return [(a + c) / 2 - (d - b) / L * e, (b + d) / 2 + (c - a) / L * e];
}
// Svenska kraftnät's three border lines, north to south, each as one line running west to east (the southern one comes in
// several parts with gaps of a few hundred metres, joined straight; its tiny closed loops are dropped)
function borderLines(fc) {
  const lines = fc.features.map(f => {
    const parts = (f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates).filter(p => p.length >= 20)
      .map(p => (p[0][0] <= p.at(-1)[0] ? p : [...p].reverse()));
    const mean = (p, i) => p.reduce((s, q) => s + q[i], 0) / p.length;
    return parts.sort((a, b) => mean(a, 0) - mean(b, 0)).flat();
  });
  const lat = l => l.reduce((s, q) => s + q[1], 0) / l.length;
  if (lines.length !== 3) throw new Error(`expected three bidding-zone borders, got ${lines.length}`);
  return lines.sort((a, b) => lat(b) - lat(a));
}

function csv(text) {   // RFC 4180: quoted fields may hold commas and doubled quotes
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c !== '"') f += c; else if (text[i + 1] === '"') { f += c; i++; } else q = false; }
    else if (c === '"') q = true; else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n') { row.push(f.replace(/\r$/, '')); rows.push(row); row = []; f = ''; } else f += c;
  }
  const head = rows.shift();
  return rows.map(r => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}
const km = (a, b, c, d) => Math.hypot((a - c) * 111, (b - d) * 111 * Math.cos(a * Math.PI / 180));
const norm = s => (s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/vindkraftpark|vindpark|kraftverk|[^a-z0-9]/g, '');
const r1 = v => Math.round(v * 10) / 10;

async function main() {
  const nuts = await cached(path.join(ROOT, 'inputs', 'eu', 'NUTS_RG_01M_2024_4326_LEVL_3.geojson'), () => fetchJson(GISCO));
  const borders = await cached(path.join(IN, 'zone_line.geojson'), () => features(`${SVK}/0`, '*'));
  const areas = await cached(path.join(IN, 'natomraden_full.geojson'), () => features(`${SVK}/3`, 'Natomrade,Elomrade'));
  const turbines = await cached(path.join(IN, 'wind_turbines.geojson'), () => features(WIND, 'VERKID,OMRID,PROJNAMN,MAXEFFEKT,EL_NAMN'));
  const peaks = await cached(path.join(IN, 'hydro_peaks.json'), hydroPeaks);

  // ---- zones: the country's outline cut along the three borders
  const counties = nuts.features.filter(f => f.properties.CNTR_CODE === 'SE');
  if (counties.length !== 21) throw new Error(`expected 21 counties, got ${counties.length}`);
  const lines3 = borderLines(borders);
  const north = lines3.map(l => [...l, [40, l.at(-1)[1]], [40, 80], [-10, 80], [-10, l[0][1]]]);   // all that lies north of each border
  const zoneByBorder = (lon, lat) => { const i = north.findIndex(p => inRing(lon, lat, p)); return '_SE' + (i < 0 ? 4 : i + 1); };
  const pieces = Object.fromEntries(Object.keys(ZONES).map(z => [z, []]));
  for (const [ring] of dissolve(counties.map(f => f.geometry)).coordinates)
    for (const p of cut(ring, lines3)) { const a = signed(p.slice(0, -1)) < 0 ? [...p].reverse() : p; pieces[zoneByBorder(...inside(a))].push([a]); }
  const zones = {}, bb = [Infinity, Infinity, -Infinity, -Infinity], km2 = {};
  for (const [z, [name, slug]] of Object.entries(ZONES)) {
    const rings = geoRings({ type: 'MultiPolygon', coordinates: pieces[z] }, { tol: 1.0, minArea: 5 }), [cx, cy] = labelPoint(rings);
    for (const r of rings) for (const [x, y] of r) { bb[0] = Math.min(bb[0], x); bb[1] = Math.min(bb[1], y); bb[2] = Math.max(bb[2], x); bb[3] = Math.max(bb[3], y); }
    km2[z] = Math.round(rings.reduce((s, r) => s + area(r), 0) / 1000);
    zones[z] = { name, d: pathOf(rings), cx, cy, slug };
  }
  // a station's zone: Svenska kraftnät's grid areas, otherwise (offshore, a gap between areas) the side of the borders
  let byBorder = 0;
  const zoneAt = (lat, lon) => {
    const found = new Set(areas.features.filter(f => inGeom(lon, lat, f.geometry)).map(f => '_' + f.properties.Elomrade));
    if (found.size === 1) return [...found][0];
    byBorder++; return zoneByBorder(lon, lat);
  };

  const cap = Object.fromEntries(Object.keys(ZONES).map(z => [z, { Hydro: 0, Wind: 0 }]));
  const units = [];

  // ---- hydro and nuclear: JRC plants
  const jrcRows = csv(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8')).filter(r => r.country === 'Sweden' && r.status_g === 'COMMISSIONED');
  const jrc = [...new Map(jrcRows.map(r => [r.eic_p, r])).values()];
  for (const r of jrc.sort((a, b) => b.capacity_p - a.capacity_p)) {
    const fuel = /^Hydro/.test(r.type_g) ? 'Hydro' : r.type_g === 'Nuclear' ? 'Nuclear' : null;
    if (!fuel || CLOSED.test(r.name_p)) continue;
    const [lat, lon] = FIX[r.name_p] || [+r.lat, +r.lon], z = zoneAt(lat, lon);
    units.push([r.eic_p, ...ll(lat, lon), z, fuel, r.name_p.replace(' block ', ' ').replace(' og ', ' och '), +r.capacity_p]);
  }

  // ---- wind: every turbine counts towards capacity; farms (register areas) over 100 MW are drawn
  const areaName = Object.fromEntries(Object.entries(ZONES).map(([z, v]) => [v[3], z]));
  const farms = new Map(); let unzoned = 0;
  for (const f of new Map(turbines.features.map(f => [f.properties.VERKID, f])).values()) {
    const p = f.properties, mw = p.MAXEFFEKT, [lon, lat] = f.geometry.coordinates;
    if (!(mw > 0)) continue;
    let z = areaName[(p.EL_NAMN || '').trim()]; if (!z) { z = zoneAt(lat, lon); unzoned++; }
    cap[z].Wind += mw;
    const w = farms.get(p.OMRID) || farms.set(p.OMRID, { name: (p.PROJNAMN || p.OMRID).trim(), mw: 0, lat: 0, lon: 0, zones: {} }).get(p.OMRID);
    w.mw += mw; w.lat += lat * mw; w.lon += lon * mw; w.zones[z] = (w.zones[z] || 0) + mw;
  }
  const usedEic = new Set(); let drawnFarms = 0;
  for (const [id, w] of [...farms].sort((a, b) => b[1].mw - a[1].mw)) {
    if (w.mw <= 100) continue;
    const lat = w.lat / w.mw, lon = w.lon / w.mw, z = Object.entries(w.zones).sort((a, b) => b[1] - a[1])[0][0];
    // the JRC's EIC code only where name, place and size all agree
    const match = jrc.filter(r => /^Wind/.test(r.type_g) && !usedEic.has(r.eic_p) && norm(r.name_p) === norm(w.name) && km(lat, lon, +r.lat, +r.lon) < 15 && Math.abs(r.capacity_p / w.mw - 1) < 0.25);
    const eic = match.length === 1 ? match[0].eic_p : null; if (eic) usedEic.add(eic);
    units.push([eic || `SE-W${id}`, ...ll(lat, lon), z, 'Wind', /vind|wind|park/i.test(w.name) ? w.name : `${w.name} wind farm`, r1(w.mw)]);
    drawnFarms++;
  }
  const lg = jrc.find(r => r.name_p === LILLGRUND.jrc);
  if (!lg) throw new Error('JRC plant missing: Lillgrund');
  if (!turbines.features.some(f => km(+lg.lat, +lg.lon, f.geometry.coordinates[1], f.geometry.coordinates[0]) < 4)) {
    const z = zoneByBorder(+lg.lon, +lg.lat), [la, lo, name] = LILLGRUND.land;
    units.push([lg.eic_p, ...ll(+lg.lat, +lg.lon), z, 'Wind', 'Lillgrund (offshore)', +lg.capacity_p, ...ll(la, lo), name]);
    cap[z].Wind += +lg.capacity_p; drawnFarms++;
  }

  // ---- capacity
  const drawn = (z, f) => units.filter(u => u[3] === z && u[4] === f).reduce((s, u) => s + u[6], 0);
  for (const z of Object.keys(ZONES)) {
    cap[z].Hydro = Math.max(peaks.mw[z], drawn(z, 'Hydro'));
    if (drawn(z, 'Nuclear')) cap[z].Nuclear = drawn(z, 'Nuclear');
    for (const k in cap[z]) cap[z][k] = r1(cap[z][k]);
  }

  const lines = LINES.map(([zone, to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone, to, label, share, x1, y1, x2, y2 }; });
  const geo = { cc: 'se', name: 'Sweden', view: [Math.floor(bb[0]), Math.floor(bb[1]), Math.ceil(bb[2]), Math.ceil(bb[3])], zones, links: LINKS, units, cap, lines };
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-se.json'), JSON.stringify(geo));

  console.log(`Sweden: ${Object.keys(zones).length} zones, ${units.length} stations (${drawnFarms} wind farms), ${lines.length} lines; ${unzoned} turbines without a bidding area, ${byBorder} points zoned by the border lines`);
  console.log(`  hydro capacity: highest metered quarter-hour ${peaks.start} to ${peaks.end} (eSett)`);
  for (const z of Object.keys(ZONES))
    console.log(`  ${z}: ${km2[z]} thousand km²; drawn hydro ${Math.round(drawn(z, 'Hydro'))} of ${Math.round(cap[z].Hydro)} MW, wind ${Math.round(drawn(z, 'Wind'))} of ${Math.round(cap[z].Wind)} MW, nuclear ${Math.round(drawn(z, 'Nuclear'))} MW`);
}
main().catch(e => { console.error(e); process.exitCode = 1; });
