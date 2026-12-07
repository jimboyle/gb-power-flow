// Writes data/geo-sk.json: Slovakia's outline (one zone), its larger power stations, installed capacity by fuel, and the
// border lines (docs/COUNTRY.md).
//   node scripts/build_sk.mjs
// Sources (the download is cached in inputs/sk; delete the file there to fetch it again):
//   Outline       Eurostat GISCO country outline (inputs/eu/countries.geojson; (c) EuroGeographics)
//   Stations      JRC Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0), then the hand table
//                 below for what it lacks
//   Capacity      Eurostat nrg_inf_epc, net maximum electrical capacity at the end of the latest year (CC BY 4.0), plus
//                 Mochovce 4, connected after that year
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function cached(file, url) {
  const f = path.join(ROOT, file);
  if (fs.existsSync(f)) return fs.readFileSync(f);
  const r = await fetch(url, { headers: { 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const b = Buffer.from(await r.arrayBuffer());
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, b);
  return b;
}

// ---------- JRC plants drawn, by JRC plant name -> the map's name. Pumped storage counts as Hydro, as for Czechia and
// Poland. Left out although JRC (2019) calls them commissioned: Nováky (lignite, stopped December 2023, IEA policy
// database) and Vojany (hard coal, stopped March 2024, announcement by its co-owner EPH).
const NAMES = {
  'Bohunice': 'Bohunice', 'Mochovce': 'Mochovce', 'Čierny Váh': 'Čierny Váh (pumped storage)', 'Gabčíkovo': 'Gabčíkovo',
  'Liptovská Mara': 'Liptovská Mara', 'E.ON Elektrárne': 'Malženice CCGT', 'PPC Investments': 'Bratislava CCGT',
};
const CLOSED = ['Nováky', 'Vojany'];
const FUEL = { 'Nuclear': 'Nuclear', 'Fossil Gas': 'Gas', 'Hydro Pumped Storage': 'Hydro', 'Hydro Run-of-river and poundage': 'Hydro', 'Hydro Water Reservoir': 'Hydro' };
// stations JRC lacks: [name, fuel, MW, lat, lon]
const MOCHOVCE = [48.262, 18.459];   // JRC's position for units 1 and 2
const MOCHOVCE4 = 471;
const HAND = [
  // capacity: Slovenské elektrárne (the owner), press release on unit 4's first connection, 15 October 2026,
  // https://www.seas.sk/en/press-releases/mochovce-unit-4-starts-supplying-electricity-to-the-grid/ ; unit 3 is its twin
  ['Mochovce 3', 'Nuclear', 471, ...MOCHOVCE],
  ['Mochovce 4 (starting up)', 'Nuclear', MOCHOVCE4, ...MOCHOVCE],
  // every row below: the author's knowledge of the station and the town it stands by; capacities and positions approximate
  ['Mikšová (Váh)', 'Hydro', 94, 49.200, 18.500],
  ['Žilina dam (Váh)', 'Hydro', 72, 49.213, 18.780],
  ['Nosice (Váh)', 'Hydro', 68, 49.104, 18.330],
  ['Ružín (pumped storage)', 'Hydro', 60, 48.850, 21.080],
  ['Považská Bystrica (Váh)', 'Hydro', 55, 49.140, 18.440],
  ['Kráľová (Váh)', 'Hydro', 45, 48.205, 17.800],
  ['Madunice (Váh)', 'Hydro', 43, 48.470, 17.780],
  ['Košice steelworks power plant', 'Coal', 170, 48.620, 21.190],
  ['Košice heating plant (TEKO)', 'Gas', 120, 48.690, 21.290],
  ['Levice CCGT', 'Gas', 80, 48.220, 18.570],
];

// ENTSO-E generating unit EIC -> the station it belongs to, where the station does not carry the unit's own code (JRC has
// no codes for Mochovce 3 and 4, whose units ENTSO-E names TG31, TG32, TG41 and TG42). Unmatched: Nováky TG1 to TG3 and
// Vojany TG5 and TG6, closed stations still listed at 0 MW.
const UNITS = { '24WG--EMOG31---P': 'Mochovce 3', '24WG--EMOG32---K': 'Mochovce 3', '24WG--EMOG41---J': 'Mochovce 4 (starting up)', '24WG--EMOG42---E': 'Mochovce 4 (starting up)' };

function jrcRows() {
  const lines = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Slovakia' && r.status_g === 'COMMISSIONED');
}

async function main() {
  // ---------- outline
  const world = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'countries.geojson'), 'utf8'));
  const shape = world.features.find(f => f.properties.CNTR_ID === 'SK').geometry;
  const rings = geoRings(shape, { tol: 0.8, minArea: 5 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(v => Math.round(v));

  // ---------- stations of 10 MW or more, one entry per generating unit
  const units = [];
  let nameless = 0;
  const id = () => `SK-${++nameless}`;
  for (const r of jrcRows()) {
    if (CLOSED.includes(r.name_p) || !(+r.capacity_g >= 10)) continue;
    const name = NAMES[r.name_p], fuel = FUEL[r.type_g];
    if (!name || !fuel) throw new Error(`unexpected JRC plant ${r.name_p} (${r.type_g})`);
    const part = /\bT?G(\d+)$/.exec(r.name_g)?.[1];   // plants JRC gives no unit code for are one entry
    units.push([r.eic_g || id(), ...ll(+r.lat, +r.lon), '_SK', fuel, part ? `${name} ${part}` : name, Math.round(+r.capacity_g * 10) / 10]);
  }
  const fromJrc = units.length;
  for (const [name, fuel, mw, lat, lon] of HAND) units.push([id(), ...ll(lat, lon), '_SK', fuel, name, mw]);
  units.sort((a, b) => a[5].localeCompare(b[5], 'en'));
  if (new Set(units.map(u => u[0])).size !== units.length) throw new Error('duplicate station ids');

  // ---------- installed capacity by fuel, MW
  const j = JSON.parse(await cached('inputs/sk/eurostat-capacity.json',
    'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/nrg_inf_epc?geo=SK&unit=MW&plant_tec=CAP_NET_ELC&operator=TOTAL&lastTimePeriod=1&format=JSON'));
  const index = j.dimension.siec.category.index, year = Object.keys(j.dimension.time.category.index)[0];
  const stride = j.size.slice(j.id.indexOf('siec') + 1).reduce((a, b) => a * b, 1);
  const es = code => { if (!(code in index)) throw new Error('Eurostat has no ' + code); return j.value[index[code] * stride] || 0; };
  if (+year >= 2026) throw new Error(`Eurostat now reports ${year}: check whether it already includes Mochovce 4`);
  // Eurostat splits combustible plant into single fuels and combinations; a combination with gas counts as gas here, and
  // the solid-and-liquid one as coal. This grouping is a choice made here, not Eurostat's. Hydro includes pumped storage.
  const cap = {
    Nuclear: es('N9000') + MOCHOVCE4, Hydro: es('RA100'), Wind: es('RA300'), Solar: es('RA420'),
    Gas: es('G3000') + es('LF_G3000') + es('SF_G3000') + es('SF_LF_G3000'),
    Coal: es('C0000') + es('SF_LF'), Oil: es('O4000'), Biomass: es('R5000_W6000'), Other: es('X9900'),
  };
  for (const f in cap) cap[f] = Math.round(cap[f]);

  // ---------- border lines: [to, label, share, own substation lat/lon, far substation lat/lon]. Substation positions are
  // approximate, from the author's knowledge; shares are indicative. The map keeps Czechia's, Hungary's and Poland's
  // lists for those borders (they come first alphabetically); the ends here match theirs. No line to Austria is in
  // service, so none is listed.
  const B = [
    ['_CZ', 'Stupava – Sokolnice 400 kV', 0.25, 48.290, 17.030, 49.110, 16.730],
    ['_CZ', 'Križovany – Sokolnice 400 kV', 0.25, 48.460, 17.690, 49.110, 16.730],
    ['_CZ', 'Varín – Nošovice 400 kV', 0.3, 49.200, 18.880, 49.665, 18.430],
    ['_CZ', 'Senica – Sokolnice 220 kV', 0.1, 48.680, 17.370, 49.110, 16.730],
    ['_CZ', 'Považská Bystrica – Liskovec 220 kV', 0.1, 49.120, 18.450, 49.700, 18.340],
    ['_PL', 'Lemešany – Krosno Iskrzynia 400 kV', 1, 48.860, 21.270, 49.700, 21.840],
    ['_HU', 'Gabčíkovo – Győr / Gönyű', 0.45, 47.880, 17.540, 47.735, 17.790],
    ['_HU', 'Levice – Göd', 0.35, 48.215, 18.600, 47.690, 19.130],
    ['_HU', 'Rimavská Sobota – Sajóivánka', 0.2, 48.380, 20.020, 48.270, 20.580],
    ['UA', 'Veľké Kapušany – Mukacheve 400 kV', 1, 48.550, 22.080, 48.440, 22.720],
  ];
  const lines = B.map(([to, label, share, a, b, c, e]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, e); return { zone: '_SK', to, label, share, x1, y1, x2, y2 }; });

  const entsoe = Object.fromEntries(Object.entries(UNITS).map(([unit, name]) => [unit, units.find(u => u[5] === name)[0]]));
  const geo = { cc: 'sk', name: 'Slovakia', view, zones: { _SK: { name: 'Slovakia', d: pathOf(rings), cx, cy, slug: 'slovakia' } }, units, cap: { _SK: cap }, lines, entsoe };
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-sk.json'), JSON.stringify(geo));

  console.log(`Slovakia: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`${units.length} units drawn (${Math.round(units.reduce((s, u) => s + u[6], 0))} MW), ${fromJrc} from JRC, ${HAND.length} by hand`);
  console.log(`Installed MW (Eurostat ${year}, plus ${MOCHOVCE4} MW of Mochovce 4):`, Object.entries(cap).map(([f, v]) => `${f} ${v}`).join(', '));
  console.log(`Border lines: ${lines.length}`);
}
main().catch(e => { console.error(e); process.exit(1); });
