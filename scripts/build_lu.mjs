// Writes data/geo-lu.json: Luxembourg's outline (one zone), the Vianden pumped-storage units, the larger generating
// installations of the national register, installed capacity by fuel, and the border lines (docs/COUNTRY.md).
//   node scripts/build_lu.mjs
// Sources (downloads are cached in inputs/lu; delete a file there to fetch it again):
//   Outline       Eurostat GISCO, NUTS 2021 level 1: LU0 (inputs/eu/nuts1.geojson; (c) EuroGeographics)
//   Capacity and  Leneda, the national energy data platform run by Creos, "La production d'énergie électrique au
//   installations Luxembourg" on data.public.lu, weekly file by installation: commune, type, kW. CC0
//   Communes      Administration du cadastre et de la topographie, commune boundaries on data.public.lu. CC0
//   Vianden       units, capacity and SMARD feed numbers: SMARD's power plant list (Bundesnetzagentur | SMARD.de,
//                 CC BY 4.0). Position: JRC Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0);
//                 the position in SMARD's list is in Luxembourg City, not at Vianden
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REGISTER = 'https://data.public.lu/api/1/datasets/la-production-denergie-electrique-au-luxembourg/';
const COMMUNES = 'https://download.data.public.lu/resources/limites-administratives-du-grand-duche-de-luxembourg/20231123-101528/communes4326.geojson';
const PLANTS = 'https://www.smard.de/app/power_plant_data/power_plant_metadata.json';
const VIANDEN = '11WD72VIA2H-KW-0';
const MIN_MW = 5;   // register installations of this size or more are drawn (all large solar parks are smaller)

async function cached(name, url) {
  const f = path.join(ROOT, 'inputs', 'lu', name);
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8');
  const r = await fetch(typeof url === 'function' ? await url() : url, { signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`${r.status} for ${name}`);
  const text = await r.text();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return text;
}
// the newest weekly file listing every installation
const newestRegister = async () => {
  const r = await fetch(REGISTER, { signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`${r.status} ${REGISTER}`);
  const list = (await r.json()).resources.filter(x => /weekly-.*not-grouped\.csv$/.test(x.title)).sort((a, b) => a.title.localeCompare(b.title));
  if (!list.length) throw new Error('no weekly installation file on data.public.lu');
  return list.at(-1).url;
};

// The register's installation types -> the map's fuels. Cogeneration is mostly natural gas.
const FUEL = { 'Eolienne': ['Wind', 'wind'], 'Installation hydroélectrique': ['Hydro', 'hydro'], 'Installation photovoltaïque': ['Solar', 'solar'], 'Biomasse': ['Biomass', 'biomass'], 'Biogaz': ['Biomass', 'biogas'], 'Cogénération': ['Gas', 'cogeneration'] };

async function main() {
  // ---------- outline
  const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts1.geojson'), 'utf8'));
  const rings = geoRings(nuts.features.find(f => f.properties.NUTS_ID === 'LU0').geometry, { tol: 0.4, minArea: 3 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(v => Math.round(v));

  // ---------- Vianden: one station row per unit, so that SMARD's output per unit lands on it
  const jrc = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).find(l => l.startsWith('11WD72VIA2H-KW-0,'));
  const [, lat, lon] = jrc.match(/Hydro Pumped Storage",(-?[\d.]+),(-?[\d.]+)/) || jrc.match(/Hydro Pumped Storage,(-?[\d.]+),(-?[\d.]+)/);
  const plant = JSON.parse(await cached('plants.json', PLANTS)).plants.find(p => p.code === VIANDEN);
  const units = [], feeds = {};
  const number = b => +b.blockCode.replace(/-+.$/, '').match(/(\d+)[A-Z]?$/)[1];   // 11WD72VIA2H--10R -> 10, 11WD7VIAN2H-1-1O -> 1
  for (const b of plant.blocks.filter(b => b.blockCode && /Betrieb/.test(b.status)).sort((a, b) => number(a) - number(b))) {
    units.push([b.blockCode, ...ll(+lat, +lon), '_LU', 'Storage', `Vianden ${number(b)}`, b.power]);
    if (b.productionId) feeds[b.blockCode] = [b.productionId, plant.regionId];
  }
  const viandenMw = units.reduce((s, u) => s + u[6], 0);

  // ---------- the national register: capacity by fuel, and the larger installations at their commune
  const rows = (await cached('register.csv', newestRegister)).split(/\r?\n/).filter(Boolean).slice(1).map(l => l.slice(1, -1).split('","'))
    .map(c => ({ commune: c[1], lau: c[2], type: c[4], mw: +c[5] / 1000 }));
  const communes = new Map(JSON.parse(await cached('communes.geojson', COMMUNES)).features.map(f => [f.properties.LAU2, f]));
  const byName = new Map([...communes.values()].map(f => [f.properties.COMMUNE, f]));
  const cap = { Storage: viandenMw }, missed = [];
  let n = 0;
  for (const r of rows.sort((a, b) => b.mw - a.mw || a.commune.localeCompare(b.commune, 'fr'))) {
    const kind = FUEL[r.type];
    if (!kind || !(r.mw >= 0)) throw new Error(`register row not understood: ${r.type} ${r.mw}`);
    cap[kind[0]] = (cap[kind[0]] || 0) + r.mw;
    if (r.mw < MIN_MW) continue;
    const c = byName.get(r.commune) || communes.get(r.lau);   // the boundary file is from 2023: later merged communes are missing
    if (!c) { missed.push(r); continue; }
    const [lx, ly] = labelPoint(geoRings(c.geometry, { tol: 0.2, minArea: 0 }));
    units.push([`LU-${++n}`, lx, ly, '_LU', kind[0], `${r.commune} ${kind[1]}`, Math.round(r.mw * 10) / 10]);
  }
  for (const f in cap) cap[f] = Math.round(cap[f]);

  // ---------- border lines: [to, label, share, own end lat/lon, far end lat/lon]. Which crossings exist: Creos, Network
  // Development Plan 2024-2034 (two 220 kV double lines to Germany, one 220 kV line with a phase shifter to Belgium) and
  // Creos, Scenario Report 2040 (the industrial Sotel grid has its own infeeds from France and Belgium). End positions are
  // approximate, from the author's knowledge of the places named. Shares: the two German lines have about the same
  // capacity (980 MW each, Creos). No flow is published for Sotel's French infeed.
  const B = [
    ['_DEAMP', 'Vianden / Bauler – Flebour (220 kV)', 0.5, 49.955, 6.135, 49.925, 6.215],
    ['_DEAMP', 'Trier / Aach – Heisdorf (220 kV)', 0.5, 49.668, 6.140, 49.790, 6.585],
    ['_BE', 'Schifflange – Aubange (220 kV, phase shifter)', 1, 49.505, 6.012, 49.567, 5.794],
    ['_FR44', 'Sotel industrial grid, Esch-Belval – France', 1, 49.500, 5.950, 49.455, 5.900],
  ];
  const lines = B.map(([to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone: '_LU', to, label, share, x1, y1, x2, y2 }; });

  const geo = { cc: 'lu', name: 'Luxembourg', view, zones: { _LU: { name: 'Luxembourg', d: pathOf(rings), cx, cy, slug: 'luxembourg' } }, units, cap: { _LU: cap }, lines,
    feeds };   // station id -> [SMARD series, region], for server/lu.mjs's metered output per Vianden unit
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-lu.json'), JSON.stringify(geo));

  console.log(`Luxembourg: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`${units.length} stations: ${units.length - n} Vianden units (${viandenMw} MW, ${Object.keys(feeds).length} with a SMARD feed), ${n} register installations of ${MIN_MW} MW or more placed at their commune`);
  for (const r of missed) console.log(`  not placed: ${r.commune}, ${r.mw} MW ${r.type}`);
  console.log(`Register: ${rows.length} installations. Installed MW:`, Object.entries(cap).map(([f, v]) => `${f} ${v}`).join(', '));
  console.log(`Border lines: ${lines.length}`);
}
main().catch(e => { console.error(e); process.exit(1); });
