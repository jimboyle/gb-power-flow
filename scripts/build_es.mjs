// Writes data/geo-es.json: Spain's mainland zone (_ES), the Balearic and Canary systems as island zones without data,
// stations, installed capacity by fuel and the border lines (docs/COUNTRY.md). Nothing is downloaded: it reads inputs/eu.
//   node scripts/build_es.mjs
// Sources:
//   Outlines   Eurostat GISCO, NUTS 2024 level 2 (inputs/eu/nuts2_2024.geojson; (c) EuroGeographics). Ceuta and Melilla,
//              in Africa with their own small systems, are left out.
//   Stations   JRC Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0), brought up to date
//              with the tables below, then a hand table of large plants it lacks or gives no position for
//   Capacity   Red Eléctrica (REE), monthly bulletin, September 2026, peninsular installed capacity (CAP below)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, dissolve } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------- installed capacity, peninsular system, MW. REE publishes no keyless API for it (the apidatos widget
// "potencia-instalada" answered 404), so the figures are copied from
// https://www.ree.es/sites/default/files/publication/2026/10/downloadable/boletin-mensual-septiembre-2026.pdf, page 4:
// total 139,048 MW, shared as nuclear 5.1%, coal 0.9%, combined cycle 17.7%, steam turbine 0.4%, cogeneration 3.7%,
// non-renewable waste 0.3%, renewable waste 0.1%, wind 23.7%, hydro 12.3%, solar PV 33.5%, solar thermal 1.7%, other
// renewables 0.8%. Storage comes on top: 3,427 MW (a national figure for the end of 2025, REE press release
// https://www.ree.es/sites/default/files/2026-03/1103_NP_ISE_2025.pdf), split into 3,331 MW of pure pumped storage, which
// is from the author's knowledge and not checked, and batteries as the rest.
// The grouping into the map's fuels follows server/es.mjs.
const TOTAL = 139048, PUMPED = 3331, STORAGE = 3427;
const pc = p => TOTAL * p / 100;
const CAP = {
  Wind: pc(23.7), Hydro: pc(12.3) + PUMPED, Solar: pc(33.5 + 1.7), Nuclear: pc(5.1), Gas: pc(17.7 + 0.4),
  Coal: pc(0.9), Biomass: pc(0.8), Other: pc(3.7 + 0.3 + 0.1), Storage: STORAGE - PUMPED,
};

// ---------- what has changed since JRC's 2019 list. Source of both tables: the author's knowledge of the closures and
// conversions. As a check, the coal units kept (Aboño 1, Los Barrios, Soto de Ribera 3) add up to REE's 2026 coal
// capacity, and the nuclear units to its nuclear capacity.
const CLOSED = new Set(['ANLLARES', 'COMPOSTI 4', 'COMPOSTI 5', 'CTCOMPOS 2', 'CTCOMPOS 3', 'ELCOGAS', 'ESCUCHA', 'FOIX', 'GUARDO 1', 'GUARDO 2',
  'LADA 4', 'LITORAL 1', 'LITORAL 2', 'MEIRAMA', 'NARCEA 2', 'NARCEA 3', 'P.G.RODR 1', 'P.G.RODR 2', 'P.G.RODR 3', 'P.G.RODR 4', 'PUENTENUEV',
  'PUERTOLLAN', 'ROBLA 1', 'ROBLA 2', 'S.M.GAROÑA', 'SAICA', 'SOTORIBE 2', 'TERUEL 1', 'TERUEL 2', 'TERUEL 3', 'TFSEDAE']);
const REFUEL = { 'ABOÑO 2': 'Gas', 'FREPP1': 'Other', 'FREPP2': 'Other' };   // Aboño 2 is now a gas-fired steam turbine (REE press release above); FREPP is refinery cogeneration
// positions JRC has wrong, by plant or unit name: [lat, lon]
const FIX = {
  'SANTURCE 4': [43.339, -3.050],   // JRC has the longitude's sign wrong
  'ESC IBER 6': [37.575, -0.955],   // Escombreras 6, at Cartagena; JRC puts it in Aragón
  'VILLALC 21': [41.491, -6.085],   // Villalcampo, beside its other units; JRC puts it near Valencia
};
// names to show, by the first pattern that matches the plant's JRC name or one of its unit names
const NAMES = [
  [/^ABOÑO 1/, 'Aboño 1'], [/^ABOÑO 2/, 'Aboño 2'], [/^ACECA 3/, 'Aceca 3'], [/^ACECA ?4/, 'Aceca 4'], [/^ALG3/, 'Algeciras 3'], [/^ALMARAZ (\d)/, 'Almaraz $1'],
  [/^AMBI/, 'Amorebieta'], [/^ARCOS(\d)/, 'Arcos $1'], [/^ARRUBAL(\d)/, 'Arrúbal $1'], [/^ASCO (\d)/, 'Ascó $1'], [/^BAHI/, 'Bahía de Bizkaia'], [/^BARRIOS/, 'Los Barrios'],
  [/^BESOS (\d)/, 'Besòs $1'], [/^CAMPGIB(\d)/, 'Campo de Gibraltar $1'], [/^CASTEJO(\d)/, 'Castejón $1'], [/^CASTELLO (\d)/, 'Castellón $1'], [/^CASTELNOU/, 'Castelnou'],
  [/^COFRENTES/, 'Cofrentes'], [/^COLON/, 'Cristóbal Colón 4'], [/^ESC CART (\d)/, 'Cartagena $1'], [/^ESC GDF (\d)/, 'Escombreras $1'], [/^ESC IBER/, 'Escombreras 6'], [/^ESCCC1/, 'Escombreras 1'],
  [/^ESCAT3/, 'Escatrón 3'], [/^MALA1/, 'Málaga'], [/^P\.G\.RODR 5/, 'As Pontes (gas)'], [/^PALOS(\d)/, 'Palos $1'], [/^PBCN(\d)/, 'Port de Barcelona $1'],
  [/^PVENT(\d)/, 'Plana del Vent $1'], [/^SABON/, 'Sabón 3'], [/^SAGU(\d)/, 'Sagunto $1'], [/^SANROQUE(\d)/, 'San Roque $1'], [/^SANTURCE/, 'Santurtzi 4'],
  [/^SOTO5/, 'Soto de Ribera 5'], [/^SOTORIBE (\d)/, 'Soto de Ribera $1'], [/^TARRAG IB/, 'Tarragona Power'], [/^TARRAG/, 'Tarragona'], [/^TRILLO/, 'Trillo'], [/^VANDELLOS/, 'Vandellòs 2'],
  [/^FREPP/, 'Bilbao refinery cogeneration'], [/^REPPLL/, 'Puertollano refinery gas'],
  // hydro
  [/^AGUAYO/, 'Aguayo (pumped)'], [/^BOLARQUE/, 'Bolarque (pumped)'], [/^GUILLENA/, 'Guillena (pumped)'], [/^MORALET/, 'Moralets (pumped)'], [/^SALLENT/, 'Sallente (pumped)'],
  [/^TAJOENC/, 'Tajo de la Encantada (pumped)'], [/^MUELA|^CORTES/, 'Cortes – La Muela'], [/^VLLRINO/, 'Villarino'], [/^ALDEA/, 'Aldeadávila'], [/^SAUCE|^SA1\d/, 'Saucelle'],
  [/^RIC/, 'Ricobayo'], [/^CASTRO|^CA1\d/, 'Castro'], [/^VILLALC|^VC1\d/, 'Villalcampo'], [/^CEDILLO/, 'Cedillo'], [/^JM\.ORIOL/, 'José María de Oriol (Alcántara)'],
  [/^GGALAN/, 'Gabriel y Galán'], [/^GJO/, 'Guijo de Granadilla'], [/^VCN/, 'Valdecañas'], [/^TOJ/, 'Torrejón'], [/^ACC|^AZU/, 'Azután'], [/^S\.EST|^EST/, 'San Esteban'],
  [/^BELESAR/, 'Belesar'], [/^PEA/, 'Os Peares'], [/^BIB/, 'Bibei'], [/^CON\d/, 'Conso'], [/^SOUTELO/, 'Soutelo'], [/^SOU\d/, 'Soutelo 2'], [/^SOB/, 'Sobradelo'], [/^ALB/, 'Albarellos'],
  [/^VEL/, 'Velle'], [/^JAR/, 'Jares'], [/^IP\d/, 'Ip (pumped)'], [/^CFR/, 'Cofrentes hydro'], [/^AGV/, 'Agavanzal'], [/^VAP/, 'Valparaíso'], [/^CER/, 'Cernadilla'],
  [/^STE/, 'Santa Teresa'], [/^AMD/, 'Almadenes'], [/^BEN/, 'Benagéber'],
  // solar thermal and photovoltaic
  [/^ANDASO/, 'Andasol'], [/^SOLABE/, 'Solaben'], [/^SOLACO/, 'Solacor'], [/^SOLN/, 'Solnova'], [/^HELIOS/, 'Helios'], [/^HELIO\d/, 'Helioenergy'], [/^EXTR/, 'Extresol'],
  [/^ASTE1/, 'Aste'], [/^TERSOL/, 'Termosol'], [/^PALMASAETI/, 'Palma del Río – Saetilla'], [/^ARENALE/, 'Arenales'], [/^ASTEXO/, 'Astexol'], [/^CASABLA/, 'Casablanca'],
  [/^ORELLAN/, 'Orellana'], [/^PULLANO/, 'Puertollano solar'], [/^SGUZMAN/, 'Guzmán'], [/^ENEVILL/, 'Villena solar'], [/^DEHESA/, 'La Dehesa'], [/^AFRICA/, 'La Africana'],
  [/^CTO\d/, 'Compuerto'], [/^GUADALI/, 'Guadalén'], [/^SPR\d/, 'SPR hydro'], [/^VLB\d/, 'VLB hydro'],   // the last two: JRC's code only
];

// ---------- large plants JRC lacks, or lists without a position (company totals), or that are newer than it. Source of
// every row: the author's knowledge of the plant and the town or dam it stands at; capacities are nominal and positions
// approximate (a few km). Not checked against a register: MITECO's register has no coordinates.
// [name, fuel, MW, lat, lon]
const HAND = [
  ['Mequinenza', 'Hydro', 384, 41.368, 0.276], ['Riba-roja', 'Hydro', 263, 41.253, 0.491], ['Salime', 'Hydro', 160, 43.217, -6.810],
  ['Frieira', 'Hydro', 154, 42.150, -8.175], ['Tavascan', 'Hydro', 150, 42.650, 1.255], ['Tanes', 'Hydro', 133, 43.213, -5.403],
  ['Castrelo', 'Hydro', 130, 42.293, -8.090], ['García de Sola', 'Hydro', 110, 39.165, -5.190], ['Canelles', 'Hydro', 108, 41.977, 0.612], ['Cíjara', 'Hydro', 102, 39.343, -4.995],
  ['Francisco Pizarro', 'Solar', 553, 39.590, -5.760], ['Núñez de Balboa', 'Solar', 391, 38.370, -6.190], ['Mula', 'Solar', 450, 38.050, -1.430],
  ['Ceclavín', 'Solar', 328, 39.800, -6.790], ['Talasol', 'Solar', 300, 39.680, -6.300], ['Don Rodrigo', 'Solar', 175, 37.250, -5.750],
  ['Gecama', 'Wind', 312, 39.720, -2.180], ['El Andévalo', 'Wind', 292, 37.620, -7.250], ['Maranchón', 'Wind', 208, 41.050, -2.210],
];

// ---------- ENTSO-E per-unit output (16.1.A) for the hand-table plants: station name -> unit code, matched on the unit name
// ENTSO-E gives (PIZARRO, NBALBOA, UF MULA, TALASOL, RODRI, GECAMA). The code becomes the station's id.
const HAND_EIC = {
  'Francisco Pizarro': '18W000000000N9F7', 'Núñez de Balboa': '18W000000000H02A', 'Mula': '18W000000000F3CQ',
  'Talasol': '18W000000000JQVE', 'Don Rodrigo': '18W000000000AI2L', 'Gecama': '18W000000000NXBH',
};

const FUEL = { 'Nuclear': 'Nuclear', 'Fossil Gas': 'Gas', 'Fossil Hard coal': 'Coal', 'Fossil Brown coal/Lignite': 'Coal', 'Solar': 'Solar', 'Wind Onshore': 'Wind',
  'Biomass': 'Biomass', 'Waste': 'Other', 'Fossil Coal-derived gas': 'Other', 'Geothermal': 'Other', 'Hydro Water Reservoir': 'Hydro', 'Hydro Pumped Storage': 'Hydro', 'Hydro Run-of-river and poundage': 'Hydro' };

function jrcRows() {
  const lines = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Spain' && +r.lat && +r.lon);
}
const nameOf = rows => {
  const tries = rows.flatMap(r => [r.name_p, r.name_g]).filter(n => n && n !== 'NA');
  for (const [re, label] of NAMES) { const hit = tries.find(n => re.test(n)); if (hit) { const m = re.exec(hit); return label.replace('$1', m[1] ?? ''); } }
  const raw = rows[0].name_p || rows[0].name_g.replace(/\d+$/, '');
  return raw.length > 4 ? raw[0] + raw.slice(1).toLowerCase() : raw;
};

function stations() {
  // one row per generator: JRC repeats some under two plant names (La Muela)
  const rows = [...new Map(jrcRows().filter(r => r.status_g !== 'DECOMMISSIONED' && !CLOSED.has(r.name_p)).map(r => [r.eic_g, r])).values()];
  const groups = [];
  for (const r of rows) {
    const fix = FIX[r.name_p] || FIX[r.name_g], [lat, lon] = fix || [+r.lat, +r.lon], fuel = REFUEL[r.name_p] || REFUEL[r.name_g] || FUEL[r.type_g];
    if (!fuel) throw new Error('JRC fuel not mapped: ' + r.type_g);
    // a station is the generators of one fuel within about 600 m; two named plants on one site stay apart unless hydro; each reactor stays apart
    const same = g => fuel !== 'Nuclear' && g.fuel === fuel && Math.hypot((g.lat - lat) * 111, (g.lon - lon) * 85) < 0.6 && (fuel === 'Hydro' || g.rows[0].name_p === r.name_p);
    let g = groups.find(same);
    if (!g) groups.push(g = { fuel, lat, lon, rows: [] });
    g.rows.push(r);
  }
  return groups;
}

function main() {
  // ---------- outlines
  const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts2_2024.geojson'), 'utf8')).features.filter(f => f.properties.CNTR_CODE === 'ES');
  const APART = ['ES53', 'ES63', 'ES64', 'ES70'];
  const outline = ids => geoRings(dissolve(nuts.filter(f => ids(f.properties.NUTS_ID)).map(f => f.geometry)), { tol: 1, minArea: 6 });
  const main = outline(id => !APART.includes(id)), balearic = outline(id => id === 'ES53'), canary = outline(id => id === 'ES70');
  const [cx, cy] = labelPoint(main);
  // Island zones carry the mainland's label point: the map uses their cx, cy only to average the position of the
  // country's name, which would otherwise fall in the Atlantic.
  const zones = {
    _ES: { name: 'Spain', d: pathOf(main), cx, cy, slug: 'spain' },
    _ES53: { name: 'Balearic Islands', d: pathOf(balearic), cx, cy, slug: 'balearic-islands', island: true },
    _ES70: { name: 'Canary Islands', d: pathOf(canary), cx, cy, slug: 'canary-islands', island: true },
  };
  // The view the map flies to: the mainland and the Balearics. The Canaries, 1,000 km south-west, are drawn at their true
  // place but left out of it, or the mainland would be tiny.
  const pts = [...main, ...balearic].flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys)), Math.ceil(Math.max(...xs)), Math.ceil(Math.max(...ys))];

  // ---------- stations of 10 MW or more
  const units = [], ids = new Set();
  const a73 = {};   // a generator's EIC code -> the station it is drawn in, where they differ (server/es.mjs)
  const groups = stations();
  const stationCodes = new Map(); for (const g of groups) { const p = g.rows[0].eic_p; stationCodes.set(p, (stationCodes.get(p) || 0) + 1); }
  for (const g of groups) {
    const mw = g.rows.reduce((s, r) => s + +r.capacity_g, 0);
    if (!(mw >= 10)) continue;
    // id: the generator's EIC code; for a station of several, its plant code if no other station shares it, else its first generator's
    const first = g.rows.map(r => r.eic_g).sort()[0], plant = g.rows[0].eic_p;
    let id = g.rows.length > 1 && stationCodes.get(plant) === 1 ? plant : first;
    if (ids.has(id)) id = first;
    ids.add(id);
    for (const r of g.rows) if (r.eic_g !== id) a73[r.eic_g] = id;
    units.push([id, ...ll(g.lat, g.lon), '_ES', g.fuel, nameOf(g.rows), Math.round(mw)]);
  }
  const fromJrc = units.length;
  HAND.forEach(([name, fuel, mw, lat, lon], i) => units.push([HAND_EIC[name] || `ES-${i + 1}`, ...ll(lat, lon), '_ES', fuel, name, mw]));
  if (new Set(units.map(u => u[0])).size !== units.length) throw new Error('duplicate station ids');
  units.sort((a, b) => b[6] - a[6]);

  // ---------- border lines: [to, label, share, own substation lat/lon, far substation lat/lon]. Source: the author's
  // knowledge of the interconnectors; substation positions approximate. Shares are indicative, roughly by line rating.
  // Spain lists the French border (es comes before fr). The Balearic cable is domestic and not a border.
  const B = [
    ['_FR76', 'Santa Llogaia – Baixas (HVDC)', 0.45, 42.236, 2.940, 42.747, 2.810],
    ['_FR76', 'Vic – Baixas', 0.20, 41.940, 2.260, 42.747, 2.810],
    ['_FR76', 'Biescas – Pragnères', 0.07, 42.628, -0.322, 42.826, 0.010],
    ['_FR75', 'Hernani – Argia', 0.20, 43.265, -1.975, 43.420, -1.470],
    ['_FR75', 'Arkale – Argia', 0.08, 43.310, -1.865, 43.420, -1.470],
    ['PT', 'Cartelle – Alto Lindoso', 0.15, 42.250, -8.020, 41.870, -8.205],
    ['PT', 'Aldeadávila – Lagoaça', 0.30, 41.212, -6.680, 41.195, -6.760],
    ['PT', 'Saucelle – Pocinho', 0.07, 41.043, -6.800, 41.135, -7.115],
    ['PT', 'Cedillo – Falagueira', 0.13, 39.665, -7.530, 39.525, -7.700],
    ['PT', 'Brovales – Alqueva', 0.15, 38.350, -6.700, 38.200, -7.495],
    ['PT', 'Puebla de Guzmán – Tavira', 0.20, 37.610, -7.250, 37.170, -7.700],
    ['MA', 'Puerto de la Cruz – Fardioua (two subsea cables)', 1, 36.090, -5.630, 35.870, -5.540],
    ['AD', 'Adrall – Andorra', 1, 42.330, 1.400, 42.465, 1.495],
  ];
  const lines = B.map(([to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone: '_ES', to, label, share, x1, y1, x2, y2 }; });

  const cap = Object.fromEntries(Object.entries(CAP).map(([f, v]) => [f, Math.round(v)]));
  const geo = { cc: 'es', name: 'Spain', view, zones, links: [], units, cap: { _ES: cap }, lines, a73 };
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-es.json'), JSON.stringify(geo));

  console.log(`Spain: rings mainland ${main.length}, Balearic ${balearic.length}, Canary ${canary.length}; view ${view.join(' ')} km`);
  console.log(`Stations: ${units.length} (${units.reduce((s, u) => s + u[6], 0)} MW): ${fromJrc} from JRC, ${HAND.length} by hand`);
  for (const f of Object.keys(cap)) { const d = units.filter(u => u[4] === f); console.log(`  ${f}: installed ${cap[f]} MW, drawn ${d.reduce((s, u) => s + u[6], 0)} MW in ${d.length}`); }
  console.log(`Border lines: ${lines.length}`);
}
main();
