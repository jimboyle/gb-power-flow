// Writes data/geo-ee.json (docs/COUNTRY.md): Estonia's outline (one zone), the larger power stations, installed capacity
// by fuel and the border lines.
//   node scripts/build_ee.mjs
// Sources (downloads are cached, the outline in inputs/eu and capacity in inputs/ee; delete a file to fetch it again):
//   Outline     Eurostat GISCO, NUTS 2024 level 3, Estonia's five regions merged, 1:1 million, (c) EuroGeographics
//   Capacity    Eurostat, nrg_inf_epc (net maximum electrical capacity, latest year), CC BY 4.0
//   Stations    Estonia publishes no plant register that we found, so the table below is hand-made. Each row says where
//               its capacity and its position come from:
//                 JRC     EU Joint Research Centre, Open Power Plants Database 2019 (inputs/eu/jrc), CC BY 4.0
//                 Enefit  the owner's plant list, https://industry.enefit.com/en/elekter-ja-soojus, read December 2026
//                 OSM     OpenStreetMap, (c) OpenStreetMap contributors, ODbL; the element is named (w = way, r = relation),
//                         read through the Overpass API, December 2026
//                 ERR     Estonian Public Broadcasting, news.err.ee / err.ee
//   Lines       end points are approximate substation positions from the author's knowledge
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, dissolve } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GISCO = 'https://gisco-services.ec.europa.eu/distribution/v2/nuts/geojson/NUTS_RG_01M_2024_4326_LEVL_3.geojson';
const EUROSTAT = 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/nrg_inf_epc?format=JSON&geo=EE&unit=MW&plant_tec=CAP_NET_ELC&operator=PRR_MAIN&operator=PRR_AUTO&lastTimePeriod=1';

// ---------- stations: [name, fuel, MW, JRC plant name (position and EIC code) or [lat, lon], source of the row]
// Thermal plants carry the fuel "Other" whatever they burn, because the live figures give no split of thermal output.
// Kiisa is Elering's emergency reserve and does not run in the market, so it is "Gas" and takes no share of "Other".
const STATIONS = [
  ['Eesti power plant, Narva (oil shale)', 'Other', 700, 'Eesti Elektrijaam', 'MW Enefit; JRC'],
  ['Auvere power plant (oil shale and biomass)', 'Other', 270, 'Auvere kondensatsioonielektrijaam', 'MW Enefit; JRC'],
  ['Balti power plant, Narva (oil shale)', 'Other', 185, 'Balti Eleketrijaam', 'MW Enefit; JRC (its spelling)'],
  ['Iru waste-to-energy plant, Tallinn', 'Other', 17, 'IRU Elektrijaam', 'MW Enefit; JRC'],
  ['Enefit280 oil plant (retort gas)', 'Other', 20, [59.272, 27.892], 'MW Enefit; OSM w249129361'],
  ['Väo power plant, Tallinn (biomass CHP)', 'Other', 46.4, [59.437, 24.906], 'OSM w161216049'],
  ['Anne plant, Tartu (biomass and peat CHP)', 'Other', 25, [58.370, 26.791], 'OSM w266318354'],
  ['Pärnu power plant (biomass and peat CHP)', 'Other', 24, [58.400, 24.543], 'OSM w266309473'],
  ['Kiisa emergency reserve plant', 'Gas', 250, [59.244, 24.706], 'OSM w265791084 (JRC lists its two halves, 110 and 140 MW)'],
  ['Sopi-Tootsi wind farm', 'Wind', 255, [58.607, 24.740], 'OSM r18913815'],
  // 17 turbines have run since 2024 (ERR, https://www.err.ee/1610179372). The 60 MW is our estimate from that count at
  // about 3.5 MW each; OSM r14027032 and others give 90 to 102 MW for the larger planned park.
  ['Aidu wind farm', 'Wind', 60, [59.319, 27.130], 'MW estimated, see comment; OSM r14027032'],
  ['Aulepa wind farm', 'Wind', 48, [59.090, 23.605], 'OSM r14026759'],
  ['Paldiski wind farm', 'Wind', 45, [59.370, 24.079], 'OSM r14026100'],
  ['Narva ash field wind farm', 'Wind', 39, [59.342, 28.059], 'OSM r14026822'],
  ['Saarde wind farm', 'Wind', 39, [58.189, 25.183], 'OSM r17237834'],
  ['Viru-Nigula wind farm', 'Wind', 24, [59.436, 26.751], 'OSM r14026834'],
  ['Aseriaru wind farm', 'Wind', 24, [59.454, 26.825], 'OSM r14026839'],
  ['Purtse wind farm', 'Wind', 21, [59.396, 26.947], 'OSM r15865651'],
  ['Pakri wind farm', 'Wind', 18.4, [59.380, 24.057], 'OSM r14026101'],
  ['Tooma I wind farm', 'Wind', 16, [58.634, 23.526], 'OSM r14026786'],
  ['Mäli wind farm', 'Wind', 12, [58.445, 23.733], 'OSM r14026851'],
  ['Esivere I wind farm', 'Wind', 12, [58.622, 23.541], 'OSM r17237764'],
  ['Valja I wind farm', 'Wind', 10, [59.398, 26.942], 'OSM r17237819'],
  ['Kirikmäe solar park', 'Solar', 77.5, [58.699, 23.789], 'OSM w1320684547'],
];

// ---------- lines: [to, label, share of that neighbour's flow, Estonian end lat, lon, far end lat, lon]. Shares are
// indicative capacities (EstLink 1 358 MW, EstLink 2 650 MW). Estonia lists all its borders (ee comes before fi and lv).
// The lines to Russia have carried nothing since the Baltic grids left the Russian system in February 2025.
const LINES = [
  ['_FI', 'EstLink 1 (Harku – Espoo)', 0.36, 59.390, 24.560, 60.210, 24.550],
  ['_FI', 'EstLink 2 (Püssi – Anttila)', 0.64, 59.360, 27.040, 60.370, 25.590],
  ['_LV', 'Tartu – Valmiera', 0.3, 58.370, 26.750, 57.540, 25.430],
  ['_LV', 'Tsirguliina – Valmiera', 0.3, 57.840, 26.220, 57.540, 25.430],
  ['_LV', 'Kilingi-Nõmme – Riga', 0.4, 58.150, 24.970, 56.930, 24.280],
  ['RU', 'Narva – Kingisepp (disconnected 2025)', 0.4, 59.270, 27.900, 59.370, 28.610],
  ['RU', 'Tartu and Narva – Pskov (disconnected 2025)', 0.6, 58.370, 26.750, 57.820, 28.330],
];

async function cached(file, url) {
  const f = path.join(ROOT, file);
  if (!fs.existsSync(f)) {
    const r = await fetch(url, { headers: { 'User-Agent': 'power-flow-map-build/1.0' }, signal: AbortSignal.timeout(180000) });
    if (!r.ok) throw new Error(`${r.status} ${url}`);
    const body = Buffer.from(await r.arrayBuffer());
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f + '.part' + process.pid, body);   // then renamed: other builds share inputs/eu
    fs.renameSync(f + '.part' + process.pid, f);
  }
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

function csv(s) {
  const lines = s.split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v])));
}

// Eurostat's reply (JSON-stat) -> { year, MW by fuel code, the two producer types added }
function capacity(j) {
  const codes = j.id.map(d => Object.entries(j.dimension[d].category.index).sort((a, b) => a[1] - b[1]).map(e => e[0]));
  const out = {};
  for (const [k, v] of Object.entries(j.value)) {
    let i = +k; const c = {};
    for (let d = j.id.length - 1; d >= 0; d--) { c[j.id[d]] = codes[d][i % j.size[d]]; i = Math.floor(i / j.size[d]); }
    out[c.siec] = (out[c.siec] || 0) + v;
  }
  return { year: codes[j.id.indexOf('time')][0], mw: out };
}

async function main() {
  // ---------- outline
  const nuts = await cached('inputs/eu/NUTS_RG_01M_2024_4326_LEVL_3.geojson', GISCO);
  const regions = nuts.features.filter(f => f.properties.CNTR_CODE === 'EE').map(f => f.geometry);
  if (regions.length < 5) throw new Error('Estonian regions missing from the outline file');
  const rings = geoRings(dissolve(regions), { tol: 0.6, minArea: 4 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys)), Math.ceil(Math.max(...xs)), Math.ceil(Math.max(...ys))];

  // ---------- stations
  const jrc = new Map(csv(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8')).filter(r => r.country === 'Estonia').map(r => [r.name_p, r]));
  let n = 0;
  const units = STATIONS.map(([name, fuel, mw, place]) => {
    const j = typeof place === 'string' ? jrc.get(place) : null;
    if (typeof place === 'string' && !j) throw new Error('JRC plant missing: ' + place);
    const at = j ? [+j.lat, +j.lon] : place;
    return [j?.eic_p || `EE-${++n}`, ...ll(at[0], at[1]), '_EE', fuel, name, mw];
  });
  if (new Set(units.map(u => u[0])).size !== units.length) throw new Error('duplicate station ids');

  // ---------- installed capacity: Eurostat's combustible fuels are the map's "Other", less the Kiisa reserve ("Gas")
  const { year, mw } = capacity(await cached('inputs/ee/capacity.json', EUROSTAT));
  if (!(mw.CF > 0 && mw.RA300 > 0 && mw.RA420 > 0)) throw new Error('Eurostat capacity reply has changed');
  const reserve = units.filter(u => u[4] === 'Gas').reduce((s, u) => s + u[6], 0);
  const cap = { Other: Math.round(mw.CF - reserve), Gas: Math.round(reserve), Wind: Math.round(mw.RA300), Solar: Math.round(mw.RA420), Hydro: Math.round(mw.RA100 || 0) };

  const lines = LINES.map(([to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone: '_EE', to, label, share, x1, y1, x2, y2 }; });

  const geo = { cc: 'ee', name: 'Estonia', view, zones: { _EE: { name: 'Estonia', d: pathOf(rings), cx, cy, slug: 'estonia' } }, links: [], units, cap: { _EE: cap }, lines };
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-ee.json'), JSON.stringify(geo));

  console.log(`Estonia: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`Stations: ${units.length} drawn, ${units.filter(u => !u[0].startsWith('EE-')).length} with an EIC code (JRC)`);
  for (const f in cap) console.log(`  ${f.padEnd(6)} installed ${String(cap[f]).padStart(5)} MW (Eurostat ${year}), drawn ${String(Math.round(units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0))).padStart(5)} MW`);
  console.log(`Border lines: ${lines.length}`);
}
main().catch(e => { console.error(e); process.exitCode = 1; });
