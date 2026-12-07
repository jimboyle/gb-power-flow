// Writes data/geo-nl.json: the Netherlands' outline (one zone), its larger power stations, installed capacity by fuel,
// and the border lines (docs/COUNTRY.md).
//   node scripts/build_nl.mjs
// No Dutch station register with coordinates was found. Sources (downloads are cached in inputs/nl; delete a file there
// to fetch it again):
//   Outline    Eurostat GISCO, NUTS 2021 level 1: NL1 to NL4 merged (inputs/eu/nuts1.geojson; (c) EuroGeographics).
//              The Caribbean islands are not part of NUTS.
//   Stations   JRC Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0): gas, coal, nuclear
//              and onshore wind units with EIC codes, corrected by the hand table CHANGES below
//   Offshore   EMODnet Human Activities, "Wind farms (polygons)" (European Commission, CC BY 4.0): name, MW, outline
//   Capacity   CBS (Statistics Netherlands) StatLine, CC BY 4.0: table 86266ENG (by energy commodity) and table 82610ENG
//              (wind on land and at sea), latest year
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, dissolve } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CBS = 'https://opendata.cbs.nl/ODataApi/odata/';
const EMODNET = 'https://ows.emodnet-humanactivities.eu/wfs?service=WFS&version=2.0.0&request=GetFeature&typeNames=emodnet:windfarmspoly'
  + '&outputFormat=application/json&srsName=EPSG:4326&CQL_FILTER=' + encodeURIComponent("country='Netherlands'");

async function cached(file, url) {
  const f = path.join(ROOT, file);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const r = await fetch(url, { headers: { 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const j = await r.json();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(j));
  return j;
}

// ---------- offshore wind: [EMODnet outline name(s), name on the map, landing lat, lon, landing]. Capacity and array
// position come from EMODnet (source of every row). Landing points are approximate, from the author's knowledge.
// Farms EMODnet does not show as producing, and CBS did not yet count at the end of 2025 (Hollandse Kust West), are left out.
const BORSSELE = [51.433, 3.716, 'Borssele'], EEMSHAVEN = [53.436, 6.865, 'Eemshaven'];
const OFFSHORE = [
  [['Borssele I'], 'Borssele I', ...BORSSELE],
  [['Borssele Kavel II'], 'Borssele II', ...BORSSELE],
  [['Borssele Kavel III'], 'Borssele III', ...BORSSELE],
  [['Borssele Kavel IV'], 'Borssele IV', ...BORSSELE],
  [['Borssele Kavel V'], 'Borssele V', ...BORSSELE],
  [['Hollandse Kust (Zuid)'], 'Hollandse Kust Zuid', 51.960, 4.020, 'Maasvlakte'],
  [['Hollandse Kust (Noord)'], 'Hollandse Kust Noord', 52.490, 4.595, 'Wijk aan Zee'],
  [['Buitengaats / Gemini I'], 'Gemini (Buitengaats)', ...EEMSHAVEN],
  [['ZeeEnergie / Gemini II'], 'Gemini (ZeeEnergie)', ...EEMSHAVEN],
  [['WP Q10 / Eneco Luchterduinen'], 'Luchterduinen', 52.250, 4.435, 'Noordwijk'],
  [['OWF Egmond aan Zee'], 'Egmond aan Zee', 52.620, 4.625, 'Egmond aan Zee'],
  [['OWF Prinses Amalia'], 'Prinses Amalia', 52.463, 4.570, 'IJmuiden'],
];

// ---------- hand table: changes to JRC's 2019 rows, one row each: [JRC unit name, change, source]
const CHANGES = [
  ['Claus C', { open: true, name: 'Claus C' }, 'RWE, benelux.rwe.com "Claus C power plant": back in operation since October 2020'],
  ['Amer 9', { fuel: 'Biomass' }, 'RWE, "Amer power plant": entirely on biomass since the start of 2025'],
  ['Eemshaven A', { name: 'Eemshaven A (RWE)' }, 'RWE, "Eemshaven power plant": units A and B, 1,580 MW, hard coal and biomass'],
  ['Eemshaven B', { name: 'Eemshaven B (RWE)' }, 'RWE, "Eemshaven power plant"'],
  ['Eemshaven 10', { name: 'Magnum 10' }, 'RWE, "Magnum power station": 1,410 MW of gas-fired combined cycle at Eemshaven'],
  ['Eemshaven 20', { name: 'Magnum 20' }, 'RWE, "Magnum power station"'],
  ['Eemshaven 30', { name: 'Magnum 30' }, 'RWE, "Magnum power station"'],
  ['Moerdijk 2', { mw: 426 }, 'RWE, "Moerdijk power plant": Moerdijk II 426 MW net; unit I mothballed 2018'],
  ['Swentibold 1', { mw: 230 }, 'RWE, "Swentibold power plant": 230 MW, natural gas'],
  ['Hemweg 8', { drop: true }, 'Wikipedia "List of power stations in the Netherlands": the coal unit Hemweg 8 closed in December 2019'],
  ['Hemweg 9', { fuel: 'Gas' }, "Author's knowledge, not checked online: Hemweg 9 is a gas-fired combined cycle (JRC says coal)"],
  ['Maasvlakte 3', { name: 'Maasvlakte MPP3' }, 'Wikipedia "List of power stations in the Netherlands": MPP3, 1,070 MW coal (Uniper)'],
  ['MVL380 Centrale Rotterdam 1', { name: 'Onyx Rotterdam' }, 'Wikipedia "List of power stations in the Netherlands": 731 MW coal; present status not confirmed'],
  ['Rijmond 1', { drop: true }, 'Same plant as JRC\'s "Rijnmond I"; Wikipedia lists one Rijnmond station of about 800 MW'],
  ['Sloecentrale unit 10', { name: 'Sloe 10' }, 'JRC (name only)'],
  ['GDFSUEZ_NL_EC-22', { name: 'Bergum EC-22' }, "JRC (position); the name Bergum is from the author's knowledge"],
  ['MK11 50kV', { name: 'Merwedekanaal 11' }, 'JRC (name only)'],
  ['ENECOGEN-U10', { name: 'Enecogen', mw: 844 }, "ENTSO-E 16.1.A meters both units as one, \"ENECOGEN-U10\" (918 MW seen): drawn as one station of JRC's two 422 MW"],
  ['ENECOGEN-U20', { drop: true }, 'Counted in the row above'],
  ['Westereems 2 Tennet', { name: 'Westereems wind farm' }, 'JRC (name only)'],
];
// ---------- ENTSO-E per-unit output (16.1.A) whose unit code is not a station's id: unit EIC -> station id, for
// server/nl.mjs. REC-A, REC-B and REC-X are the three units of the Rijnmond Energy Center, JRC's "Rijnmond I" (matched on
// the names ENTSO-E gives).
const A73 = { '49W0000000001136': '49W000000000057R', '49W0000000001144': '49W000000000057R', '49W0000000001152': '49W000000000057R' };

const FUEL = { 'Fossil Gas': 'Gas', 'Fossil Hard coal': 'Coal', 'Nuclear': 'Nuclear', 'Wind Onshore': 'Wind' };

function jrcRows() {
  const lines = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Netherlands');
}

async function capacity() {
  const periods = (await cached('inputs/nl/cbs-periods.json', CBS + '86266ENG/Periods')).value;
  const year = periods.at(-1);
  const q = filter => `/TypedDataSet?$filter=${encodeURIComponent(filter)}`;
  const all = (await cached('inputs/nl/cbs-capacity.json', CBS + '86266ENG' + q(`Periods eq '${year.Key}' and CentralDecentralProduction eq 'E007022'`))).value;
  const renew = (await cached('inputs/nl/cbs-renewable.json', CBS + '82610ENG' + q(`Periods eq '${year.Key}'`))).value;
  const need = (rows, key, code, col) => { const v = rows.find(r => r[key].trim() === code)?.[col]; if (!(v > 0)) throw new Error(`CBS has no capacity for ${code} in ${year.Title}`); return v; };
  const c = code => need(all, 'EnergyCommodities', code, 'ElektricalCapacityMW_7');
  const total = c('T001027'), coal = c('E006461'), gas = c('E006560'), water = c('E006587'), solar = c('E006589'), wind = c('E006588'), others = c('E006622'),
    nuclear = c('E006602'), batteries = c('E006607'), expansion = c('E007262');
  // CBS leaves biomass and the other non-renewable fuels blank; the map gets what is left of the total as Biomass
  const cap = { Gas: gas, Coal: coal, Nuclear: nuclear, Wind: wind, Solar: solar, Hydro: water, Storage: batteries, Biomass: total - coal - gas - water - solar - wind - others, Other: expansion };
  const offshore = need(renew, 'EnergySourcesTechniques', 'E006638', 'ElectricalCapacityEndOfYear_8');
  return { cap, offshore, year: year.Title };
}

async function main() {
  // ---------- outline
  const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts1.geojson'), 'utf8'));
  const parts = ['NL1', 'NL2', 'NL3', 'NL4'].map(id => nuts.features.find(f => f.properties.NUTS_ID === id).geometry);
  const rings = geoRings(dissolve(parts), { tol: 0.6, minArea: 3 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(v => Math.round(v));

  // ---------- stations from JRC
  const units = [], used = new Set(); let n = 0;
  for (const r of jrcRows()) {
    const change = CHANGES.find(c => c[0] === r.name_g || (r.name_g === 'NA' && c[0] === r.name_p));
    const ch = change?.[1] || {};
    if (change) used.add(change[0]);
    if (ch.drop || (r.status_g !== 'COMMISSIONED' && !ch.open)) continue;
    if (r.type_g === 'Wind Offshore') continue;
    const fuel = ch.fuel || FUEL[r.type_g], mw = ch.mw || +r.capacity_g;
    if (!fuel) throw new Error(`no fuel for JRC type ${r.type_g}`);
    if (!(mw >= 10)) continue;
    const name = ch.name || (r.name_g === 'NA' ? r.name_p : r.name_g);
    units.push([r.eic_g || r.eic_p || `NL-${++n}`, ...ll(+r.lat, +r.lon), '_NL', fuel, name, Math.round(mw * 10) / 10]);
  }
  for (const c of CHANGES) if (!used.has(c[0])) throw new Error('no JRC row for ' + c[0]);

  // ---------- offshore wind from EMODnet
  const emod = (await cached('inputs/nl/emodnet-windfarms.json', EMODNET)).features;
  for (const [names, label, lat, lon, landing] of OFFSHORE) {
    const farms = names.map(nm => emod.find(f => f.properties.name === nm));
    if (farms.some(f => !f)) throw new Error('EMODnet no longer lists ' + names.join(', '));
    const points = farms.flatMap(f => f.geometry.coordinates.flat(f.geometry.type === 'MultiPolygon' ? 2 : 1));
    const mid = i => { const v = points.map(p => p[i]); return (Math.min(...v) + Math.max(...v)) / 2; };
    units.push([`NL-${++n}`, ...ll(mid(1), mid(0)), '_NL', 'Wind', label, farms.reduce((s, f) => s + f.properties.power_mw, 0), ...ll(lat, lon), landing]);
  }
  if (new Set(units.map(u => u[0])).size !== units.length) throw new Error('duplicate station ids');

  // ---------- installed capacity by fuel, MW
  const { cap, offshore, year } = await capacity();
  for (const f in cap) cap[f] = Math.round(cap[f]);

  // ---------- border lines: [to, label, share of that country's flow, own lat, lon, far lat, lon]. Substation positions
  // are approximate (author's knowledge); shares are indicative, used when a flow does not say which line it is on.
  // The map keeps Belgium's, Germany's and Denmark's own lines (be, de, dk come before nl) and these for Norway.
  // BritNed to Great Britain is left out: Elexon meters it.
  const B = [
    ['_BE', 'Borssele / Rilland – Zandvliet', 0.5, 51.433, 3.716, 51.370, 4.248],
    ['_BE', 'Maasbracht – Van Eyck', 0.5, 51.152, 5.886, 51.121, 5.774],
    ['_DETEN', 'Meeden – Diele', 0.25, 53.140, 6.930, 53.125, 7.310],
    ['_DEAMP', 'Hengelo – Gronau', 0.28, 52.270, 6.760, 52.210, 7.030],
    ['_DEAMP', 'Doetinchem – Wesel', 0.25, 51.970, 6.290, 51.650, 6.600],
    ['_DEAMP', 'Maasbracht – Selfkant', 0.22, 51.150, 5.890, 51.000, 6.050],
    ['_NO2', 'NorNed (Eemshaven – Feda)', 1, 53.436, 6.865, 58.270, 6.860],
    ['_DK1', 'COBRAcable (Eemshaven – Endrup)', 1, 53.436, 6.865, 55.523, 8.700],
  ];
  const lines = B.map(([to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone: '_NL', to, label, share, x1, y1, x2, y2 }; });

  const geo = { cc: 'nl', name: 'Netherlands', view, zones: { _NL: { name: 'Netherlands', d: pathOf(rings), cx, cy, slug: 'netherlands' } }, links: [], units, cap: { _NL: cap }, lines, a73: A73 };
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-nl.json'), JSON.stringify(geo));

  console.log(`Netherlands: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  const sum = list => Math.round(list.reduce((s, u) => s + u[6], 0));
  const sea = units.filter(u => u.length === 10);
  console.log(`Stations: ${units.length} (${sum(units)} MW): ${units.length - sea.length} from JRC, ${sea.length} offshore wind areas from EMODnet (${sum(sea)} MW; CBS ${year}: ${offshore} MW at sea)`);
  for (const f of Object.keys(cap)) console.log(`  ${f}: installed ${cap[f]} MW (CBS ${year}), drawn ${sum(units.filter(u => u[4] === f))} MW`);
  console.log(`Border lines: ${lines.length}`);
}
main().catch(e => { console.error(e); process.exit(1); });
