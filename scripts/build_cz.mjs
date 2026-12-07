// Writes data/geo-cz.json: Czechia's outline (one zone), the larger power stations, installed capacity by fuel and the
// border lines (docs/COUNTRY.md).
//   node scripts/build_cz.mjs
// Sources (downloads are cached in inputs/cz; delete a file there to fetch it again):
//   Outline      Eurostat GISCO, NUTS 2021 level 1: CZ0 (inputs/eu/nuts1.geojson; (c) EuroGeographics)
//   MW           the energy regulator ERÚ's licence register, one page per licence holder, https://licence.eru.gov.cz
//                (installed electrical capacity of each plant; no licence statement found). It has no coordinates.
//   Places       JRC Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0), then the hand table
//                below for plants it lacks
//   Capacity     hydro (pumped included), wind, solar, and biomass with biogas and waste: Eurostat nrg_inf_epc and
//                nrg_inf_epcrw, net maximum capacity, end of 2024 (CC BY 4.0). Nuclear, coal and gas: the sum of the
//                stations drawn here
//   Unit codes   ENTSO-E Transparency Platform, actual generation per unit (16.1.A): the table UNITS below says which of
//                its generating units make up which station, for the metered output in server/cz.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ERU = 'https://licence.eru.gov.cz/detail.php?lic-id=';
const EUROSTAT = 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/';
const QUERY = '?format=JSON&geo=CZ&unit=MW&time=2024&plant_tec=';

async function cached(file, url) {   // the text of a download
  const f = path.join(ROOT, file);
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8');
  let why;
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise(r => setTimeout(r, 2000));
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const s = await r.text();
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, s);
      return s;
    } catch (e) { why = e.message; }
  }
  throw new Error(`${why} ${url}`);
}

// ---------- ERÚ: {plant number within the licence: installed electrical MW}
async function licence(id) {
  const text = (await cached(`inputs/cz/eru/lic-${id}.html`, ERU + id)).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const out = new Map();
  for (const part of text.split('Evidenční číslo: ').slice(1)) {
    const m = part.match(/^(\d+) .*?instalovaný výkon provozovny \[MW\] Elektrický Tepelný Celkový (\d{1,3}(?: \d{3})*\.\d+)/);
    if (m) out.set(+m[1], +m[2].replace(/ /g, ''));
  }
  return out;
}

// ---------- stations: [name, fuel, JRC plant EIC or null, ERÚ plants [[licence, plant number], ...], lat, lon]
// Where there is a JRC EIC, the position is JRC's and the EIC is the station's id. Otherwise lat and lon come from the
// author's knowledge of the town or site the plant stands at: approximate (a few km at worst).
// Fuel: JRC's where it has the plant; for the others the author's knowledge. ERÚ only says "steam", "gas" and so on.
// ČEPS counts steam plants together, so those that also burn biomass or gas (Hodonín, Kladno, Plzeň) are drawn as Coal.
// Left out: Dětmarovice, Prunéřov I and Mělník III, which JRC has but ERÚ's pages of their former owners no longer list
// with 40 MW or more.
const CEZ = '112644308', ENERGOTRANS = '110100301', SU = '110504638', PLZEN = '110100129', VEOLIA = '110100550';
const S = [
  // nuclear
  ['Temelín', 'Nuclear', '27W-PU-ETEM----A', [[CEZ, 3]]],
  ['Dukovany', 'Nuclear', '27W-PU-EDUK----1', [[CEZ, 2]]],
  // coal (mostly lignite)
  ['Počerady', 'Coal', '27W-PU-EPC1----Y', [['111221923', 1]]],
  ['Chvaletice', 'Coal', '27W-PU-ECHV----Y', [['111015570', 1]]],
  ['Tušimice II', 'Coal', '27W-PU-ETU2----I', [[CEZ, 7]]],
  ['Ledvice', 'Coal', '27W-PU-ELED----H', [[CEZ, 26], [CEZ, 6]]],
  ['Prunéřov II', 'Coal', '27W-PU-EPR2----Y', [[CEZ, 5]]],
  ['Kladno', 'Coal', '27W-PU-EECK----8', [['110909219', 1]]],
  ['Opatovice', 'Coal', '27W-PU-EOPA----8', [['112237307', 1]]],
  ['Tisová', 'Coal', '27W-PU-ETI1----Y', [['111533575', 1], ['111533575', 2]]],
  ['Komořany', 'Coal', '27W-PU-EKOM----C', [['110605100', 1]]],
  ['Mělník I', 'Coal', '27W-PU-EME1----7', [[ENERGOTRANS, 1]]],
  ['Mělník II', 'Coal', '27W-PU-EME2----1', [[ENERGOTRANS, 2]]],
  ['Vřesová (works plant)', 'Coal', null, [[SU, 2]], 50.256, 12.692],
  ['Třebovice', 'Coal', '27W-PU-ETBE----5', [[VEOLIA, 1]]],
  ['Plzeň heating plant', 'Coal', null, [[PLZEN, 1]], 49.757, 13.420],
  ['Plzeň Energetika', 'Coal', '27W-PU-EPLE----4', [[PLZEN, 4]]],
  ['Poříčí', 'Coal', '27W-PU-EPOR----G', [[CEZ, 4]]],
  ['Hodonín', 'Coal', null, [[CEZ, 1]], 48.857, 17.117],
  ['Litvínov refinery (T plant)', 'Coal', null, [['110705526', 2]], 50.521, 13.617],
  ['Mladá Boleslav (ŠKO-ENERGO)', 'Coal', null, [['110100962', 1]], 50.425, 14.925],
  ['Trmice', 'Coal', null, [[CEZ, 24]], 50.642, 13.995],
  ['Karviná', 'Coal', null, [[VEOLIA, 7]], 49.856, 18.543],
  // gas
  ['Počerady CCGT', 'Gas', '27W-PU-EPC2----S', [[CEZ, 25]]],
  ['Vřesová CCGT', 'Gas', null, [[SU, 1]], 50.252, 12.685],
  ['Planá nad Lužnicí (C-Energy)', 'Gas', null, [['112644632', 1]], 49.355, 14.700],
  ['Kladno II gas turbine', 'Gas', null, [['112644878', 1]], 50.153, 14.128],
  // hydro and pumped storage
  ['Dlouhé Stráně (pumped storage)', 'Hydro', '27W-PU-EDST----Z', [[CEZ, 21]]],
  ['Dalešice (pumped storage)', 'Hydro', '27W-PU-EDAL----O', [[CEZ, 19]]],
  ['Orlík', 'Hydro', '27W-PU-EORK----8', [[CEZ, 13]]],
  ['Slapy', 'Hydro', '27W-PU-ESLA----4', [[CEZ, 15]]],
  ['Lipno I', 'Hydro', '27W-PU-ELI1----O', [[CEZ, 8]]],
  ['Štěchovice II (pumped storage)', 'Hydro', null, [[CEZ, 17]], 49.845, 14.415],
  ['Kamýk', 'Hydro', null, [[CEZ, 14]], 49.637, 14.256],
];

// ---------- ENTSO-E generating units by station (the station's name here): [name, unit EICs]. Matched on ENTSO-E's unit
// names (ECHV_G1 and so on, which carry JRC's plant codes). "EPVR.B1" and "EPVR.B2" are taken to be Vřesová's combined
// cycle from the name and size. A station is listed only where the published units are most of it. Left unmatched:
// ETI2.G6, one 105 MW set of Tisová's 289 MW.
const gu = (...codes) => codes.map(c => (c.length === 16 ? c : '27W-GU-' + c));
const UNITS = [
  ['Temelín', gu('ETEMG1--P', 'ETEMG2--L')], ['Dukovany', gu('EDUKB1--4', 'EDUKB2--0', 'EDUKB3--X', 'EDUKB4--T')],
  ['Počerady', gu('EPC1G2--8', 'EPC1G3--4', 'EPC1G4--0', 'EPC1G5--X', 'EPC1G6--T')], ['Chvaletice', gu('ECHVG1--C', 'ECHVG2--8', 'ECHVG3--4', 'ECHVG4--0')],
  ['Tušimice II', gu('ETU2G21-N', 'ETU2G22-K', 'ETU2G23-H', 'ETU2G24-E')], ['Ledvice', gu('ELED-B4-P', 'ELEDG6--C')],
  ['Prunéřov II', gu('EPR2G23-X', 'EPR2G24-U', 'EPR2G25-R')], ['Kladno', gu('EECKG4--B', 'EECKG5--7', '27WGU-EECKG7---A')],
  ['Mělník II', gu('EME2B9--9', 'EME2B10-1')], ['Počerady CCGT', gu('EPC2B21-L')], ['Vřesová CCGT', gu('EPVR-B1-L', 'EPVR-B2-I')],
  ['Dlouhé Stráně (pumped storage)', gu('EDSTG1--D', 'EDSTG2--9')], ['Dalešice (pumped storage)', gu('EDALG1--2', 'EDALG2--Z', 'EDALG3--V', 'EDALG4--R')],
];

function jrcPlants() {   // plant EIC -> [lat, lon]
  const lines = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return new Map(lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Czechia').map(r => [r.eic_p, [+r.lat, +r.lon]]));
}

async function main() {
  // ---------- outline
  const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts1.geojson'), 'utf8'));
  const rings = geoRings(nuts.features.find(f => f.properties.NUTS_ID === 'CZ0').geometry, { tol: 0.6, minArea: 3 });
  const [cx, cy] = labelPoint(rings), pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(v => Math.round(v));

  // ---------- stations
  const jrc = jrcPlants(), pages = new Map(), units = [];
  let n = 0;
  for (const [name, fuel, eic, plants, lat, lon] of S) {
    let mw = 0;
    for (const [id, no] of plants) {
      if (!pages.has(id)) pages.set(id, await licence(id));
      const v = pages.get(id).get(no);
      if (!(v > 0)) throw new Error(`ERÚ licence ${id} has no plant ${no} (${name})`);
      mw += v;
    }
    const at = eic ? jrc.get(eic) : [lat, lon];
    if (!at) throw new Error(`JRC has no plant ${eic} (${name})`);
    units.push([eic || `CZ-${++n}`, ...ll(at[0], at[1]), '_CZ', fuel, name, Math.round(mw * 10) / 10]);
  }
  if (new Set(units.map(u => u[0])).size !== units.length) throw new Error('duplicate station ids');

  const entsoe = {};
  for (const [name, codes] of UNITS) {
    const station = units.find(u => u[5] === name);
    if (!station) throw new Error('no station ' + name);
    for (const c of codes) entsoe[c] = station[0];
  }

  // ---------- installed capacity by fuel, MW
  const eurostat = async (set, tec, codes) => {   // one geo and year: the value's index is the fuel's position
    const j = JSON.parse(await cached(`inputs/cz/${set}-2024.json`, EUROSTAT + set + QUERY + tec + (set === 'nrg_inf_epc' ? '&operator=TOTAL' : '') + codes.map(c => '&siec=' + c).join('')));
    return codes.map(c => { const v = j.value[j.dimension.siec.category.index[c]]; if (!(v > 0)) throw new Error('Eurostat has no capacity for ' + c); return v; });
  };
  const [hydro, wind, solar] = await eurostat('nrg_inf_epc', 'CAP_NET_ELC', ['RA100', 'RA300', 'RA420']);
  const bio = await eurostat('nrg_inf_epcrw', 'CAP_NET_ELC', ['R5100', 'R5300', 'W6000']);
  const drawn = f => units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0);
  const cap = { Nuclear: drawn('Nuclear'), Coal: drawn('Coal'), Gas: drawn('Gas'), Hydro: hydro, Wind: wind, Solar: solar, Biomass: bio.reduce((s, v) => s + v, 0) };
  for (const f in cap) cap[f] = Math.round(cap[f]);

  // ---------- border lines: [to, label, share, own substation lat/lon, far substation lat/lon]. Substation positions are
  // approximate (a few km), from the author's knowledge. Shares are indicative. ČEPS meters Germany by control area
  // (50Hertz, TenneT), so each is its own border. Austria comes before Czechia in the alphabet, so the map draws Austria's
  // own lines for that border.
  const B = [
    ['_DE50H', 'Hradec – Röhrsdorf 400 kV', 1, 50.378, 13.355, 50.865, 12.800],
    ['_DETEN', 'Přeštice – Etzenricht 400 kV', 0.5, 49.570, 13.350, 49.630, 12.110],
    ['_DETEN', 'Hradec – Etzenricht 400 kV', 0.5, 50.378, 13.355, 49.630, 12.110],
    ['_PL', 'Nošovice – Wielopole 400 kV', 0.35, 49.665, 18.430, 50.130, 18.490],
    ['_PL', 'Albrechtice – Dobrzeń 400 kV', 0.35, 49.790, 18.520, 50.760, 17.890],
    ['_PL', 'Liskovec – Kopanina 220 kV', 0.15, 49.700, 18.340, 49.900, 18.790],
    ['_PL', 'Liskovec – Bujaków 220 kV', 0.15, 49.700, 18.340, 50.190, 18.790],
    ['SK', 'Sokolnice – Stupava 400 kV', 0.25, 49.110, 16.730, 48.290, 17.030],
    ['SK', 'Sokolnice – Križovany 400 kV', 0.25, 49.110, 16.730, 48.460, 17.690],
    ['SK', 'Nošovice – Varín 400 kV', 0.3, 49.665, 18.430, 49.200, 18.880],
    ['SK', 'Sokolnice – Senica 220 kV', 0.1, 49.110, 16.730, 48.680, 17.370],
    ['SK', 'Liskovec – Považská Bystrica 220 kV', 0.1, 49.700, 18.340, 49.120, 18.450],
    ['_AT', 'Slavětice – Dürnrohr 400 kV', 0.65, 49.100, 16.120, 48.326, 15.924],
    ['_AT', 'Sokolnice – Bisamberg 220 kV', 0.35, 49.110, 16.730, 48.310, 16.380],
  ];
  const lines = B.map(([to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone: '_CZ', to, label, share, x1, y1, x2, y2 }; });

  const geo = { cc: 'cz', name: 'Czechia', view, zones: { _CZ: { name: 'Czechia', d: pathOf(rings), cx, cy, slug: 'czechia' } }, links: [], units, cap: { _CZ: cap }, lines, entsoe };
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-cz.json'), JSON.stringify(geo));

  console.log(`Czechia: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`Stations: ${units.length} (${Math.round(units.reduce((s, u) => s + u[6], 0))} MW), ${units.filter(u => !u[0].startsWith('CZ-')).length} placed by JRC (with EIC code), ${units.filter(u => u[0].startsWith('CZ-')).length} by hand; MW from ${pages.size} ERÚ licence pages`);
  for (const u of units) console.log(`  ${u[4].padEnd(8)} ${String(u[6]).padStart(7)} MW  ${u[5]}`);
  console.log('Installed MW:', Object.entries(cap).map(([f, v]) => `${f} ${v}`).join(', '));
  console.log(`Border lines: ${lines.length}; ENTSO-E units matched to stations: ${Object.keys(entsoe).length}`);
}
main().catch(e => { console.error(e); process.exit(1); });
