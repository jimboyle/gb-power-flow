// Writes data/geo-hr.json: Croatia's outline (one zone), its power stations of 10 MW or more, installed capacity by fuel
// and the border lines (docs/COUNTRY.md).
//   node scripts/build_hr.mjs
// Sources (downloads are cached in inputs/hr; delete a file there to fetch it again):
//   Outline    Eurostat GISCO, NUTS 2024 level 2, all Croatian regions merged (inputs/eu/nuts2_2024.geojson;
//              (c) EuroGeographics)
//   Stations   JRC Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0): its thermal and hydro
//              plants. It has no Croatian wind or solar farm, and no Croatian register with positions was reachable (the
//              ministry's map, oie-aplikacije.mzoe.hr, did not answer), so none is drawn: the map shows their output for
//              the zone as a whole. JRC's list is as of 2019: later closures and new units are not reflected.
//   Capacity   Hydro, wind, solar, biofuels, geothermal: Eurostat nrg_inf_epc and nrg_inf_epcrw, net maximum electrical
//              capacity, latest year (reuse allowed with credit, CC BY 4.0). Eurostat does not split Croatia's other
//              combustible plants by fuel, so gas, coal and oil are the sum of the JRC stations drawn.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, dissolve } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EUROSTAT = 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/';
const QUERY = '?geo=HR&unit=MW&plant_tec=CAP_NET_ELC&lastTimePeriod=1&format=JSON&lang=EN';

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

// Eurostat's JSON-stat reply (one country, one year) -> { siec code: MW }, and the year
function eurostat(j) {
  const at = j.id.indexOf('siec'), stride = j.size.slice(at + 1).reduce((a, b) => a * b, 1);
  const mw = Object.fromEntries(Object.entries(j.dimension.siec.category.index).map(([code, i]) => [code, j.value[i * stride]]));
  return { mw, year: +Object.keys(j.dimension.time.category.index)[0] };
}

function jrcRows() {
  const lines = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Croatia' && r.status_g === 'COMMISSIONED');
}

// JRC lists two units as plants of their own although they stand in a plant it also lists
const MERGE = { 'TE-TO Zagreb K': 'TE-TO Zagreb', 'TE-TO Sisak C': 'TE-TO Sisak' };
// JRC drops the Croatian letters
const NAMES = {
  'HE Zakucac': 'HE Zakučac', 'HE Peruca': 'HE Peruča', 'HE Cakovec': 'HE Čakovec', 'HE Varazdin': 'HE Varaždin',
  'HE Lesce': 'HE Lešće', 'HE Djale': 'HE Đale', 'CS Busko blato': 'CS Buško Blato (in Bosnia and Herzegovina)', 'Belisce': 'Belišće',
  'Tvornica secera Osijek': 'Osijek sugar works', 'INA Oil Refinery Rijeka': 'INA Rijeka refinery', 'INA Naftaplin CPS Molve': 'INA Molve gas plant',
  'Sladorana Zupanja': 'Županja sugar works',
};
const fuelOf = t => (t.startsWith('Hydro') ? 'Hydro' : { 'Fossil Gas': 'Gas', 'Fossil Hard coal': 'Coal', 'Fossil Oil': 'Oil' }[t]);

async function main() {
  // ---------- outline
  const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts2_2024.geojson'), 'utf8'));
  const parts = nuts.features.filter(f => f.properties.NUTS_ID.startsWith('HR')).map(f => f.geometry);
  if (!parts.length) throw new Error('no Croatian regions in the NUTS file');
  const rings = geoRings(dissolve(parts), { tol: 0.6, minArea: 3 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(v => Math.round(v));

  // ---------- stations of 10 MW or more, one per plant
  const plants = new Map();
  for (const r of jrcRows()) {
    const key = MERGE[r.name_p] || r.name_p, fuel = fuelOf(r.type_g);
    if (!fuel) throw new Error('unknown JRC fuel ' + r.type_g);
    const p = plants.get(key) || plants.set(key, { key, fuel, mw: 0, lat: +r.lat, lon: +r.lon, eic: [] }).get(key);
    p.mw += +r.capacity_g;
    if (r.eic_g.length === 16) p.eic.push(r.eic_g);   // most of JRC's Croatian codes are not 16-character EIC codes
  }
  const drawn = [...plants.values()].filter(p => p.mw >= 10).sort((a, b) => a.key.localeCompare(b.key, 'en'));
  let n = 0;
  const units = drawn.map(p => [p.eic.length === 1 ? p.eic[0] : `HR-${++n}`, ...ll(p.lat, p.lon), '_HR', p.fuel, NAMES[p.key] || p.key, Math.round(p.mw * 10) / 10]);

  // ---------- installed capacity by fuel, MW
  const capacity = eurostat(await cached('inputs/hr/eurostat-capacity.json', `${EUROSTAT}nrg_inf_epc${QUERY}&operator=TOTAL`));
  const renew = eurostat(await cached('inputs/hr/eurostat-renewables.json', `${EUROSTAT}nrg_inf_epcrw${QUERY}`));
  const need = (j, code) => { if (!Number.isFinite(j.mw[code])) throw new Error('Eurostat has no capacity for ' + code); return j.mw[code]; };
  const cap = {
    Hydro: need(capacity, 'RA100'), Wind: need(capacity, 'RA300'), Solar: need(capacity, 'RA420'),
    Biomass: need(renew, 'R5100') + need(renew, 'R5300'), Other: need(capacity, 'RA200'),
  };
  for (const f of ['Gas', 'Coal', 'Oil']) cap[f] = units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0);
  for (const f in cap) cap[f] = Math.round(cap[f]);

  // ---------- border lines: [to, label, share, own substation lat, lon, far substation lat, lon]. Substation positions are
  // approximate, from the author's knowledge; shares are indicative. The 400 kV lines are those HOPS names in its live feed
  // (hops.hr/Home/PowerExchange); the 220 kV ones are from the author's knowledge. HOPS's feed calls the Serbian border
  // "Srbija i Crna Gora" (Serbia and Montenegro), but its 2025 annual report lists exchanges with Slovenia, Hungary,
  // Serbia and Bosnia and Herzegovina only, and no line to Montenegro is known, so none is drawn.
  const B = [
    ['_SI', 'Tumbri – Krško (two circuits)', 0.55, 45.73, 15.79, 45.94, 15.52],
    ['_SI', 'Žerjavinec – Cirkovce', 0.2, 45.87, 16.17, 46.41, 15.72],
    ['_SI', 'Melina – Divača', 0.18, 45.30, 14.57, 45.68, 13.96],
    ['_SI', 'Pehlin – Divača (220 kV)', 0.07, 45.36, 14.41, 45.68, 13.96],
    ['_HU', 'Žerjavinec – Hévíz (two circuits)', 0.5, 45.87, 16.17, 46.79, 17.18],
    ['_HU', 'Ernestinovo – Pécs (two circuits)', 0.5, 45.45, 18.66, 46.09, 18.18],
    ['RS', 'Ernestinovo – Sremska Mitrovica', 1, 45.45, 18.66, 44.99, 19.60],
    ['BA', 'Konjsko – Mostar', 0.35, 43.58, 16.52, 43.35, 17.80],
    ['BA', 'Ernestinovo – Ugljevik', 0.25, 45.45, 18.66, 44.68, 18.96],
    ['BA', 'Đakovo – Tuzla / Gradačac (220 kV)', 0.15, 45.31, 18.41, 44.60, 18.55],
    ['BA', 'Međurić – Prijedor (220 kV)', 0.15, 45.52, 16.80, 44.98, 16.71],
    ['BA', 'Zakučac – Mostar (220 kV)', 0.1, 43.46, 16.70, 43.35, 17.80],
  ];
  const lines = B.map(([to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone: '_HR', to, label, share, x1, y1, x2, y2 }; });

  const geo = { cc: 'hr', name: 'Croatia', view, zones: { _HR: { name: 'Croatia', d: pathOf(rings), cx, cy, slug: 'croatia' } }, units, cap: { _HR: cap }, lines };
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-hr.json'), JSON.stringify(geo));

  console.log(`Croatia: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`${units.length} stations drawn (${Math.round(units.reduce((s, u) => s + u[6], 0))} MW) from ${jrcRows().length} JRC units; ${units.filter(u => !u[0].startsWith('HR-')).length} with an EIC code`);
  for (const p of plants.values()) if (p.mw < 10) console.log(`  not drawn (under 10 MW): ${p.key}, ${Math.round(p.mw * 10) / 10} MW`);
  console.log(`Installed MW (Eurostat ${capacity.year}; gas, coal, oil from JRC):`, Object.entries(cap).map(([f, v]) => `${f} ${v}`).join(', '));
  console.log(`Border lines: ${lines.length}`);
}
main().catch(e => { console.error(e); process.exit(1); });
