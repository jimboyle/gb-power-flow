// Writes data/geo-lv.json: Latvia's outline (one zone), its large power stations, installed capacity by fuel and the
// border lines (docs/COUNTRY.md).
//   node scripts/build_lv.mjs
// Sources (downloads are cached in inputs/lv; delete a file there to fetch it again):
//   Outline    Eurostat GISCO, NUTS 2024 level 2, region LV00 (inputs/eu/nuts2_2024.geojson; (c) EuroGeographics)
//   Stations   JRC Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0): the three Daugava
//              hydro stations and Riga's two gas CHP plants. Newer stations: the hand table below. No Latvian plant
//              register with positions was found.
//   Capacity   Eurostat nrg_inf_epc, net maximum electrical capacity (reuse allowed with credit, CC BY 4.0), latest year,
//              plus the large wind and solar parks that started after that year (hand table)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EUROSTAT = 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/nrg_inf_epc?geo=LV&unit=MW&plant_tec=CAP_NET_ELC&operator=TOTAL&lastTimePeriod=1&format=JSON&lang=EN';
const SIEC = { RA100: 'Hydro', RA300: 'Wind', RA420: 'Solar', G3000: 'Gas', R5000_W6000: 'Biomass', O4000: 'Oil' };

async function cached(file, url) {
  const f = path.join(ROOT, file);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const r = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const j = await r.json();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(j));
  return j;
}

// ---------- JRC stations: [plant EIC, name, fuel, [lat, lon] where JRC's position is wrong]
const JRC = [
  ['43W-PLAV-HPP---J', 'Pļaviņas HPP', 'Hydro'],
  // JRC puts Riga HPP in central Riga; the dam is at Salaspils (position from the author's knowledge, approximate)
  ['43W-RIG-HPP----1', 'Riga HPP', 'Hydro', [56.852, 24.272]],
  ['43W-KEG-HPP----I', 'Ķegums HPP', 'Hydro'],
  ['43W-RTEC-2-1---C', 'Riga TEC-2, block 1', 'Gas'],
  ['43W-RTEC-2-2---7', 'Riga TEC-2, block 2', 'Gas'],
  ['43W-RTEC-1-----T', 'Riga TEC-1', 'Gas'],
];

// ---------- stations JRC lacks. Not a complete list: only those whose size and operation a named source gives.
// Every position is from the author's knowledge of the named parish, bog or town, approximate (several km).
// added: started after Eurostat's capacity year, so its capacity is added to the national total.
const HAND = [
  // Latvenergo, unaudited results for the first half of 2026: "Laflora Energy" (109 MW) commenced generation.
  // 108.8 MW and the site (Kaigu bog, Jelgava municipality) from Latvenergo's and the municipality's announcements.
  { name: 'Laflora wind park (Kaigu bog)', fuel: 'Wind', mw: 108.8, at: [56.72, 23.55], added: 2026 },
  // Utilitas, "Targale onshore wind park inaugurated" (15 September 2022): 14 turbines of 4.2 MW, Targale parish
  { name: 'Tārgale wind park', fuel: 'Wind', mw: 58.8, at: [57.47, 21.65] },
  // Latvenergo, the same 2026 half-year results: DSE Aizpute Solar (265 MW) completed and generating. Latvenergo's
  // purchase announcement (November 2024) calls it 265 MWp and places it in South Kurzeme municipality (Cirava).
  { name: 'Aizpute solar park (Cīrava)', fuel: 'Solar', mw: 265, at: [56.74, 21.38], added: 2025 },
  // The Baltic Times, "Fortum starts up biomass plant" (2013): 23 MW electrical, Jelgava
  { name: 'Jelgava biomass CHP', fuel: 'Biomass', mw: 23, at: [56.66, 23.76] },
];

function jrcRows() {
  const lines = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Latvia' && r.status_g === 'COMMISSIONED');
}

// Eurostat's JSON-stat reply (one country, one year) -> { siec code: MW }, and the year
function eurostat(j) {
  const at = j.id.indexOf('siec'), stride = j.size.slice(at + 1).reduce((a, b) => a * b, 1);
  const mw = Object.fromEntries(Object.entries(j.dimension.siec.category.index).map(([code, i]) => [code, j.value[i * stride]]));
  return { mw, year: +Object.keys(j.dimension.time.category.index)[0] };
}

async function main() {
  // ---------- outline
  const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts2_2024.geojson'), 'utf8'));
  const rings = geoRings(nuts.features.find(f => f.properties.NUTS_ID === 'LV00').geometry, { tol: 0.6, minArea: 3 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(v => Math.round(v));

  // ---------- stations
  const jrc = jrcRows(), units = [];
  for (const [eic, name, fuel, fix] of JRC) {
    const rows = jrc.filter(r => r.eic_p === eic);
    if (!rows.length) throw new Error('not in JRC: ' + eic);
    units.push([eic, ...ll(...(fix || [+rows[0].lat, +rows[0].lon])), '_LV', fuel, name, +rows[0].capacity_p]);
  }
  const unused = new Set(jrc.map(r => r.eic_p).filter(e => !JRC.some(j => j[0] === e)));
  if (unused.size) console.warn('JRC Latvian plants not drawn:', [...unused].join(', '));
  HAND.forEach((h, i) => units.push([`LV-${i + 1}`, ...ll(...h.at), '_LV', h.fuel, h.name, h.mw]));

  // ---------- installed capacity by fuel, MW
  const { mw, year } = eurostat(await cached('inputs/lv/eurostat-capacity.json', EUROSTAT));
  const cap = {};
  for (const [code, fuel] of Object.entries(SIEC)) {
    if (!Number.isFinite(mw[code])) throw new Error('Eurostat has no capacity for ' + code);
    cap[fuel] = mw[code];
  }
  for (const h of HAND) if (h.added > year) cap[h.fuel] += h.mw;
  for (const f in cap) cap[f] = Math.round(cap[f]);

  // ---------- border lines, 330 kV: [to, label, share, own substation lat, lon, far substation lat, lon]. Substation
  // positions are approximate, from the author's knowledge; shares are indicative. The line to Russia has been open since
  // the Baltic states left the Russian synchronous grid in February 2025; it is listed because every border is.
  const B = [
    ['_EE', 'Valmiera – Tartu', 0.3, 57.54, 25.40, 58.37, 26.63],
    ['_EE', 'Valmiera – Tsirguliina', 0.3, 57.54, 25.40, 57.80, 26.20],
    ['_EE', 'Riga TEC-2 – Kilingi-Nõmme', 0.4, 56.916, 24.274, 58.15, 24.97],
    ['_LT', 'Aizkraukle – Panevėžys', 0.35, 56.60, 25.25, 55.75, 24.42],
    ['_LT', 'Jelgava – Šiauliai', 0.25, 56.63, 23.70, 55.94, 23.36],
    ['_LT', 'Grobiņa – Klaipėda', 0.15, 56.54, 21.17, 55.70, 21.23],
    ['_LT', 'Līksna – Utena / Ignalina', 0.25, 55.98, 26.42, 55.60, 26.57],
    ['RU', 'Rēzekne – Velikoretskaya (open since 2025)', 1, 56.50, 27.33, 57.78, 28.35],
  ];
  const lines = B.map(([to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone: '_LV', to, label, share, x1, y1, x2, y2 }; });

  const geo = { cc: 'lv', name: 'Latvia', view, zones: { _LV: { name: 'Latvia', d: pathOf(rings), cx, cy, slug: 'latvia' } }, units, cap: { _LV: cap }, lines };
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-lv.json'), JSON.stringify(geo));

  console.log(`Latvia: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`${units.length} stations drawn (${Math.round(units.reduce((s, u) => s + u[6], 0))} MW): ${JRC.length} from JRC, ${HAND.length} by hand`);
  console.log(`Installed MW (Eurostat ${year}, plus later parks):`, Object.entries(cap).map(([f, v]) => `${f} ${v}`).join(', '));
  console.log(`Border lines: ${lines.length}`);
}
main().catch(e => { console.error(e); process.exit(1); });
