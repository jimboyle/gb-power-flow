// Writes data/geo-at.json (docs/COUNTRY.md): Austria's outline (one zone), power stations of 50 MW or more, installed
// capacity by fuel, and the border lines.
//   node scripts/build_at.mjs
// Sources (the capacity download is cached in inputs/at; delete it to fetch it again):
//   Outline    Eurostat GISCO, countries 2020, 1:10 million (inputs/eu/countries.geojson; (c) EuroGeographics)
//   Stations   EU Joint Research Centre, Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0),
//              then the hand table below. Austria's national register (E-Control, anlagenregister.at) cannot be used: it
//              lists only postcode, town, technology and capacity, with no plant names or coordinates.
//   Capacity   Eurostat nrg_inf_epc, net maximum electrical capacity at the end of the latest year (CC BY 4.0)
//   Unit codes ENTSO-E Transparency Platform, actual generation per unit (16.1.A): the table UNITS below says which of
//              its generating units make up which station here, for the metered output in server/at.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EUROSTAT = 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/nrg_inf_epc?geo=AT&unit=MW&plant_tec=CAP_NET_ELC&operator=TOTAL&lastTimePeriod=1&format=JSON';
const MIN_MW = 50;

async function cached(file, url) {
  const f = path.join(ROOT, file);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const r = await fetch(url, { headers: { 'User-Agent': 'power-flow map build' }, signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const j = await r.json();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(j));
  return j;
}

// ---------- ENTSO-E generating unit EIC -> the station it belongs to (by the station's name here). Matched on the unit
// names ENTSO-E gives and JRC's unit codes. A station is listed only where the published units are most of it.
// Left unmatched: "Gerlos TU 5" (one of Gerlos's five sets, the others being too small to be published), and Theiß M3 and
// M5 (the station's combined-cycle block is not published). Vorarlberg's Kopswerk II, Obervermunt II and Rodund II are in
// the German control area TransnetBW, so Austria's figures leave them out.
const UNITS = {
  '14W-BLOCK07-L--J': 'voestalpine KW Linz', '14W-GEN-DO3----F': 'KW Donaustadt', '14W-WML-M1-----G': 'FHKW Mellach',
  '14W-WGM1-M1----5': 'GDK-Mellach', '14W-WGM2-M1----X': 'GDK-Mellach', '14WENERGIEAGWT4S': 'Kraftwerk Timelkam GUD',
  '14W-GEN-LAU----Z': 'KW Leopoldau', '14WGEN-SIM1DT--C': 'KW Simmering', '14WGEN-SIM1GT41F': 'KW Simmering',
  '14WGEN-SIM1GT42D': 'KW Simmering', '14WGEN-SIM3DT--0': 'KW Simmering',
  '14W-TZHKWTU11--K': 'Häusling', '14W-TZHKWTU12--G': 'Häusling', '14W-TKPKWTU1---2': 'Limberg II', '14W-TKPKWTU2---Y': 'Limberg II',
  '14WTK3KWTU1----D': 'Limberg III', '14WTK3KWTU2----7': 'Limberg III',
  '14W-DMHKWTU1---U': 'Malta-Hauptstufe', '14W-DMHKWTU2---P': 'Malta-Hauptstufe', '14W-DMHKWTU3---K': 'Malta-Hauptstufe', '14W-DMHKWTU4---F': 'Malta-Hauptstufe',
  '14W-DRPKWTU1---6': 'Reisseck 2', '14W-DRPKWTU2---1': 'Reisseck 2',
};

// ---------- stations the JRC database lacks (too new, or simply missing): [name, fuel, MW, lat, lon, source]
// No official list with coordinates was found, so every row is from the author's knowledge of the named operator's plant:
// capacities are rounded nameplate figures and positions are approximate (a few km). None was checked online.
const K = who => `author's knowledge of ${who}'s plant; approximate, not checked online`;
const HAND = [
  // illwerke vkw, Vorarlberg: pumped storage and storage
  ['Kopswerk II', 'Hydro', 525, 46.968, 10.040, K('illwerke vkw')],
  ['Kopswerk I', 'Hydro', 247, 46.972, 10.062, K('illwerke vkw')],
  ['Obervermuntwerk II', 'Hydro', 360, 46.925, 10.085, K('illwerke vkw')],
  ['Vermuntwerk', 'Hydro', 156, 46.962, 10.070, K('illwerke vkw')],
  ['Lünerseewerk', 'Hydro', 280, 47.075, 9.880, K('illwerke vkw')],
  ['Rodundwerk I', 'Hydro', 198, 47.092, 9.872, K('illwerke vkw')],
  ['Rodundwerk II', 'Hydro', 295, 47.097, 9.866, K('illwerke vkw')],
  ['Walgauwerk', 'Hydro', 86, 47.195, 9.690, K('illwerke vkw')],
  ['Langenegg', 'Hydro', 74, 47.470, 9.890, K('illwerke vkw')],
  // TIWAG, Tyrol
  ['Silz', 'Hydro', 500, 47.268, 10.935, K('TIWAG')],
  ['Kühtai', 'Hydro', 289, 47.213, 11.020, K('TIWAG')],
  ['Kaunertal (Prutz)', 'Hydro', 392, 47.080, 10.660, K('TIWAG')],
  ['Imst', 'Hydro', 89, 47.225, 10.745, K('TIWAG')],
  ['Gemeinschaftskraftwerk Inn', 'Hydro', 89, 47.095, 10.655, K('TIWAG/GKI')],
  ['Amlach', 'Hydro', 60, 46.815, 12.760, K('TIWAG')],
  // VERBUND: Kaprun's newest pumped storage (2025), and the Drau chain in Carinthia
  ['Limberg III', 'Hydro', 480, 47.195, 12.718, K('VERBUND')],
  ['Rosegg-St. Jakob', 'Hydro', 80, 46.580, 14.010, K('VERBUND')],
  ['Feistritz-Ludmannsdorf', 'Hydro', 88, 46.545, 14.170, K('VERBUND')],
  ['Ferlach-Maria Rain', 'Hydro', 75, 46.545, 14.310, K('VERBUND')],
  ['Annabrücke', 'Hydro', 90, 46.565, 14.480, K('VERBUND')],
  ['Edling', 'Hydro', 87, 46.620, 14.610, K('VERBUND')],
  ['Schwabegg', 'Hydro', 79, 46.655, 14.930, K('VERBUND')],
  // the Danube station on the German border: only Austria's half of its 132 MW. (The shared Inn stations are under
  // 50 MW a side.)
  ['Jochenstein (Austrian half)', 'Hydro', 66, 48.515, 13.705, K('Donaukraftwerk Jochenstein')],
];

// ---------- border lines: [to, label, share, own substation lat, lon, far substation lat, lon]. Substations and shares are
// from the author's knowledge of the transmission grid (APG and its neighbours); positions approximate, shares indicative.
// ENTSO-E publishes one measured flow per country, which the map shares between that country's lines.
const LINES = [
  ['DE', 'St. Peter – Bavaria (Pirach, Pleinting)', 0.55, 48.250, 13.080, 48.175, 12.760],
  ['DE', 'Westtirol – Leupolz', 0.2, 47.235, 10.860, 47.760, 10.330],
  ['DE', 'Bürs – Obermooweiler', 0.25, 47.150, 9.800, 47.720, 9.860],
  ['CZ', 'Dürnrohr – Slavětice', 0.65, 48.325, 15.915, 49.100, 16.120],
  ['CZ', 'Bisamberg – Sokolnice', 0.35, 48.325, 16.385, 49.115, 16.730],
  ['HU', 'Wien Südost – Győr', 0.4, 48.130, 16.470, 47.690, 17.670],
  ['HU', 'Zurndorf – Szombathely', 0.6, 47.975, 17.000, 47.245, 16.650],
  ['SI', 'Kainachtal – Maribor', 0.7, 46.980, 15.430, 46.530, 15.670],
  ['SI', 'Obersielach – Podlog', 0.3, 46.650, 14.620, 46.250, 15.130],
  ['IT', 'Lienz – Soverzene', 0.7, 46.830, 12.800, 46.195, 12.300],
  ['IT', 'Arnoldstein – Tarvisio', 0.3, 46.550, 13.700, 46.500, 13.580],
  ['CH', 'Westtirol – Pradella', 0.6, 47.235, 10.860, 46.805, 10.340],
  ['CH', 'Vorarlberg – St. Gallen (Meiningen – Winkeln)', 0.4, 47.300, 9.575, 47.405, 9.320],
];

const JRC_FUEL = t => (/^Hydro/.test(t) ? 'Hydro' : t === 'Fossil Gas' ? 'Gas' : t === 'Fossil Oil' ? 'Oil' : /coal/i.test(t) ? 'Coal' : 'Other');
function jrcPlants() {
  const lines = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  const rows = lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Austria');
  const plants = new Map();
  for (const r of rows) (plants.get(r.eic_p) || plants.set(r.eic_p, []).get(r.eic_p)).push(r);
  return [...plants.values()];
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
  const countries = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'countries.geojson'), 'utf8'));
  const outline = id => countries.features.find(f => f.properties.CNTR_ID === id).geometry, austria = outline('AT');
  const rings = geoRings(austria, { tol: 0.6, minArea: 3 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys)), Math.ceil(Math.max(...xs)), Math.ceil(Math.max(...ys))];

  // ---------- installed capacity by fuel, MW (Eurostat). It splits combustible plant into single fuels and combinations; a
  // combination with gas counts as gas here, and the solid-and-liquid one as coal. This grouping is a choice made here.
  const j = await cached('inputs/at/eurostat-capacity.json', EUROSTAT);
  const index = j.dimension.siec.category.index, year = Object.keys(j.dimension.time.category.index)[0];
  const stride = j.size.slice(j.id.indexOf('siec') + 1).reduce((a, b) => a * b, 1);
  const es = code => { if (!(code in index)) throw new Error('Eurostat has no ' + code); return j.value[index[code] * stride] || 0; };
  const cap = {
    Hydro: es('RA100'), Wind: es('RA300'), Solar: es('RA420'), Gas: es('G3000') + es('LF_G3000') + es('SF_G3000') + es('SF_LF_G3000'),
    Coal: es('C0000') + es('SF_LF'), Oil: es('O4000'), Biomass: es('R5000_W6000'), Other: es('X9900'),
  };
  for (const f in cap) if (!cap[f]) delete cap[f];
  if (!cap.Hydro || !cap.Gas) throw new Error('Eurostat installed capacity: no hydro or gas figure');

  // ---------- stations
  const units = [], dropped = [];
  const place = (id, name, fuel, mw, lat, lon) => {
    const out = kmOutside(lat, lon, austria);
    if (out > 3) throw new Error(`${name} is ${out.toFixed(1)} km outside Austria`);
    units.push([id, ...ll(lat, lon), '_AT', fuel, name, Math.round(mw * 10) / 10]);
  };
  for (const list of jrcPlants()) {
    const r = list[0], live = list.filter(u => u.status_g === 'COMMISSIONED');
    // JRC has Mellach's heating plant as coal; it now burns gas, which is how ENTSO-E lists it
    const fuel = r.name_p === 'FHKW Mellach' ? 'Gas' : JRC_FUEL(r.type_g);
    let mw = +r.capacity_p;
    // JRC counts Simmering's small biomass unit in the gas plant
    if (r.name_p === 'KW Simmering') mw = live.filter(u => !/Bio/.test(u.name_g)).reduce((s, u) => s + +u.capacity_g, 0);
    if (!live.length || !(mw >= MIN_MW)) { dropped.push(`${r.name_p} (${r.type_g}): ${mw} MW in JRC`); continue; }
    // every Austrian coal power station has closed since the 2019 database (the last, Mellach, in 2020)
    if (fuel === 'Coal') { dropped.push(`${r.name_p}: coal, since closed`); continue; }
    place(r.eic_p, r.name_p, fuel, mw, +r.lat, +r.lon);
  }
  const fromJrc = units.length;
  HAND.forEach(([name, fuel, mw, lat, lon], i) => place(`AT-${i + 1}`, name, fuel, mw, lat, lon));
  if (new Set(units.map(u => u[0])).size !== units.length) throw new Error('duplicate station ids');

  // a fuel whose drawn stations exceed APG's installed figure (JRC may still list plant since mothballed, or Eurostat may trail new plant): raise the figure
  const raised = [];
  for (const fuel of new Set(units.map(u => u[4]))) {
    const drawn = units.filter(u => u[4] === fuel).reduce((s, u) => s + u[6], 0);
    if (drawn > (cap[fuel] || 0)) { raised.push(`${fuel}: stations drawn ${Math.round(drawn)} MW, Eurostat installed ${Math.round(cap[fuel] || 0)} MW`); cap[fuel] = drawn; }
  }
  for (const f in cap) cap[f] = Math.round(cap[f]);

  const entsoe = Object.fromEntries(Object.entries(UNITS).map(([unit, name]) => {
    const station = units.find(u => u[5] === name);
    if (!station) throw new Error('no station ' + name + ' for ENTSO-E unit ' + unit);
    return [unit, station[0]];
  }));

  // ---------- border lines, checked against the outlines (3 km of slack: the outlines are 1:10 million)
  const lines = LINES.map(([to, label, share, a, b, c, d]) => {
    if (kmOutside(a, b, austria) > 3) throw new Error(`${label}: Austrian end is outside Austria`);
    if (kmOutside(c, d, outline(to)) > 3) throw new Error(`${label}: far end is outside ${to}`);
    const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d);
    return { zone: '_AT', to, label, share, x1, y1, x2, y2 };
  });

  const geo = { cc: 'at', name: 'Austria', view, zones: { _AT: { name: 'Austria', d: pathOf(rings), cx, cy, slug: 'austria' } }, links: [], units, cap: { _AT: cap }, lines,
    entsoe };   // ENTSO-E unit EIC -> station id, for server/at.mjs's metered output
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-at.json'), JSON.stringify(geo));

  console.log(`Austria: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`Stations of ${MIN_MW} MW or more: ${units.length} (${Math.round(units.reduce((s, u) => s + u[6], 0))} MW): ${fromJrc} from JRC, ${units.length - fromJrc} by hand`);
  for (const f of new Set(units.map(u => u[4]))) { const u = units.filter(u => u[4] === f); console.log(`  ${f}: ${u.length} stations, ${Math.round(u.reduce((s, x) => s + x[6], 0))} of ${cap[f]} MW installed`); }
  for (const d of dropped) console.log('  left out:', d);
  for (const r of raised) console.log('  installed figure raised to the drawn stations:', r);
  console.log(`Installed MW (Eurostat ${year}):`, Object.entries(cap).map(([f, v]) => `${f} ${v}`).join(', '));
  console.log(`Border lines: ${lines.length}; ENTSO-E units matched to stations: ${Object.keys(entsoe).length}`);
}
main().catch(e => { console.error(e); process.exit(1); });
