// Writes data/geo-lt.json: Lithuania's outline (one zone), the large power stations, installed capacity by fuel, and the
// border lines (docs/COUNTRY.md).
//   node scripts/build_lt.mjs
// Sources (the download is cached in inputs/lt; delete the file there to fetch it again):
//   Outline    Eurostat GISCO, NUTS 2021 level 1: LT0 (inputs/eu/nuts1.geojson; (c) EuroGeographics)
//   Capacity   Litgrid Open API, the transmission system operator, https://openapi.litgrid.eu, CC BY 4.0:
//              gamybos-vienetai/1500 (installed MW by type, one figure a year) and gamybos-pajegumai/1501 (the large plants
//              by name)
//   Places     JRC Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0), with its unit sizes
//              and EIC codes; a hand table below for the one plant it lacks
// Neither Litgrid list places wind or solar farms, and no register that does was found, so none is drawn.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://openapi.litgrid.eu/v1/kategorijos/';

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
const latestYear = rows => { const y = rows.map(r => r.ltu).sort().at(-1); return [y, rows.filter(r => r.ltu === y)]; };

// Litgrid's production types (ENTSO-E's names) -> the map's fuels. Waste is Biomass, as elsewhere on the map.
const FUEL = { 'Fossil Gas': 'Gas', 'Fossil Oil': 'Oil', 'Biomass': 'Biomass', 'Waste': 'Biomass', 'Solar': 'Solar',
  'Wind Onshore': 'Wind', 'Wind Offshore': 'Wind', 'Hydro Pumped Storage': 'Hydro', 'Hydro Run-of-river and poundage': 'Hydro',
  'Hydro Water Reservoir': 'Hydro', 'Energy storage': 'Storage', 'Other': 'Other', 'Other renewable': 'Other' };

// Stations from JRC: [name_p in JRC, name_g (null: the plant's only row), name on the map, fuel]
const JRC = [
  ['Lietuvos elektrine', 'LE TG-7', 'Lietuvos elektrinė 7 (Elektrėnai)', 'Gas'],
  ['Lietuvos elektrine', 'LE TG-8', 'Lietuvos elektrinė 8 (Elektrėnai)', 'Gas'],
  ['Lietuvos elektrine', 'LE TG-9', 'Lietuvos elektrinė 9 (Elektrėnai CCGT)', 'Gas'],
  ['KruonioHAE', 'KHAE HA1', 'Kruonis pumped storage 1', 'Hydro'],
  ['KruonioHAE', 'KHAE HA2', 'Kruonis pumped storage 2', 'Hydro'],
  ['KruonioHAE', 'KHAE HA3', 'Kruonis pumped storage 3', 'Hydro'],
  ['KruonioHAE', 'KHAE HA4', 'Kruonis pumped storage 4', 'Hydro'],
  ['KaunoTE', 'KTE', 'Kaunas CHP', 'Gas'],
  ['KaunoHE', null, 'Kaunas hydro', 'Hydro'],
];
// Plants Litgrid lists (gamybos-pajegumai/1501, which gives the capacity) that JRC lacks: [Litgrid's name, name on the
// map, fuel, lat, lon]. Position: the ORLEN Lietuva refinery at Juodeikiai near Mažeikiai, whose power station this is;
// from the author's knowledge, approximate (a few km).
const HAND = [['Mazeikiu elektrine', 'Mažeikiai refinery power station', 'Gas', 56.387, 22.160]];

function jrcRows() {
  const lines = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Lithuania' && r.status_g === 'COMMISSIONED');
}

async function main() {
  // ---------- outline
  const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts1.geojson'), 'utf8'));
  const rings = geoRings(nuts.features.find(f => f.properties.NUTS_ID === 'LT0').geometry, { tol: 0.6, minArea: 3 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(v => Math.round(v));

  // ---------- installed capacity by fuel, MW (the latest year Litgrid gives)
  const [year, types] = latestYear(await cached('inputs/lt/capacity-types.json', API + 'gamybos-vienetai/1500'));
  const cap = {};
  for (const r of types) {
    const type = r['Production Type'], mw = Number(r['Installed Capacity per Production Type']);
    if (/total/i.test(type) || !(mw > 0)) continue;
    if (!FUEL[type]) throw new Error('unknown production type: ' + type);
    cap[FUEL[type]] = Math.round((cap[FUEL[type]] || 0) + mw);
  }

  // ---------- stations
  const [plantYear, plants] = latestYear(await cached('inputs/lt/capacity-plants.json', API + 'gamybos-pajegumai/1501'));
  const listed = name => plants.filter(p => p.Name === name).reduce((s, p) => s + Number(p.InstalledCapacity), 0);
  const jrc = jrcRows(), units = [];
  for (const [plant, unit, name, fuel] of JRC) {
    const r = jrc.find(x => x.name_p === plant && (unit === null || x.name_g === unit));
    if (!r) throw new Error(`not in JRC: ${plant} ${unit || ''}`);
    if (!listed(plant)) { console.warn('no longer in Litgrid\'s plant list, not drawn:', plant); continue; }
    units.push([r.eic_g || r.eic_p, ...ll(+r.lat, +r.lon), '_LT', fuel, name, Math.round(+(unit === null ? r.capacity_p : r.capacity_g))]);
  }
  HAND.forEach(([plant, name, fuel, lat, lon], i) => {
    if (listed(plant)) units.push([`LT-${i + 1}`, ...ll(lat, lon), '_LT', fuel, name, listed(plant)]);
    else console.warn('no longer in Litgrid\'s plant list, not drawn:', plant);
  });
  if (new Set(units.map(u => u[0])).size !== units.length) throw new Error('duplicate station ids');

  // ---------- border lines: [to, label, share, own substation lat/lon, far substation lat/lon]. Substation positions are
  // real ones, approximate, from the author's knowledge. Shares are indicative. The lines to Belarus and Kaliningrad have
  // been disconnected since the Baltic grids left the Russian-run synchronous area in February 2025.
  const B = [
    ['_LV', 'Klaipėda – Grobiņa 330 kV', 0.2, 55.700, 21.230, 56.540, 21.170],
    ['_LV', 'Šiauliai – Jelgava 330 kV', 0.25, 55.930, 23.360, 56.620, 23.700],
    ['_LV', 'Panevėžys – Aizkraukle 330 kV', 0.25, 55.760, 24.380, 56.600, 25.250],
    ['_LV', 'Ignalina – Līksna 330 kV', 0.3, 55.604, 26.560, 55.960, 26.400],
    ['_PL', 'LitPol Link, Alytus – Ełk', 1, 54.420, 24.020, 53.830, 22.360],
    ['_SE4', 'NordBalt (Klaipėda – Nybro)', 1, 55.680, 21.270, 56.740, 15.900],
    ['BY', 'Lines to Belarus (disconnected 2025)', 1, 54.660, 25.350, 54.310, 26.850],
    ['RU', 'Lines to Kaliningrad (disconnected 2025)', 1, 55.080, 22.030, 55.060, 21.880],
  ];
  const lines = B.map(([to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone: '_LT', to, label, share, x1, y1, x2, y2 }; });

  const geo = { cc: 'lt', name: 'Lithuania', view, zones: { _LT: { name: 'Lithuania', d: pathOf(rings), cx, cy, slug: 'lithuania' } }, links: [], units, cap: { _LT: cap }, lines };
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-lt.json'), JSON.stringify(geo));

  console.log(`Lithuania: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`Stations: ${units.length} drawn (${units.reduce((s, u) => s + u[6], 0)} MW), plant list of ${plantYear}`);
  for (const u of units) console.log(`  ${u[0]}  ${u[5]}, ${u[6]} MW ${u[4]}`);
  console.log(`Installed MW (${year}):`, Object.entries(cap).map(([f, v]) => `${f} ${v}`).join(', '));
  console.log(`Border lines: ${lines.length}`);
}
main().catch(e => { console.error(e); process.exit(1); });
