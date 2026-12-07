// Writes data/geo-bg.json: Bulgaria's outline (one zone), its large power stations, installed capacity by fuel and the
// border lines (docs/COUNTRY.md).
//   node scripts/build_bg.mjs
// Sources (downloads are cached in inputs/bg; delete a file there to fetch it again):
//   Outline    Eurostat GISCO, NUTS level 1: BG3 and BG4 merged (inputs/eu/nuts1.geojson; (c) EuroGeographics)
//   Stations   JRC Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0), plus Varna by hand
//   Unit codes ENTSO-E Transparency Platform, 16.1.A actual output per unit (needs the token, see server/entsoe.mjs)
//   Capacity   Eurostat nrg_inf_epc, net maximum electrical capacity, latest year (reuse with the source named)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, dissolve } from './eu_proj.mjs';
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
// Eurostat's reply (one country, one year) as { fuel code: MW }
function bySiec(j) {
  const out = {};
  for (const [code, i] of Object.entries(j.dimension.siec.category.index)) if (j.value[i] != null) out[code] = j.value[i];
  return { ...out, year: Object.keys(j.dimension.time.category.index)[0] };
}

// [station, fuel, JRC plant names, ENTSO-E unit names that JRC has no code for, extra]
// Names in the second list are ENTSO-E's own (16.1.A). Units JRC does code are matched by EIC.
const S = [
  ['Kozloduy', 'Nuclear', ['NPP_KOZLODUY'], []],
  ['Maritsa East 2', 'Coal', ['TPP_MI_2'], []],
  ['Maritsa East 3', 'Coal', ['TPP_MI3'], []],
  ['Maritsa East 1 (Galabovo)', 'Coal', ['AES_MI1'], []],
  ['Bobov Dol', 'Coal', ['TEC_BOBOVDOL_EAD'], []],
  ['Maritsa 3 (Dimitrovgrad)', 'Coal', ['TEC_MARITSA_3_AD'], []],
  ['Ruse', 'Coal', ['TOPLO_RUSE', 'CHP_RUSE'], []],
  ['Brikel', 'Coal', ['CHP_BRIKEL_1'], []],
  ['Republika (Pernik)', 'Coal', ['CHP_REPUBLIKA_PK'], []],
  ['Deven', 'Coal', ['CHP_DEVEN'], []],
  ['Sviloza (Svishtov)', 'Coal', ['CHP_SVILOZA'], []],
  // not in JRC. Position and the 3 x 210 MW of units 4 to 6: the author's knowledge, approximate
  ['Varna', 'Gas', [], ['TPP VARNA G4', 'TPP VARNA G5', 'TPP VARNA G6'], { at: [43.193, 27.775], mw: 630 }],
  ['Lukoil Neftochim (Burgas)', 'Gas', ['CHP_LUKOIL_NEFTO'], []],
  ['EVN Plovdiv', 'Gas', ['CHP_EVN_PLOVDIV'], []],
  ['Chaira (pumped storage)', 'Hydro', ['PSHPP_CHAIRA_GEN'], []],
  ['Belmeken', 'Hydro', ['PSHPP_BELMEKEN'], []],
  ['Sestrimo', 'Hydro', ['HPP_SESTRIMO'], ['HPP_SESTRIMO_G1', 'HPP_SESTRIMO_G2']],
  ['Momina Klisura', 'Hydro', ['HPP_MOMINA_KLISU'], []],
  ['Orpheus', 'Hydro', ['PSHPP_ORFEUS_GEN'], []],
  ['Peshtera', 'Hydro', ['HPP_PESHTERA'], []],
  ['Ivaylovgrad', 'Hydro', ['HPP_IVAILOVGRAD'], []],
  ['Kardzhali', 'Hydro', ['HPP_KARDZHALI'], []],
  ['Sveti Nikola', 'Wind', ['WPP_SVETI_NIKOLA'], []],
];

function jrcRows() {
  const lines = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Bulgaria' && r.status_g === 'COMMISSIONED');
}

async function main() {
  // ---------- outline
  const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts1.geojson'), 'utf8'));
  const parts = ['BG3', 'BG4'].map(id => nuts.features.find(f => f.properties.NUTS_ID === id).geometry);
  const rings = geoRings(dissolve(parts), { tol: 0.8, minArea: 6 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys)), Math.ceil(Math.max(...xs)), Math.ceil(Math.max(...ys))];

  // ---------- ENTSO-E's units: code, name, and the largest output seen over three days
  const reported = await cached('inputs/bg/entsoe-units.json', async () => {
    const end = Math.floor(Date.now() / 86400000) * 86400000;
    const m = await entsoeUnits(EIC._BG, end - 3 * 86400000, end);
    return [...m].map(([eic, u]) => ({ eic, name: u.name, max: Math.round(Math.max(0, ...u.points.map(p => p[1]))) }));
  });

  // ---------- stations
  const jrc = jrcRows(), units = [], entsoe = {}, drawn = {};
  let n = 0;
  for (const [name, fuel, plants, byName, extra = {}] of S) {
    const rows = jrc.filter(r => plants.includes(r.name_p));
    if (plants.some(p => !rows.some(r => r.name_p === p))) throw new Error('not in JRC: ' + plants);
    // JRC lists Galabovo's two units twice: one row per unit name
    const gens = [...new Map(rows.map(r => [r.name_p + '|' + r.name_g, r])).values()];
    const mw = extra.mw ?? Math.round(gens.reduce((s, r) => s + +r.capacity_g, 0));
    const [lat, lon] = extra.at ?? [+rows[0].lat, +rows[0].lon];
    const codes = new Set(rows.flatMap(r => [r.eic_p, r.eic_g]).filter(Boolean));
    const mine = reported.filter(u => codes.has(u.eic) || byName.includes(u.name)).map(u => u.eic).sort();
    const id = mine[0] || rows[0]?.eic_p || `BG-${++n}`;
    for (const e of mine) entsoe[e] = id;
    units.push([id, ...ll(lat, lon), '_BG', fuel, name, mw]);
    drawn[fuel] = (drawn[fuel] || 0) + mw;
  }
  if (new Set(units.map(u => u[0])).size !== units.length) throw new Error('duplicate station ids');
  units.sort((a, b) => b[6] - a[6]);

  // ---------- installed capacity, MW. Eurostat counts plants able to burn two fuels apart from either, so where the
  // stations drawn add up to more than its single-fuel figure, their sum is used.
  const e = bySiec(await cached('inputs/bg/eurostat-capacity.json', () => getJson(EUROSTAT + 'BG')));
  const cap = { Nuclear: e.N9000, Coal: e.C0000, Gas: e.G3000, Hydro: e.RA100, Wind: e.RA300, Solar: e.RA420, Biomass: e.R5000_W6000 };
  for (const f in cap) cap[f] = Math.round(Math.max(cap[f] || 0, drawn[f] || 0));

  // ---------- border lines: [to, label, share, own substation lat/lon, far substation lat/lon]. Source: the author's
  // knowledge of the interconnectors; substation positions approximate, shares indicative. The ends of the Romanian and
  // Greek lines agree with geo-ro.json and geo-gr.json. Bulgaria comes before both, so the map keeps these.
  const B = [
    ['_RO', 'Kozloduy – Tantareni (double circuit)', 0.6, 43.746, 23.771, 44.615, 23.520],
    ['_RO', 'Dobrudja – Rahman', 0.2, 43.570, 27.830, 44.930, 28.230],
    ['_RO', 'Varna – Stupina', 0.2, 43.270, 27.870, 44.600, 28.250],
    ['_GR', 'Blagoevgrad – Lagadas (400 kV)', 0.45, 42.010, 23.090, 40.780, 23.070],
    ['_GR', 'Maritsa East – Nea Santa (400 kV)', 0.55, 42.200, 26.000, 41.130, 25.920],
    ['RS', 'Sofia West – Niš (400 kV)', 1, 42.720, 23.200, 43.310, 21.990],
    ['MK', 'Chervena Mogila – Štip (400 kV)', 1, 42.450, 22.960, 41.740, 22.190],
    ['TR', 'Maritsa East 3 – Hamitabat (400 kV)', 1, 42.145, 26.003, 41.480, 27.300],
  ];
  const lines = B.map(([to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone: '_BG', to, label, share, x1, y1, x2, y2 }; });

  // entsoe: ENTSO-E unit code -> station id, which server/bg.mjs reads
  const geo = { cc: 'bg', name: 'Bulgaria', view, zones: { _BG: { name: 'Bulgaria', d: pathOf(rings), cx, cy, slug: 'bulgaria' } }, links: [], units, cap: { _BG: cap }, lines, entsoe };
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-bg.json'), JSON.stringify(geo));

  console.log(`Bulgaria: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`Stations: ${units.length} (${units.reduce((s, u) => s + u[6], 0)} MW)`);
  const lost = reported.filter(u => !entsoe[u.eic]);
  console.log(`ENTSO-E units matched: ${reported.length - lost.length} of ${reported.length}`);
  for (const u of lost) console.log(`  unmatched: ${u.eic} ${u.name}, up to ${u.max} MW`);
  console.log(`Installed MW (Eurostat ${e.year}):`, Object.entries(cap).map(([f, v]) => `${f} ${v}`).join(', '));
  console.log(`Border lines: ${lines.length}`);
}
main().catch(e => { console.error(e); process.exit(1); });
