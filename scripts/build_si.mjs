// Writes data/geo-si.json: Slovenia's outline (one zone), its larger stations, installed capacity by fuel, and the
// border lines (docs/COUNTRY.md).
//   node scripts/build_si.mjs
// Sources (downloads are cached in inputs/si; delete a file there to fetch it again):
//   Outline       Eurostat GISCO, NUTS 2021 level 1, SI0 (inputs/eu/nuts1.geojson; (c) EuroGeographics)
//   Capacity      Eurostat nrg_inf_epc, net maximum electrical capacity, all producers, latest year. Free reuse with the
//                 source named (Eurostat copyright policy, CC BY 4.0)
//   Stations      JRC Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0), then the hand table
//                 below for stations it lacks
//   Unit codes    ENTSO-E Transparency Platform, actual generation per unit (16.1.A), for server/si.mjs's metered output
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EUROSTAT = 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/nrg_inf_epc?format=JSON&lang=en&geo=SI&unit=MW&operator=TOTAL&plant_tec=CAP_NET_ELC&lastTimePeriod=1';
// Eurostat's fuel codes -> the map's fuels (RA100, hydro, includes the 180 MW pumped station)
const CAP_FUEL = { N9000: 'Nuclear', C0000: 'Coal', G3000: 'Gas', RA100: 'Hydro', RA300: 'Wind', RA420: 'Solar', R5000_W6000: 'Biomass', X9900: 'Other' };

// ---------- stations JRC lacks (it lists only the larger plants): [name, fuel, MW, lat, lon]. Source of every row: the
// author's knowledge of the stations of DEM (Drava), SENG (Soča), SEL and HESS (Sava), Termoelektrarna Brestanica, TE
// Šoštanj and Energetika Ljubljana. Capacities are rounded and positions approximate (a few km); not checked against a
// register, as none with coordinates was found.
const HAND = [
  ['HE Dravograd', 'Hydro', 26, 46.587, 15.022], ['HE Vuzenica', 'Hydro', 56, 46.598, 15.160], ['HE Vuhred', 'Hydro', 72, 46.600, 15.243],
  ['HE Ožbalt', 'Hydro', 73, 46.585, 15.380], ['HE Fala', 'Hydro', 58, 46.550, 15.470], ['HE Mariborski otok', 'Hydro', 60, 46.567, 15.600],
  ['HE Moste', 'Hydro', 21, 46.405, 14.140], ['HE Mavčiče', 'Hydro', 38, 46.190, 14.403], ['HE Medvode', 'Hydro', 26, 46.143, 14.418],
  ['HE Vrhovo', 'Hydro', 34, 46.045, 15.205], ['HE Boštanj', 'Hydro', 33, 46.012, 15.285], ['HE Arto-Blanca', 'Hydro', 39, 45.990, 15.385],
  ['HE Krško', 'Hydro', 39, 45.965, 15.470], ['HE Brežice', 'Hydro', 47, 45.915, 15.575],
  ['HE Doblar', 'Hydro', 70, 46.147, 13.680], ['HE Plave', 'Hydro', 34, 46.042, 13.590], ['HE Solkan', 'Hydro', 32, 45.978, 13.655],
  ['TEB PB6–PB7', 'Gas', 106, 45.998, 15.480],
  ['TEŠ gas turbines', 'Gas', 84, 46.372, 15.053],
  ['TE-TOL gas units', 'Gas', 114, 46.058, 14.545],
];
// units in JRC that have closed since 2019 (author's knowledge): Trbovlje's lignite unit and Šoštanj unit 4
const CLOSED = /^(TET 4|TEŠ 4)$/;
const NAMES = { NEK: 'Krško nuclear (half is Croatia\'s)', TEB: 'TE Brestanica PB1–PB5', 'TEŠ': 'TE Šoštanj units 5 and 6', 'Energetika Ljubljana': 'TE-TOL Ljubljana', 'ČHE Avče': 'ČHE Avče (pumped storage)' };
// ---------- ENTSO-E generating unit EIC -> the station it belongs to, by JRC plant name. Where a station is one published
// unit it takes that unit's code as its id; the others are summed. All six units ENTSO-E lists are matched. Brestanica's
// blocks 4 and 5 are most of PB1–PB5 (the first three are too small to be published).
const ENTSOE_ONE = { NEK: '28W-G-000000041W', 'ČHE Avče': '28W-G-000000123U' };
const ENTSOE_MANY = { '28W-G-0000000130': 'TEB', '28W-G-000000014Z': 'TEB', '28W-G-000000055L': 'TEŠ', '28W-G-000000121Y': 'TEŠ' };
const JRC_FUEL = t => (/^Hydro/.test(t) ? 'Hydro' : t === 'Nuclear' ? 'Nuclear' : t === 'Fossil Gas' ? 'Gas' : /coal/i.test(t) ? 'Coal' : 'Other');

// ---------- border lines: [to, label, share, own substation lat, lon, far substation lat, lon]. Substations and shares are
// from the author's knowledge of the transmission grid (ELES and its neighbours); positions approximate, shares indicative.
// ELES publishes one measured flow per country, which the map shares between that country's lines.
const LINES = [
  ['IT', 'Divača – Redipuglia 400 kV', 0.75, 45.690, 13.965, 45.855, 13.490],
  ['IT', 'Divača – Padriciano 220 kV', 0.25, 45.680, 13.975, 45.660, 13.835],
  ['_AT', 'Maribor – Kainachtal', 0.7, 46.530, 15.670, 46.980, 15.430],
  ['_AT', 'Podlog – Obersielach', 0.3, 46.250, 15.130, 46.650, 14.620],
  ['_HR', 'Krško – Tumbri', 0.45, 45.935, 15.490, 45.755, 15.830],
  ['_HR', 'Divača – Melina', 0.25, 45.675, 13.995, 45.340, 14.540],
  ['_HR', 'Divača – Pehlin', 0.1, 45.665, 13.990, 45.365, 14.400],
  ['_HR', 'Cirkovce – Žerjavinec', 0.2, 46.395, 15.740, 45.890, 16.150],
  ['_HU', 'Cirkovce – Hévíz', 1, 46.400, 15.750, 46.790, 17.180],
];

async function cached(file, url) {
  const f = path.join(ROOT, file);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const j = await r.json();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(j));
  return j;
}

function jrcRows() {
  const lines = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Slovenia' && r.status_g === 'COMMISSIONED');
}

const inRing = (x, y, r) => { let inside = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [a, b] = r[i], [c, d] = r[j]; if ((b > y) !== (d > y) && x < (c - a) * (y - b) / (d - b) + a) inside = !inside; } return inside; };
const inGeom = (lat, lon, g) => (g.type === 'Polygon' ? [g.coordinates] : g.coordinates).some(p => p.reduce((v, r) => v !== inRing(lon, lat, r), false));
// distance from a point to a country's outline, km; 0 when inside it
function kmOutside(lat, lon, g) {
  if (inGeom(lat, lon, g)) return 0;
  const k = Math.cos(lat * Math.PI / 180) * 111.32;
  let best = Infinity;
  for (const p of g.type === 'Polygon' ? [g.coordinates] : g.coordinates) for (const r of p) for (let i = 1; i < r.length; i++) {
    const ax = (r[i - 1][0] - lon) * k, ay = (r[i - 1][1] - lat) * 111.2, dx = (r[i][0] - lon) * k - ax, dy = (r[i][1] - lat) * 111.2 - ay;
    const s = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(ax + s * dx, ay + s * dy));
  }
  return best;
}

async function main() {
  // ---------- outline
  const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts1.geojson'), 'utf8'));
  const slovenia = nuts.features.find(f => f.properties.NUTS_ID === 'SI0').geometry;
  const rings = geoRings(slovenia, { tol: 0.4, minArea: 2 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys)), Math.ceil(Math.max(...xs)), Math.ceil(Math.max(...ys))];

  // ---------- installed capacity by fuel, MW (Eurostat, JSON-stat: one value per fuel code)
  const es = await cached('inputs/si/eurostat-capacity.json', EUROSTAT), year = Object.keys(es.dimension.time.category.index)[0];
  const cap = {};
  for (const [code, fuel] of Object.entries(CAP_FUEL)) {
    const v = es.value[es.dimension.siec.category.index[code]];   // every other dimension has one value
    if (v > 0) cap[fuel] = Math.round(v);
  }
  if (!cap.Hydro || !cap.Nuclear || !cap.Coal) throw new Error('Eurostat capacity: no hydro, nuclear or coal figure');

  // ---------- stations: JRC's units grouped by plant, then the hand table
  const units = [];
  const place = (id, name, fuel, mw, lat, lon) => {
    const out = kmOutside(lat, lon, slovenia);
    if (out > 3) throw new Error(`${name} is ${out.toFixed(1)} km outside Slovenia`);
    units.push([id, ...ll(lat, lon), '_SI', fuel, name, Math.round(mw * 10) / 10]);
  };
  const plants = new Map(), entsoe = {};
  for (const r of jrcRows()) if (!CLOSED.test(r.name_g)) (plants.get(r.eic_p) || plants.set(r.eic_p, []).get(r.eic_p)).push(r);
  for (const [eic, list] of plants) {
    const r = list[0];
    const id = ENTSOE_ONE[r.name_p] || eic;
    for (const [unit, plant] of Object.entries(ENTSOE_MANY)) if (plant === r.name_p) entsoe[unit] = id;
    place(id, NAMES[r.name_p] || r.name_p, JRC_FUEL(r.type_g), list.reduce((s, u) => s + +u.capacity_g, 0), +r.lat, +r.lon);
  }
  const fromJrc = units.length;
  if (Object.keys(entsoe).length !== Object.keys(ENTSOE_MANY).length) throw new Error('an ENTSO-E unit has lost its station');
  HAND.forEach(([name, fuel, mw, lat, lon], i) => place(`SI-${i + 1}`, name, fuel, mw, lat, lon));
  if (new Set(units.map(u => u[0])).size !== units.length) throw new Error('duplicate station ids');
  for (const fuel of new Set(units.map(u => u[4]))) {
    const drawn = units.filter(u => u[4] === fuel).reduce((s, u) => s + u[6], 0);
    if (drawn > (cap[fuel] || 0) * 1.02) throw new Error(`${fuel}: stations drawn ${Math.round(drawn)} MW, Eurostat installed ${cap[fuel] || 0} MW`);
  }

  // ---------- border lines, checked against the outlines (3 km of slack: the outlines are 1:10 million or coarser)
  const countries = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'countries.geojson'), 'utf8'));
  const lines = LINES.map(([to, label, share, a, b, c, d]) => {
    const far = countries.features.find(f => f.properties.CNTR_ID === to.replace('_', '')).geometry;
    if (kmOutside(a, b, slovenia) > 3) throw new Error(`${label}: Slovenian end is outside Slovenia`);
    if (kmOutside(c, d, far) > 3) throw new Error(`${label}: far end is outside ${to}`);
    const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d);
    return { zone: '_SI', to, label, share, x1, y1, x2, y2 };
  });

  const geo = { cc: 'si', name: 'Slovenia', view, zones: { _SI: { name: 'Slovenia', d: pathOf(rings), cx, cy, slug: 'slovenia' } }, links: [], units, cap: { _SI: cap }, lines, entsoe };
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-si.json'), JSON.stringify(geo));

  console.log(`Slovenia: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`Stations: ${units.length} (${Math.round(units.reduce((s, u) => s + u[6], 0))} MW): ${fromJrc} from JRC, ${units.length - fromJrc} by hand`);
  for (const f of new Set(units.map(u => u[4]))) { const u = units.filter(u => u[4] === f); console.log(`  ${f}: ${u.length} stations, ${Math.round(u.reduce((s, x) => s + x[6], 0))} of ${cap[f]} MW installed`); }
  console.log(`Installed MW (Eurostat ${year}):`, Object.entries(cap).map(([f, v]) => `${f} ${v}`).join(', '));
  console.log(`Border lines: ${lines.length}`);
}
main().catch(e => { console.error(e); process.exit(1); });
