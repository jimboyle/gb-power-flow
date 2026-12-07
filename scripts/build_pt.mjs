// Writes data/geo-pt.json: mainland Portugal (one zone), its stations, installed capacity by fuel and the lines to Spain
// (docs/COUNTRY.md). The Azores and Madeira are separate island systems, not in REN's grid figures, and are left out.
//   node scripts/build_pt.mjs
// Sources (downloads are cached in inputs/pt; delete a file there to fetch it again):
//   Outline       Eurostat GISCO, NUTS 2021 level 1, PT1 (inputs/eu/nuts1.geojson; (c) EuroGeographics)
//   Stations      DGEG (Directorate-General for Energy and Geology), the national register of power stations: map layers
//                 CH hydro, CE wind, CS solar, CT thermal and CC cogeneration on servergeo.dgeg.gov.pt. Licence CC BY
//   Big plants    JRC Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0): the gas stations,
//                 and the capacity and EIC code of large hydro, for which the DGEG layer mostly gives no capacity
//   Newer hydro   the hand table below
//   Capacity      Eurostat, nrg_inf_epc and nrg_inf_epcrw: net maximum capacity at the end of the latest year, the whole
//                 country with its islands. Reuse allowed with the source named (CC BY 4.0)
//   Lines         the hand table below
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DGEG = 'https://servergeo.dgeg.gov.pt/arcgis/rest/services/Visualizadores/';
const EUROSTAT = 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/';

async function cached(name, get) {
  const f = path.join(ROOT, 'inputs', 'pt', name);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const j = await get();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(j));
  return j;
}
async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'power-flow map build' }, signal: AbortSignal.timeout(180000) });
  if (!r.ok) throw Object.assign(new Error(`${r.status} ${url}`), { status: r.status });
  return r.json();
}
const dgeg = layer => cached(`dgeg-${layer}.json`, async () => {
  const j = await getJson(`${DGEG}${layer}/MapServer/0/query?where=1%3D1&outFields=processo,nome,potencia_geradorkw,potencia_instaladakva,potencia_ligacaokva,lic_exploracao${layer === 'CE' ? '' : ',subtipo_instalacao'}${layer === 'CS' ? ',tipo_central' : ''}&outSR=4326&geometryPrecision=4&f=geojson`);
  if (j.error || !j.features?.length || j.exceededTransferLimit || j.properties?.exceededTransferLimit) throw new Error(`incomplete or failed reply from DGEG layer ${layer}`);
  return j;
});
// Eurostat's capacity for the latest year it holds: { year, mw(siec code) }
async function eurostat(dataset, filter) {
  const j = await cached(`eurostat-${dataset}.json`, () => getJson(`${EUROSTAT}${dataset}?format=JSON&geo=PT&unit=MW&plant_tec=CAP_NET_ELC&lastTimePeriod=1${filter}`));
  const at = j.dimension.siec.category.index;   // every other dimension has one entry, so a value's key is the fuel's index
  if (j.id.some((d, i) => d !== 'siec' && j.size[i] !== 1)) throw new Error(`unexpected shape of Eurostat's ${dataset}`);
  return { year: Object.keys(j.dimension.time.category.index)[0], mw: code => j.value[at[code]] || 0 };
}

const middle = features => {   // mean of all outline points, lat/lon
  const pts = features.flatMap(f => (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates).flatMap(p => p[0]));
  return [pts.reduce((s, p) => s + p[1], 0) / pts.length, pts.reduce((s, p) => s + p[0], 0) / pts.length];
};
const r1 = v => Math.round(v * 10) / 10;
const KEEP = new Set(['PA', 'II', 'III', 'ETAR']), SMALL = new Set(['DE', 'DA', 'DO', 'DAS', 'DOS', 'E']);
const title = s => s.trim().toLowerCase().replace(/[\p{L}]+/gu, (w, i) => (KEEP.has(w.toUpperCase()) ? w.toUpperCase() : i && SMALL.has(w.toUpperCase()) ? w : w[0].toUpperCase() + w.slice(1)));

// ---------- DGEG: one station per licence number, only those with an operating licence ("LicExploracao")
function plants(layer, keep = () => true) {
  const by = new Map();
  for (const f of layer.features) {
    const p = f.properties; if (p.lic_exploracao !== 'LicExploracao' || !keep(p)) continue;
    const k = `${p.processo}|${p.nome}`; (by.get(k) || by.set(k, []).get(k)).push(f);
  }
  return [...by.values()].map(fs_ => {
    const p = fs_.map(f => f.properties), each = p.map(x => (x.potencia_geradorkw || 0) / 1000);
    const licensed = Math.max(...p.map(x => Math.max(x.potencia_instaladakva || 0, x.potencia_ligacaokva || 0) / 1000));
    let mw = each.reduce((s, v) => s + v, 0);
    // a station has one outline per turbine or block, usually each with its own rating; some repeat the station total on each
    if (each.length > 1 && each.every(v => v === each[0]) && each[0] > 0.5 * licensed && each[0] <= 1.2 * licensed) mw = each[0];
    return { no: p[0].processo, name: p[0].nome, mw, features: fs_ };
  }).sort((a, b) => a.no - b.no);
}

// ---------- large hydro and gas from the JRC. JRC plant name -> [display name, DGEG hydro name for the position]
// The DGEG outline is used where it has one: the JRC puts Aguieira, Cabril, Torrão, Valeira and Vilarinho tens of km off.
const JRC_NAMES = {
  'Aguieira': ['Aguieira', 'AGUIEIRA'], 'Alqueva': ['Alqueva I and II', 'ALQUEVA'], 'Alto Lindoso': ['Alto Lindoso', 'ALTO LINDOSO'],
  'Cabril': ['Cabril', 'CABRIL'], 'Carrapatelo': ['Carrapatelo', 'CARRAPATELO'], 'Castelo Bode': ['Castelo do Bode', 'CASTELO DO BODE'],
  'Crestuma': ['Crestuma-Lever', 'CRESTUMA-LEVER'], 'Frades II': ['Frades II (Venda Nova III)', 'FRADES'], 'Fratel': ['Fratel', 'FRATEL'],
  'Miranda': ['Miranda', 'MIRANDA'], 'Miranda II': ['Miranda II', 'MIRANDA'], 'Picote': ['Picote', 'PICOTE'], 'Picote II': ['Picote II', 'PICOTE'],
  'Pocinho': ['Pocinho', 'POCINHO'], 'Regua': ['Régua', 'RÉGUA'], 'Salamonde II': ['Salamonde II', 'SALAMONDE'], 'Torrao': ['Torrão', 'TORRÃO'],
  'V.Nova II(Frades)': ['Venda Nova II (Frades)', 'FRADES'], 'Valeira': ['Valeira', 'VALEIRA'], 'Vilarinho F.': ['Vilarinho das Furnas', 'VILARINHO DAS FURNAS'],
  'Pego C.C.': ['Pego CCGT'], 'T.Outeiro C.C.': ['Tapada do Outeiro CCGT'], 'Lares': ['Lares CCGT'], 'Ribatejo': ['Ribatejo CCGT (Carregado)'],
};
// Left out: coal (Sines closed in January 2021 and Pego in November 2021; REN reports no coal capacity now), and
// "Alqueva II", whose units the JRC already counts in "Alqueva".
const JRC_SKIP = new Set(['Sines', 'Pego', 'Alqueva II']);
// Position the DGEG layer lacks and the JRC has wrong. Source: OpenStreetMap way 244597222 (ODbL, (c) OpenStreetMap contributors)
const JRC_FIX = { 'Baixo Sabor Montante': [41.2278, -7.0117] };

// ---------- hydro newer than the JRC and absent from the DGEG layer: Iberdrola's Tâmega complex. [id, name, MW, lat, lon]
// Capacity: Iberdrola, the owner, https://www.iberdrola.com/about-us/power/hydroelectric-power/tamega-giga-battery
// Position: OpenStreetMap (ODbL, (c) OpenStreetMap contributors), ways 768250326, 767834338 and 1429372113
const HAND = [
  ['PT-1', 'Gouvães (pumped storage)', 880, 41.5398, -7.7689],
  ['PT-2', 'Daivões', 118, 41.5243, -7.8649],
  ['PT-3', 'Alto Tâmega', 160, 41.5737, -7.7314],
];

// ---------- offshore wind: DGEG name -> [display name, landing lat, lon, landing]. Landing point approximate, from the
// author's knowledge: WindFloat Atlantic's cable comes ashore at Viana do Castelo.
const OFFSHORE = { 'WINDFLOAT ATLANTIC (OFFSHORE)': ['WindFloat Atlantic', 41.693, -8.846, 'Viana do Castelo'] };

// ---------- lines to Spain: [label, share, Portuguese end lat, lon, Spanish end lat, lon]. Substation positions are
// approximate, and shares are indicative of circuit capacity; both from the author's knowledge.
const LINES = [
  ['Alto Lindoso – Cartelle', 0.28, 41.872, -8.203, 42.250, -8.070],
  ['Lagoaça / Pocinho – Aldeadávila / Saucelle', 0.34, 41.190, -6.735, 41.212, -6.685],
  ['Falagueira – Cedillo', 0.13, 39.520, -7.790, 39.665, -7.540],
  ['Alqueva – Brovales', 0.12, 38.200, -7.495, 38.350, -6.720],
  ['Tavira – Puebla de Guzmán', 0.13, 37.175, -7.670, 37.610, -7.250],
];

// ---------- ENTSO-E per-unit output (16.1.A). A unit's code is the JRC's; these have none there, matched on the unit name
// ENTSO-E gives: Alqueva G3 and G4 (JRC's "Alqueva II"), Daivões G1 and G2, Gouvães G1 to G4.
const A73_HAND = {
  '16W-ALQUE3-----J': 'Alqueva', '16W-ALQUE4-----C': 'Alqueva',
  '18W000000000MKPW': 'PT-2', '18W000000000MKQU': 'PT-2',
  '18W000000000MKI9': 'PT-1', '18W000000000MKJ7': 'PT-1', '18W000000000MKK5': 'PT-1', '18W000000000MKL3': 'PT-1',
};

function jrcRows() {
  const lines = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Portugal' && r.status_g === 'COMMISSIONED');
}

async function main() {
  // ---------- outline
  const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts1.geojson'), 'utf8'));
  const rings = geoRings(nuts.features.find(f => f.properties.NUTS_ID === 'PT1').geometry, { tol: 0.6, minArea: 3 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys)), Math.ceil(Math.max(...xs)), Math.ceil(Math.max(...ys))];

  const [hydro, wind, solar, thermal, cogen] = await Promise.all(['CH', 'CE', 'CS', 'CT', 'CC'].map(dgeg));
  const units = [], from = { jrc: 0, dgeg: 0, hand: 0 };
  const add = (how, id, [lat, lon], fuel, name, mw, extra = []) => { from[how]++; units.push([id, ...ll(lat, lon), '_PT', fuel, name, r1(mw), ...extra]); };

  // ---------- JRC: one station per plant EIC code
  const jrc = [...new Map(jrcRows().map(r => [r.eic_p, r])).values()].sort((a, b) => a.name_p.localeCompare(b.name_p, 'en'));
  const used = new Set();
  for (const r of jrc) {
    if (JRC_SKIP.has(r.name_p)) continue;
    const fuel = /^Hydro/.test(r.type_g) ? 'Hydro' : r.type_g === 'Fossil Gas' ? 'Gas' : null;
    if (!fuel) throw new Error(`unexpected JRC type ${r.type_g} for ${r.name_p}`);
    const [name, at] = JRC_NAMES[r.name_p] || [r.name_p];
    let pos = JRC_FIX[r.name_p] || [+r.lat, +r.lon];
    if (at) {
      const f = hydro.features.filter(f => f.properties.nome.trim() === at);
      if (!f.length) throw new Error('DGEG hydro layer no longer has ' + at);
      pos = middle(f); used.add(at);
    }
    add('jrc', r.eic_p, pos, fuel, name, +r.capacity_p);
  }
  // ---------- hand table
  for (const [id, name, mw, lat, lon] of HAND) add('hand', id, [lat, lon], 'Hydro', name, mw);

  // ---------- DGEG: other stations of 10 MW or more. Two large dams with a capacity but no licence flag (Caniçada) count too.
  const register = [
    ['H', 'Hydro', plants({ features: hydro.features.map(f => (f.properties.subtipo_instalacao === 'Grande hidrica' && f.properties.potencia_geradorkw ? { ...f, properties: { ...f.properties, lic_exploracao: 'LicExploracao' } } : f)) }, p => !used.has(p.nome.trim()))],
    ['W', 'Wind', plants(wind)],
    ['S', 'Solar', plants(solar, p => p.tipo_central !== 'Armazenamento')],
    ['T', 'Biomass', plants(thermal)],
    ['C', null, plants(cogen)],
  ];
  for (const [letter, fuel, list] of register) for (const s of list) {
    if (!(s.mw >= 10)) continue;
    const f = fuel || (/biomassa/i.test(s.features[0].properties.subtipo_instalacao) ? 'Biomass' : 'Gas');
    const off = OFFSHORE[s.name.trim()], suffix = { Wind: ' wind farm', Solar: ' solar farm' }[f] || '';
    add('dgeg', `PT-${letter}${s.no}`, middle(s.features), f, off ? off[0] : title(s.name) + suffix, s.mw, off ? [...ll(off[1], off[2]), off[3]] : []);
  }
  if (new Set(units.map(u => u[0])).size !== units.length) throw new Error('duplicate station ids');

  // ---------- installed capacity of every size, MW (Eurostat). Pumping capacity is part of hydro, not added again. Gas
  // includes the plants that can also burn another fuel with it.
  const all = await eurostat('nrg_inf_epc', '&operator=TOTAL'), renew = await eurostat('nrg_inf_epcrw', '');
  const biomass = renew.mw('R5100') + renew.mw('R5300') + renew.mw('W6000');   // solid and gaseous biofuels, and waste
  const gas = all.mw('G3000') + all.mw('LF_G3000') + all.mw('SF_G3000'), oil = all.mw('O4000');
  const cap = {};
  for (const [fuel, mw] of [['Hydro', all.mw('RA100')], ['Gas', gas], ['Wind', all.mw('RA300')], ['Solar', all.mw('RA420')], ['Biomass', biomass], ['Oil', oil],
    ['Other', all.mw('CF') - gas - oil - biomass + all.mw('RA200')]]) if (mw > 0) cap[fuel] = Math.round(mw);

  const lines = LINES.map(([label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone: '_PT', to: '_ES', label, share, x1, y1, x2, y2 }; });
  // a generating unit's EIC code -> its station, for server/pt.mjs
  const a73 = {}, drawn = new Set(units.map(u => u[0]));
  for (const r of jrcRows()) if (drawn.has(r.eic_p)) a73[r.eic_g] = r.eic_p;
  const alqueva = units.find(u => u[5] === 'Alqueva I and II')[0];
  for (const [unit, to] of Object.entries(A73_HAND)) a73[unit] = to === 'Alqueva' ? alqueva : to;
  const geo = { cc: 'pt', name: 'Portugal', view, zones: { _PT: { name: 'Portugal', d: pathOf(rings), cx, cy, slug: 'portugal' } }, links: [], units, cap: { _PT: cap }, lines, a73 };
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-pt.json'), JSON.stringify(geo));

  console.log(`Portugal: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`${units.length} stations: ${from.jrc} large plants from the JRC, ${from.dgeg} from DGEG's register, ${from.hand} from the hand table`);
  console.log(`Installed MW (Eurostat, ${all.year}): ${Object.entries(cap).map(([f, v]) => `${f} ${v}`).join(', ')}`);
  for (const f of new Set(units.map(u => u[4]))) {
    const drawn = Math.round(units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0));
    console.log(`  drawn ${f}: ${units.filter(u => u[4] === f).length} stations, ${drawn} of ${cap[f] || 0} MW`);
  }
  const noCap = [...new Set(hydro.features.filter(f => f.properties.subtipo_instalacao === 'Grande hidrica' && !f.properties.potencia_geradorkw && !used.has(f.properties.nome.trim())).map(f => title(f.properties.nome)))];
  console.log(`Large dams in DGEG's layer with no capacity there and none in the JRC, not drawn: ${noCap.join(', ')}`);
  console.log(`Border lines: ${lines.length} (all to Spain)`);
}
main().catch(e => { console.error(e); process.exit(1); });
