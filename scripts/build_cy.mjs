// Writes data/geo-cy.json: Cyprus's outline (one zone), its power stations and larger wind farms, and installed
// capacity by fuel (docs/COUNTRY.md). No interconnectors, so no border lines.
//   node scripts/build_cy.mjs
// Sources (downloads are cached in inputs/cy; delete a file there to fetch it again):
//   Outline    Eurostat GISCO, NUTS level 1: CY0 (inputs/eu/nuts1.geojson; (c) EuroGeographics). It is the whole island;
//              the north runs its own grid and is not in the figures (server/cy.mjs says so in a note)
//   Stations   Electricity Authority of Cyprus, power plant capacity (https://pilot.eac.com.cy/en/generation/power-plant-capacity/),
//              for the three thermal stations. JRC has no Cypriot plants. Wind farm sizes: press and developer reports.
//              Every position is the author's knowledge, approximate (a few km)
//   Unit codes ENTSO-E Transparency Platform, 16.1.A actual output per unit (needs the token, see server/entsoe.mjs)
//   Capacity   Eurostat nrg_inf_epc, net maximum electrical capacity, latest year (reuse with the source named)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint } from './eu_proj.mjs';
import { EIC, units as entsoeUnits } from '../server/entsoe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EUROSTAT = 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/nrg_inf_epc?format=JSON&unit=MW&plant_tec=CAP_NET_ELC&operator=TOTAL&lastTimePeriod=1&geo=';

async function cached(file, make) {
  const f = path.join(ROOT, file);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const j = await make();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(j));
  return j;
}
const getJson = async url => { const r = await fetch(url, { signal: AbortSignal.timeout(60000) }); if (!r.ok) throw new Error(`${r.status} ${url}`); return r.json(); };
function bySiec(j) {
  const out = {};
  for (const [code, i] of Object.entries(j.dimension.siec.category.index)) if (j.value[i] != null) out[code] = j.value[i];
  return { ...out, year: Object.keys(j.dimension.time.category.index)[0] };
}

// [station, fuel, MW, lat, lon, prefix of ENTSO-E's unit names]. Vasilikos: 868 MW as EAC lists it, without the new
// 160 MW unit 6, which waits for natural gas. All the thermal plant burns oil.
const S = [
  ['Vasilikos', 'Oil', 868, 34.727, 33.322, 'VAS-'],
  ['Dhekelia', 'Oil', 460, 34.984, 33.745],
  ['Moni', 'Oil', 150, 34.715, 33.190],
  ['Orites wind farm', 'Wind', 82, 34.735, 32.660],
  ['Alexigros wind farm', 'Wind', 31.5, 34.850, 33.480],
  ['Agia Anna wind farm', 'Wind', 20, 34.930, 33.470],
  ['Koshi wind farm', 'Wind', 10.8, 34.960, 33.520],
];

async function main() {
  const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts1.geojson'), 'utf8'));
  const rings = geoRings(nuts.features.find(f => f.properties.NUTS_ID === 'CY0').geometry, { tol: 0.6, minArea: 3 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys)), Math.ceil(Math.max(...xs)), Math.ceil(Math.max(...ys))];

  const reported = await cached('inputs/cy/entsoe-units.json', async () => {
    const end = Math.floor(Date.now() / 86400000) * 86400000;
    const m = await entsoeUnits(EIC._CY, end - 3 * 86400000, end);
    return [...m].map(([eic, u]) => ({ eic, name: u.name, max: Math.round(Math.max(0, ...u.points.map(p => p[1]))) }));
  });

  const units = [], entsoe = {}, drawn = {};
  let n = 0;
  for (const [name, fuel, mw, lat, lon, prefix] of S) {
    const mine = reported.filter(u => prefix && u.name.startsWith(prefix)).map(u => u.eic).sort();
    const id = mine[0] || `CY-${++n}`;
    for (const e of mine) entsoe[e] = id;
    units.push([id, ...ll(lat, lon), '_CY', fuel, name, mw]);
    drawn[fuel] = (drawn[fuel] || 0) + mw;
  }

  const e = bySiec(await cached('inputs/cy/eurostat-capacity.json', () => getJson(EUROSTAT + 'CY')));
  const cap = { Oil: e.O4000, Wind: e.RA300, Solar: e.RA420, Biomass: e.R5000_W6000 };
  for (const f in cap) cap[f] = Math.round(Math.max(cap[f] || 0, drawn[f] || 0));

  // entsoe: ENTSO-E unit code -> station id, which server/cy.mjs reads
  const geo = { cc: 'cy', name: 'Cyprus', view, zones: { _CY: { name: 'Cyprus', d: pathOf(rings), cx, cy, slug: 'cyprus' } }, links: [], units, cap: { _CY: cap }, lines: [], entsoe };
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-cy.json'), JSON.stringify(geo));

  console.log(`Cyprus: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`Stations: ${units.length} (${Math.round(units.reduce((s, u) => s + u[6], 0))} MW)`);
  const lost = reported.filter(u => !entsoe[u.eic]);
  console.log(`ENTSO-E units matched: ${reported.length - lost.length} of ${reported.length}`);
  for (const u of lost) console.log(`  unmatched: ${u.eic} ${u.name}, up to ${u.max} MW`);
  console.log(`Installed MW (Eurostat ${e.year}):`, Object.entries(cap).map(([f, v]) => `${f} ${v}`).join(', '));
}
main().catch(e => { console.error(e); process.exit(1); });
