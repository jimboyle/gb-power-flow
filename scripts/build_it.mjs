// Writes data/geo-it.json (docs/COUNTRY.md): Italy's seven market zones, power stations, installed capacity by zone and
// fuel, the paths between zones and the border lines.
//   node scripts/build_it.mjs        (the first run needs an ENTSO-E token for the list of metered units)
// Sources:
//   Zones     Eurostat GISCO, NUTS 2024 level 2 regions (inputs/eu/nuts2_2024.geojson; (c) EuroGeographics), grouped as Terna's
//             zone definition (Grid Code annex A.24, rev. 5, in force since 1 January 2021)
//   Stations  JRC Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0), then the hand tables below
//   Units     ENTSO-E Transparency Platform, actual generation per unit (16.1.A) for Italy's control area, published by Terna
//             (reuse allowed with the source named). Cached in inputs/it/units.json; delete it to fetch the list again
//   Capacity  Terna, "Dati statistici sull'energia elettrica in Italia 2024", chapter "Impianti di generazione", tables 13,
//             18 and 22, capacity at 31 December 2024 (no licence statement in the document):
//             https://download.terna.it/terna/03_IMPIANTI%20DI%20GENERAZIONE_8ddfc50c3f3e879.pdf
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, dissolve } from './eu_proj.mjs';
import { series, EIC } from '../server/entsoe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const DAY = 864e5;

// zone -> [name, slug, NUTS 2 regions]
const ZONES = {
  _ITNORD: ['Italy North', 'italy-north', ['ITC1', 'ITC2', 'ITC3', 'ITC4', 'ITH1', 'ITH2', 'ITH3', 'ITH4', 'ITH5']],
  _ITCNOR: ['Italy Centre-North', 'italy-centre-north', ['ITI1', 'ITI3']],           // Toscana, Marche
  _ITCSUD: ['Italy Centre-South', 'italy-centre-south', ['ITI2', 'ITI4', 'ITF1', 'ITF3']],   // Umbria, Lazio, Abruzzo, Campania
  _ITSUD: ['Italy South', 'italy-south', ['ITF2', 'ITF4', 'ITF5']],                  // Molise, Puglia, Basilicata
  _ITCALA: ['Calabria', 'italy-calabria', ['ITF6']],
  _ITSICI: ['Sicily', 'italy-sicily', ['ITG1']],
  _ITSARD: ['Sardinia', 'italy-sardinia', ['ITG2']],
};
// Terna's definition moves the Gissi grid node (Abruzzo) from Centre-South to South. The Gissi power station is left in
// Centre-South, by geography, because that is where Terna's published generation has it: on 3 December 2026 the metered gas
// units in South without Gissi (1,317 MW) already made up the zone's whole gas output (1,323 MW).

// Paths between zones, [a, b, rough transfer capability GW, label]; only drawn if no measured flows arrive
const LINKS = [
  ['_ITNORD', '_ITCNOR', 4.0, 'North – Centre-North'], ['_ITCNOR', '_ITCSUD', 3.0, 'Centre-North – Centre-South'],
  ['_ITSUD', '_ITCSUD', 5.0, 'South – Centre-South'], ['_ITSUD', '_ITCALA', 2.3, 'South – Calabria'],
  ['_ITCALA', '_ITSICI', 1.5, 'Calabria – Sicily'], ['_ITSARD', '_ITCSUD', 1.0, 'SAPEI (Sardinia – Lazio)'],
  ['_ITSICI', '_ITCSUD', 0.5, 'Tyrrhenian Link (Sicily – Campania)'],
];

// ---------- border lines: [zone, to, label, share of that zone's flow to that country, own end lat/lon, far end lat/lon].
// Substation positions are approximate (a few km), from the author's knowledge; shares are indicative capacities.
// Where the neighbour comes before Italy in the alphabet (Austria, France, Greece) the map draws the neighbour's lines.
const LINES = [
  ['_ITNORD', 'FR', 'Rondissone – Albertville 380 kV (two circuits)', 0.50, 45.250, 7.970, 45.650, 6.390],
  ['_ITNORD', 'FR', 'Venaus – Villarodin 380 kV', 0.22, 45.160, 7.010, 45.205, 6.750],
  ['_ITNORD', 'FR', 'Savoie – Piedmont HVDC (Piossasco – Grande Île)', 0.22, 44.985, 7.460, 45.500, 6.050],
  ['_ITNORD', 'FR', 'Camporosso – Trinité-Victor 220 kV', 0.06, 43.815, 7.630, 43.750, 7.320],
  ['_ITCNOR', 'FR', 'SACOI HVDC (Suvereto – Lucciana, Corsica)', 1, 43.075, 10.680, 42.545, 9.430],
  ['_ITSARD', 'FR', 'SACOI HVDC (Codrongianos – Lucciana, Corsica)', 0.7, 40.660, 8.710, 42.545, 9.430],
  ['_ITSARD', 'FR', 'SARCO 150 kV (Santa Teresa – Bonifacio, Corsica)', 0.3, 41.230, 9.185, 41.390, 9.160],
  ['_ITNORD', 'CH', 'Musignano – Lavorgo 380 kV', 0.20, 46.050, 8.750, 46.445, 8.840],
  ['_ITNORD', 'CH', 'Bulciago – Soazza 380 kV', 0.20, 45.750, 9.285, 46.365, 9.220],
  ['_ITNORD', 'CH', 'San Fiorano – Robbia 380 kV', 0.16, 46.045, 10.350, 46.345, 10.060],
  ['_ITNORD', 'CH', 'Gorlago – Robbia 380 kV', 0.16, 45.680, 9.825, 46.345, 10.060],
  ['_ITNORD', 'CH', 'Mese – Gorduno 220 kV', 0.05, 46.310, 9.380, 46.220, 9.010],
  ['_ITNORD', 'CH', 'Ponte – Airolo 220 kV', 0.05, 46.390, 8.430, 46.530, 8.610],
  ['_ITNORD', 'CH', 'Pallanzeno – Mörel 220 kV', 0.05, 46.065, 8.265, 46.355, 8.045],
  ['_ITNORD', 'CH', 'Avise – Riddes 220 kV', 0.04, 45.710, 7.140, 46.170, 7.225],
  ['_ITNORD', 'CH', 'Valpelline – Riddes 220 kV', 0.04, 45.825, 7.325, 46.170, 7.225],
  ['_ITNORD', 'CH', 'Cagno – Mendrisio 150 kV', 0.03, 45.750, 8.920, 45.870, 8.980],
  ['_ITNORD', 'CH', 'Tirano – Campocologno 150 kV', 0.02, 46.210, 10.130, 46.240, 10.140],
  ['_ITNORD', 'AT', 'Soverzene – Lienz 220 kV', 0.70, 46.205, 12.300, 46.830, 12.770],
  ['_ITNORD', 'AT', 'Tarvisio – Arnoldstein 132 kV', 0.18, 46.505, 13.580, 46.550, 13.710],
  ['_ITNORD', 'AT', 'Brennero – Steinach 132 kV', 0.12, 46.990, 11.500, 47.090, 11.470],
  ['_ITNORD', 'SI', 'Redipuglia – Divača 380 kV', 0.80, 45.850, 13.480, 45.685, 13.970],
  ['_ITNORD', 'SI', 'Padriciano – Divača 220 kV', 0.20, 45.660, 13.840, 45.685, 13.970],
  ['_ITSUD', 'GR', 'GRITA HVDC (Galatina – Arachthos)', 1, 40.165, 18.170, 39.180, 20.980],
  ['_ITCSUD', 'ME', 'MONITA HVDC (Cepagatti – Lastva)', 1, 42.365, 14.075, 42.320, 18.800],
  ['_ITSICI', '_MT', 'Malta – Sicily 220 kV (Ragusa – Magħtab)', 1, 36.925, 14.720, 35.935, 14.445],
];

// ---------- metered units JRC does not list by EIC. Sites are matched on the unit name ENTSO-E gives (an abbreviation of
// the site); positions are approximate, from the author's knowledge unless a JRC plant is named.
// unit EIC -> JRC plant name whose station it joins
const JOIN = {
  '26W115980315710U': 'TAVAZZANO',                 // UP_TAVAZZANO_1
  '26WOEAEMAE316250': 'CASSANO',                   // UP_CASSANO_3
  '26WUUUULEVANTE51': 'LEVANTE',                   // UP_LEVANTE_5
  '26WTRMNMRSCLE43N': 'TERMINI IMERESE C.LE',      // UP_TRMNMRSCLE_43
  '26WTRMNMRSCLE53K': 'TERMINI IMERESE C.LE',      // UP_TRMNMRSCLE_53
};
// [station name, lat, lon, unit EICs, source of the position]
const BY_HAND = [
  ['Fusina CCGT', 45.431, 12.246, ['26WFUSINAT700001'], "UP_FUSINAT_7, new gas unit on the old Fusina coal site (JRC's position for it)"],
  ['Montalto di Castro', 42.357, 11.525, ['26WMNTALTOCLE10T', '26WMNTALTOCLE20Q'], "UP_MNTALTOCLE_1, _2: Enel's Alessandro Volta station"],
  ['Servola (Trieste)', 45.620, 13.780, ['26WUCETSERVOLA1U'], 'UP_CETSERVOLA_1'],
  ['Mucone', 39.470, 16.370, ['26WUUUUUMUCONE1Q'], 'UP_MUCONE_1, hydro at Acri'],
  ['Pont Ventoux – Susa', 45.140, 7.040, ['26WPONTVENTOUX1J'], 'UP_PONTVENTOUX_1'],
  ['Codrongianos battery', 40.660, 8.700, ['26WCDRNGNSBSS50S'], 'UP_CDRNGNSBSS_5'],
  ['Trino battery', 45.185, 8.300, ['26WTRINOBESS210M'], 'UP_TRINOBESS2_1'],
  ['Ottana battery', 40.235, 9.040, ['26WOTTANABESS10G'], 'UP_OTTANABESS_1'],
  ['Portoscuso battery', 39.200, 8.385, ['26WOEEPSNL31756V'], 'UP_PRTSCSBSS1_1'],
  ['Sulcis battery', 39.190, 8.405, ['26WOEEPSNL31780Y'], 'UP_SLCISBESS1_1'],
  ['Belpasso solar (Fenix)', 37.470, 14.850, ['26WBELPASSO1000E'], "UP_BELPASSO_1: taken to be Iberdrola's Fenix park at Centuripe, Paternò and Belpasso"],
];
// JRC positions that are missing or plainly wrong -> [lat, lon]
const MOVE = {
  'Buddusò e Alà dei Sardi': [40.600, 9.300],   // JRC has no position: wind farm between the two villages
  'PARCO EOLICO DI ULASSAI': [39.810, 9.500],   // JRC has no position: wind farm at Ulassai
  PROVVIDENZA: [42.530, 13.390],       // JRC puts this Campotosto (Abruzzo) hydro station in Emilia
  'BRINDISI SUD CE': [40.562, 18.032], // JRC gives the position of the Enipower station; this is Cerano
  'VALLE SECOLO': [43.215, 10.890],    // geothermal at Larderello; JRC puts it on the coast
  'S.GIACOMO': [42.545, 13.545],       // San Giacomo sul Vomano (Abruzzo); JRC puts it in Marche
};
// Nicer names for some JRC entries
const NAMES = {
  'CENTRALE NATURNO': 'Naturno', 'ENIPOWER BRINDISI': 'Brindisi (Enipower)', 'ENIPOWER FERRERA ERBOGNONE': 'Ferrera Erbognone',
  'ENIPOWER RAVENNA': 'Ravenna (Enipower)', 'ENIPOWER LIVORNO': 'Livorno (Enipower)', 'ENIPOWER MANTOVA': 'Mantova', 'ENERGIA MOLISE': 'Termoli',
  'BRINDISI SUD CE': 'Brindisi Sud (Cerano)', 'CENTRALE DI SCANDALE': 'Scandale', 'CENTRALE DI TURANO LODIGIANO - BERTONICO (LO)': 'Turano – Bertonico',
  'CENTRALE DI TEVEROLA': 'Teverola', 'E.ON C.TE LIVORNO FERRARIS': 'Livorno Ferraris', 'SORGENIA PUGLIA CENTRALE DI MODUGNO': 'Modugno',
  'CCGT APRILIA': 'Aprilia', 'NAPOLI L': 'Napoli Levante', 'ENTRACQUE_CHRO': 'Entracque Chiotas', 'S.E.F. SRL': 'Ferrara', 'TORREVAL.NORD': 'Torrevaldaliga Nord',
  'S.FIORANO_GENERAZIONE': 'San Fiorano 2', 'S.FIORANO': 'San Fiorano', 'SULCIS CENTR': 'Sulcis', 'ANAPO C.LE': 'Anapo', 'BARGI CENTRALE': 'Bargi',
  'LA CASELLA C.LE': 'La Casella', 'TERMINI IMERESE C.LE': 'Termini Imerese', 'TRAPANI C.LE': 'Trapani', 'PRIOLO C.LE': 'Priolo Gargallo',
  'PARCO EOLICO DI ULASSAI': 'Ulassai wind farm', 'Buddusò e Alà dei Sardi': 'Buddusò – Alà dei Sardi wind farm', 'TENARIS DALMINE S.P.A.': 'Dalmine', 'TALORO1': 'Taloro', 'ROSSANO TE': 'Rossano',
};
const title = s => s.toLowerCase().replace(/(^|[\s\-_(/'.])(\p{L})/gu, (_, a, b) => a + b.toUpperCase()).replace(/\bS\.\s*/g, 'San ');

// ---------- Terna 2024, MW by region: [hydro, wind, solar, geothermal (gross), bioenergy, thermal net incl. geothermal and bioenergy]
// Hydro is table 13 (net, pumped storage included); wind, solar, geothermal and bioenergy are table 22 (gross efficient
// capacity); thermal is table 18 (net, all producers).
const TERNA = {
  ITC1: [3851.2, 18.8, 3083.4, 0, 347.0, 4968.8], ITC2: [1023.4, 2.6, 39.5, 0, 3.1, 13.6], ITC4: [6155.3, 0.1, 4959.3, 0, 993.4, 12441.4],
  ITH12: [3604.6, 0.3, 810.0, 0, 90.6, 292.4],   // Trentino-Alto Adige (ITH1 + ITH2)
  ITH3: [1214.5, 13.4, 3747.8, 0, 324.9, 2605.1], ITH4: [522.7, 0, 1210.8, 0, 140.6, 1498.1], ITC3: [93.1, 133.8, 231.1, 0, 17.3, 904.4],
  ITH5: [643.8, 45.0, 3574.1, 0, 619.7, 6593.3], ITI1: [379.9, 144.0, 1466.6, 817.1, 156.7, 2880.4], ITI2: [515.2, 4.0, 732.4, 0, 46.2, 560.0],
  ITI3: [243.3, 20.1, 1515.8, 0, 35.1, 491.9], ITI4: [414.2, 77.8, 3295.1, 0, 163.2, 5140.5], ITF1: [1071.1, 274.3, 1115.1, 0, 29.6, 1482.8],
  ITF2: [87.7, 406.9, 256.0, 0, 47.0, 1169.9], ITF3: [1325.7, 2177.0, 1524.6, 0, 239.5, 2799.8], ITF4: [4.0, 3234.8, 3626.9, 0, 334.3, 6227.3],
  ITF5: [133.6, 1504.8, 584.5, 0, 83.3, 259.1], ITF6: [833.4, 1249.1, 833.1, 0, 197.2, 3620.0], ITG1: [713.8, 2489.9, 2674.0, 0, 74.0, 4978.6],
  ITG2: [463.4, 1193.5, 1722.1, 0, 119.3, 2174.9],
};
const GEOTHERMAL_NET = 771.8;   // table 18, "di cui geotermoelettrici" (all in Toscana)

// ---------- ENTSO-E's list of metered units: four recent days. Series without an in_Domain are consumption.
async function entsoeUnits() {
  const file = path.join(ROOT, 'inputs', 'it', 'units.json');
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12), today = Math.floor(Date.now() / DAY) * DAY;
  const days = await Promise.all([5, 4, 3, 2].map(n => series(`documentType=A73&processType=A16&in_Domain=${EIC.IT}&periodStart=${stamp(today - n * DAY)}&periodEnd=${stamp(today - (n - 1) * DAY)}`)));
  const FUEL = { B01: 'Biomass', B03: 'Coal', B04: 'Gas', B05: 'Coal', B06: 'Oil', B09: 'Other', B10: 'Hydro', B11: 'Hydro', B12: 'Hydro', B16: 'Solar', B18: 'Wind', B19: 'Wind', B25: 'Storage' };
  const m = new Map();
  for (const s of days.flat()) {
    if (!s.unit || !s.in && s.out) continue;
    const u = m.get(s.unit) || { eic: s.unit, name: s.unitName, fuel: FUEL[s.psr] || 'Other', max: 0 };
    for (const [, v] of s.points) u.max = Math.max(u.max, v);
    m.set(s.unit, u);
  }
  if (m.size < 100) throw new Error(`ENTSO-E gave only ${m.size} units`);
  const list = [...m.values()].sort((a, b) => a.eic.localeCompare(b.eic));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(list));
  return list;
}

function jrcRows() {
  const lines = read('inputs/eu/jrc/JRC_OPEN_UNITS.csv').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Italy');
}
const jrcFuel = t => /^Hydro/.test(t) ? 'Hydro' : /^Wind/.test(t) ? 'Wind' : t === 'Solar' ? 'Solar' : /Gas$/.test(t) ? 'Gas' : /coal|lignite/i.test(t) ? 'Coal'
  : /Oil$/.test(t) ? 'Oil' : /Biomass|Waste/.test(t) ? 'Biomass' : 'Other';

const inRing = (x, y, r) => { let in_ = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [a, b] = r[i], [c, d] = r[j]; if ((b > y) !== (d > y) && x < (c - a) * (y - b) / (d - b) + a) in_ = !in_; } return in_; };
const inGeom = (lon, lat, g) => (g.type === 'Polygon' ? [g.coordinates] : g.coordinates).some(p => p.reduce((v, r) => v !== inRing(lon, lat, r), false));
const nearest = (lon, lat, g) => Math.min(...(g.type === 'Polygon' ? [g.coordinates] : g.coordinates).flatMap(p => p[0].map(([a, b]) => Math.hypot((lat - b) * 111, (lon - a) * 80))));
const r1 = v => Math.round(v * 10) / 10;

async function main() {
  // ---------- zones
  const nuts = JSON.parse(read('inputs/eu/nuts2_2024.geojson'));
  const region = Object.fromEntries(nuts.features.map(f => [f.properties.NUTS_ID, f.geometry]));
  const zones = {}, geoms = {}, view = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [z, [name, slug, ids]] of Object.entries(ZONES)) {
    const missing = ids.filter(i => !region[i]); if (missing.length) throw new Error('region missing: ' + missing);
    geoms[z] = ids.length > 1 ? dissolve(ids.map(i => region[i])) : region[ids[0]];
    const rings = geoRings(geoms[z], { tol: 0.8, minArea: 5 }), [cx, cy] = labelPoint(rings);
    for (const r of rings) for (const [x, y] of r) { view[0] = Math.min(view[0], x); view[1] = Math.min(view[1], y); view[2] = Math.max(view[2], x); view[3] = Math.max(view[3], y); }
    zones[z] = { name, d: pathOf(rings), cx, cy, slug };
  }
  // zone of a point: inside the outline, otherwise (a dam on the border, a quay) the nearest outline
  const zoneAt = (lat, lon) => Object.keys(geoms).find(z => inGeom(lon, lat, geoms[z]))
    || Object.entries(geoms).map(([z, g]) => [z, nearest(lon, lat, g)]).sort((a, b) => a[1] - b[1])[0][0];

  // ---------- stations: JRC plants, with ENTSO-E's units attached by generating-unit EIC
  const jrc = jrcRows(), list = await entsoeUnits(), byEic = new Map(list.map(u => [u.eic, u]));
  const plants = new Map();
  for (const r of jrc) (plants.get(r.eic_p) || plants.set(r.eic_p, []).get(r.eic_p)).push(r);
  const stations = [], entsoe = {}, matched = new Set();
  const add = (id, name, fuel, mw, lat, lon, metered) => {
    if (!lat || !lon) throw new Error('no position for ' + name);
    const zone = zoneAt(lat, lon);
    stations.push([id, ...ll(lat, lon), zone, fuel, name, Math.round(mw)]);
    for (const u of metered) { entsoe[u.eic] = id; matched.add(u.eic); }
  };
  // the fuel most of a station's metered capacity burns, as ENTSO-E reports it
  const mainFuel = units => Object.entries(units.reduce((m, u) => (m[u.fuel] = (m[u.fuel] || 0) + u.max + 1, m), {})).sort((a, b) => b[1] - a[1])[0][0];
  const skipped = [];
  for (const [id, rows] of plants) {
    const name = rows[0].name_p, [lat, lon] = MOVE[name] || [+rows[0].lat, +rows[0].lon];
    const mine = rows.filter(r => byEic.has(r.eic_g)), joined = list.filter(u => JOIN[u.eic] === name);
    const metered = [...mine.map(r => byEic.get(r.eic_g)), ...joined];
    if (metered.length) {
      // capacity: JRC's for each reporting unit, or the highest output seen where that is more (or JRC lacks the unit)
      const mw = mine.reduce((s, r) => s + Math.max(+r.capacity_g, byEic.get(r.eic_g).max), 0) + joined.reduce((s, u) => s + u.max, 0);
      add(metered.length === 1 ? metered[0].eic : id, NAMES[name] || title(name), mainFuel(metered), mw, lat, lon, metered);
      continue;
    }
    // plants without a metered unit: renewables, and thermal plants made only of units under 100 MW. A thermal plant with a
    // larger unit that ENTSO-E does not list is taken to be closed or mothballed since JRC's 2019.
    const live = rows.filter(r => r.status_g === 'COMMISSIONED' && !r.year_decommissioned), mw = live.reduce((s, r) => s + +r.capacity_g, 0);
    if (mw < 10 || !lat || !lon) continue;
    const fuel = jrcFuel(live[0].type_g), renewable = ['Hydro', 'Wind', 'Solar'].includes(fuel) || /Geothermal/.test(live[0].type_g);
    if (live[0].type_g === 'Other') continue;   // JRC does not know the fuel
    if (!renewable && live.some(r => +r.capacity_g >= 100)) { skipped.push(`${name} (${fuel} ${Math.round(mw)})`); continue; }
    add(id, NAMES[name] || title(name), fuel, mw, lat, lon, []);
  }
  for (const [name, lat, lon, eics] of BY_HAND) {
    const metered = eics.map(e => byEic.get(e)).filter(Boolean);
    if (!metered.length) { console.warn(`not in ENTSO-E's list: ${name}`); continue; }
    add(metered[0].eic, name, mainFuel(metered), metered.reduce((s, u) => s + u.max, 0), lat, lon, metered);
  }
  if (new Set(stations.map(u => u[0])).size !== stations.length) throw new Error('duplicate station ids');
  // a position that lands in another zone than the region JRC names is worth a look
  const zoneOfRegion = n => Object.keys(ZONES).find(z => ZONES[z][2].includes(n));
  for (const [id, rows] of plants) {
    const s = stations.find(u => u[0] === id || rows.some(r => entsoe[r.eic_g] === u[0])), z = zoneOfRegion(rows[0].NUTS2);
    if (s && z && s[3] !== z && s[6] >= 100) console.log(`  check: ${s[5]} (${s[6]} MW) is placed in ${s[3]}, JRC's region ${rows[0].NUTS2} is ${z}`);
  }

  // ---------- installed capacity by zone and fuel
  const cap = {};
  for (const [z, [, , ids]] of Object.entries(ZONES)) {
    const t = [0, 0, 0, 0, 0, 0];
    for (const id of ids.includes('ITH1') ? [...ids.filter(i => i !== 'ITH1' && i !== 'ITH2'), 'ITH12'] : ids) TERNA[id].forEach((v, i) => { t[i] += v; });
    const drawn = f => stations.filter(u => u[3] === z && u[4] === f).reduce((s, u) => s + u[6], 0);
    let thermal = t[5] - (t[3] ? GEOTHERMAL_NET : 0) - t[4];
    const c = {
      Hydro: t[0], Wind: t[1], Solar: t[2], Biomass: t[4], Other: t[3] ? GEOTHERMAL_NET : 0,
      Coal: drawn('Coal'), Oil: drawn('Oil'), Gas: thermal - drawn('Coal') - drawn('Oil'), Storage: drawn('Storage'),
    };
    // newer than Terna's end of 2024, or rated higher by output than by Terna: never less than what is drawn
    for (const f in c) c[f] = Math.round(Math.max(c[f], drawn(f)));
    cap[z] = Object.fromEntries(Object.entries(c).filter(([, v]) => v > 0));
  }

  const lines = LINES.map(([zone, to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone, to, label, share, x1, y1, x2, y2 }; });
  const geo = {
    cc: 'it', name: 'Italy', view: [Math.floor(view[0]), Math.floor(view[1]), Math.ceil(view[2]), Math.ceil(view[3])], zones, links: LINKS,
    units: stations, cap, lines,
    entsoe,   // ENTSO-E generating-unit EIC -> station id; server/it.mjs reads it
  };
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-it.json'), JSON.stringify(geo));

  console.log(`Italy: ${Object.keys(zones).length} zones, view ${geo.view.join(' ')} km, ${stations.length} stations, ${lines.length} lines`);
  for (const z of Object.keys(ZONES)) {
    const u = stations.filter(u => u[3] === z), m = new Set(Object.values(entsoe));
    console.log(`  ${z}: ${u.length} stations (${u.filter(u => m.has(u[0])).length} metered); drawn/installed MW: `
      + Object.entries(cap[z]).map(([f, v]) => `${f} ${u.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0)}/${v}`).join(', '));
  }
  const missed = list.filter(u => !matched.has(u.eic));
  console.log(`ENTSO-E units: ${matched.size} of ${list.length} matched to ${new Set(Object.values(entsoe)).size} stations (${list.filter(u => matched.has(u.eic) && jrc.some(r => r.eic_g === u.eic)).length} by EIC in JRC, the rest by name)`);
  console.log('  unmatched (EIC, name, fuel, highest MW seen):');
  for (const u of missed) console.log(`    ${u.eic} ${u.name} ${u.fuel} ${Math.round(u.max)}`);
  console.log(`JRC thermal plants left out as closed or mothballed: ${skipped.join(', ') || 'none'}`);
}
main().catch(e => { console.error(e); process.exitCode = 1; });
