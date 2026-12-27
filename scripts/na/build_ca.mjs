// Writes data/na/geo-ca.json: Canada's provinces (zones), power stations, installed capacity by fuel, interties to the US
// and the links between provinces (docs/NA.md, docs/COUNTRY.md's geo format).
//   node scripts/na/build_ca.mjs [--list]
// Sources (downloads are cached in inputs/na/ca/dl; delete a file there to fetch it again):
//   Outlines      Statistics Canada, 2021 Census cartographic boundary file, provinces and territories (map service).
//                 Open Government Licence - Canada
//   Stations      NACEI (the three governments' joint energy maps), power plants of 100 MW or more and renewable plants of
//                 1 MW or more, 2017 edition, from NRCan's download site. Open Government Licence - Canada
//   Wind          NRCan, Canadian Wind Turbine Database (turbine by turbine). Open Government Licence - Canada
//   Alberta       AESO, Current Supply Demand report: the list of generating assets and their maximum capability
//   Ontario       IESO, Generator Output and Capability report: the list of transmission-connected generators
//   Capacity      Statistics Canada table 25-10-0022-01, installed capacity by province and type of generator.
//                 Open Government Licence - Canada
//   Interties     NACEI, electric transmission border crossings, 2017
// Positions marked [lat, lon] in the tables below are approximate (a few km), from the author's knowledge of the town or
// industrial site the operator's name points to; they are for stations no source above places.
import fs from 'node:fs';
import path from 'node:path';
import { unzip, xlsx, unxml } from './xlsx.mjs';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, area } from '../na_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DL = path.join(ROOT, 'inputs/na/ca/dl');
const NRCAN = 'https://ftp.maps.canada.ca/pub/nacei_cnaie/energy_infrastructure/';
const URLS = {
  'prov.geojson': 'https://geo.statcan.gc.ca/geo_wa/rest/services/2021/Cartographic_boundary_files/MapServer/0/query?where=1%3D1&outFields=*&outSR=4326&maxAllowableOffset=0.02&geometryPrecision=3&f=geojson',
  'big.xlsx': NRCAN + 'PowerPlantsAllGE100MW_NorthAmerica_201708.xlsx',
  'renew.xlsx': NRCAN + 'PowerPlantsRenewGE1MW_NorthAmerica_201708.xlsx',
  'crossings.xlsx': NRCAN + 'BorderCrossingsElectricity_NorthAmerica_201708.xlsx',
  'wind.xlsx': 'https://ftp.cartes.canada.ca/pub/nrcan_rncan/Wind-energy_Energie-eolienne/wind_turbines_database/Wind_Turbine_Database_en.xlsx',
  'capacity.zip': 'https://www150.statcan.gc.ca/n1/tbl/csv/25100022-eng.zip',
  'aeso-csd.csv': 'http://ets.aeso.ca/ets_web/ip/Market/Reports/CSDReportServlet?contentType=csv',
  'ieso-gen.xml': 'https://reports-public.ieso.ca/public/GenOutputCapability/PUB_GenOutputCapability.xml',
};

async function file(name) {
  const f = path.join(DL, name);
  if (!fs.existsSync(f)) {
    const r = await fetch(URLS[name], { signal: AbortSignal.timeout(180000), headers: { 'User-Agent': 'power-flow map' } });
    if (!r.ok) throw new Error(`${r.status} ${URLS[name]}`);
    fs.mkdirSync(DL, { recursive: true });
    fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
  }
  return fs.readFileSync(f);
}

// ---------- provinces
const PROV = { 59: ['_BC', 'British Columbia'], 48: ['_AB', 'Alberta'], 47: ['_SK', 'Saskatchewan'], 46: ['_MB', 'Manitoba'], 35: ['_ON', 'Ontario'], 24: ['_QC', 'Québec'],
  13: ['_NB', 'New Brunswick'], 12: ['_NS', 'Nova Scotia'], 11: ['_PE', 'Prince Edward Island'], 10: ['_NL', 'Newfoundland and Labrador'],
  60: ['_YT', 'Yukon'], 61: ['_NT', 'Northwest Territories'], 62: ['_NU', 'Nunavut'] };
const ISLANDS = ['_NT', '_NU'];   // territories with no data: drawn only (Yukon Energy reports _YT)
const zoneOfName = n => Object.values(PROV).find(p => p[1].replace('é', 'e') === n.replace('é', 'e'))?.[0];

const inside = (rings, [x, y]) => rings.reduce((v, r) => r.reduce((o, [ax, ay], i) => { const [bx, by] = r.at(i - 1); return (ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax ? !o : o; }, v), false);
function label(rings) { // labelPoint, or else the middle of the widest stretch inside the largest ring
  const p = labelPoint(rings);
  if (inside(rings, p)) return p;
  const big = rings.reduce((a, b) => (area(b) > area(a) ? b : a)), ys = big.map(q => q[1]), y = (Math.min(...ys) + Math.max(...ys)) / 2;
  const xs = big.flatMap(([ax, ay], i) => { const [bx, by] = big.at(i - 1); return (ay > y) !== (by > y) ? [(bx - ax) * (y - ay) / (by - ay) + ax] : []; }).sort((a, b) => a - b);
  let best = [0, p[0]];
  for (let i = 0; i + 1 < xs.length; i += 2) if (xs[i + 1] - xs[i] > best[0]) best = [xs[i + 1] - xs[i], (xs[i] + xs[i + 1]) / 2];
  return [Math.round(best[1] * 10) / 10, Math.round(y * 10) / 10];
}

// ---------- names
const plain = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const key = s => plain(s).replace(/\(.*?\)|#\s*\d+|[*^]/g, ' ').replace(/\b(wind|farm|solar|project|power|facility|park|energy|cent(re|er)|generating|station|cogen(eration)?|gs|hydro|plant|phase|lp|electric)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
const slug = s => plain(s).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const FUEL = { 'natural gas': 'Gas', coal: 'Coal', petroleum: 'Oil', nuclear: 'Nuclear', hydroelectric: 'Hydro', 'pumped storage': 'Hydro', 'pumped-storage hydroelectric': 'Hydro', solar: 'Solar', wind: 'Wind', biomass: 'Biomass', tidal: 'Other', geothermal: 'Other', other: 'Other' };

// NACEI stations closed since 2017, or converted (dropped by name; the converted ones are added again below)
const CLOSED = /^(dalhousie|courtenay bay|burrard|thunder ?bay|nanticoke|lambton|gentilly|atikokan coal|h ?r milner|battle river|sundance|keephills|genesee|sheerness)( |$)/;

// Stations newer than NACEI 2017, or missing from it: [zone, name, fuel, MW, lat, lon]. Capacities as the owner states.
const ADD = [
  ['_BC', 'Site C', 'Hydro', 1100, 56.196, -120.913],            // BC Hydro, in service 2024-25
  ['_MB', 'Keeyask', 'Hydro', 695, 56.346, -94.138],             // Manitoba Hydro, 2021-22
  ['_NL', 'Muskrat Falls', 'Hydro', 824, 53.247, -60.773],       // NL Hydro, 2020-21
  ['_QC', 'Romaine-4', 'Hydro', 245, 51.300, -63.430],           // Hydro-Québec, 2022
  ['_SK', 'Chinook', 'Gas', 353, 50.680, -109.350],              // SaskPower, Swift Current area, 2019
  ['_SK', 'Great Plains', 'Gas', 377, 50.270, -107.750],         // SaskPower, Moose Jaw area, 2024
  ['_NB', 'Bayside', 'Gas', 277, 45.274, -66.030],               // Saint John
];
const NAME_ON_MAP = { 'Churchill Falls': /churchill falls/i };

// ---------- Alberta (AESO). Assets are grouped into stations by name; SITE renames or merges groups and places those
// that NACEI and the turbine database do not: [pattern on the asset's name, station name, lat, lon or nothing]
const AB_SITE = [
  [/^genesee/i, 'Genesee', 53.343, -114.303], [/^keephills/i, 'Keephills', 53.448, -114.450], [/^sundance/i, 'Sundance', 53.508, -114.556],
  [/^sheerness/i, 'Sheerness', 51.470, -111.780], [/^battle river/i, 'Battle River', 52.468, -112.134], [/^cloverbar/i, 'Clover Bar', 53.578, -113.357],
  [/^crossfield/i, 'Crossfield', 51.397, -114.055], [/^h\.?r\. milner/i, 'H.R. Milner', 54.008, -119.091], [/^shepard/i, 'Shepard', 50.947, -113.885],
  [/^cascade \d/i, 'Cascade', 53.600, -116.680], [/^cavalier/i, 'Cavalier', 51.040, -113.500], [/calgary energy/i, 'Calgary Energy Centre', 51.132, -114.000],
  [/^medicine hat/i, 'Medicine Hat', 50.040, -110.690], [/^cancarb/i, 'Cancarb Medicine Hat', 50.020, -110.660], [/^nexen/i, 'Nexen Long Lake', 56.412, -110.940],
  [/^joffre #/i, 'Joffre', 52.300, -113.550], [/^joffre solar/i, 'Joffre Solar', 52.330, -113.580],
  [/^syncrude/i, 'Syncrude Mildred Lake', 57.040, -111.610], [/^base plant/i, 'Suncor Base Plant', 57.002, -111.466], [/^firebag/i, 'Firebag', 57.235, -110.900],
  [/^fort hills/i, 'Fort Hills', 57.350, -111.600], [/^kearl/i, 'Kearl', 57.400, -111.070], [/^muskeg river/i, 'Muskeg River', 57.250, -111.530],
  [/^cnrl horizon/i, 'CNRL Horizon', 57.337, -111.750], [/^mackay river/i, 'MacKay River', 57.050, -111.950], [/^foster creek/i, 'Foster Creek', 55.280, -110.530],
  [/^christina lake|^meg1/i, 'Christina Lake', 55.640, -110.770], [/^mahkeses|^nabiye/i, 'Cold Lake (Imperial)', 54.590, -110.400], [/^primrose/i, 'Primrose', 54.770, -110.470],
  [/^lindbergh/i, 'Lindbergh', 54.040, -110.640], [/^scotford|air liquide scotford/i, 'Scotford', 53.790, -113.090], [/^redwater/i, 'Redwater', 53.830, -113.120],
  [/^dow hydrocarbon/i, 'Dow Fort Saskatchewan', 53.730, -113.180], [/^heartland petro/i, 'Heartland Petrochemical', 53.750, -113.130], [/^strathcona/i, 'Strathcona', 53.540, -113.380],
  [/^carseland/i, 'Carseland', 50.850, -113.450], [/^rainbow (#|lake)/i, 'Rainbow Lake', 58.450, -119.250], [/^northern prairie/i, 'Northern Prairie', 55.180, -118.800],
  [/^valley view/i, 'Valleyview', 55.070, -117.290], [/^apf athabasca/i, 'Al-Pac', 54.880, -112.860], [/daishowa/i, 'Peace River Pulp', 56.360, -117.180],
  [/^weldwood/i, 'Hinton Pulp', 53.420, -117.570], [/^weyerhaeuser/i, 'Weyerhaeuser Grande Prairie', 55.170, -118.770], [/^whitecourt power/i, 'Whitecourt Power', 54.150, -115.700],
  [/^slave lake/i, 'Slave Lake', 55.270, -114.780], [/^grande prairie ecopower/i, 'Grande Prairie EcoPower', 55.180, -118.780],
  [/^bow river hydro/i, 'Bow River hydro', 51.220, -114.710], [/^bighorn/i, 'Bighorn', 52.310, -116.330], [/^brazeau/i, 'Brazeau', 52.980, -115.580],
  [/^oldman river/i, 'Oldman River', 49.560, -113.890], [/^dickson/i, 'Dickson Dam', 52.040, -114.210], [/^chin chute/i, 'Chin Chute', 49.700, -112.400],
  // solar: the larger parks the author can place; the rest share what is left of the province's solar output
  [/^travers/i, 'Travers Solar', 50.230, -112.750], [/^claresholm/i, 'Claresholm Solar', 49.990, -113.450], [/^brooks solar/i, 'Brooks Solar', 50.580, -111.900],
  [/^vulcan/i, 'Vulcan Solar', 50.400, -113.250], [/^suffield/i, 'Suffield Solar', 50.200, -111.150], [/^michichi/i, 'Michichi Solar', 51.570, -112.500],
  // wind farms whose AESO name differs from the turbine database's
  [/^buffalo plains/i, 'Buffalo Plains', 50.220, -112.800], [/^forty mile/i, 'Forty Mile', 49.650, -111.400], [/^paintearth/i, 'Paintearth', 52.330, -112.000],
];

// ---------- Ontario (IESO). Generators are grouped by name without the unit suffix; ON_SITE renames and places:
// [pattern on the group, station name, name to look up in NACEI / the turbine database, or lat, lon]
const ON_SITE = [
  [/^BRUCEA/, 'Bruce A', 'bruce a'], [/^BRUCEB/, 'Bruce B', 'bruce b'], [/^DARLINGTON/, 'Darlington', 'darlington'], [/^PICKERINGB/, 'Pickering B', 'pickering b'],
  [/^BRIGHTON BEACH/, 'Brighton Beach', 'brighton beach'], [/^CARDINAL/, 'Cardinal', 'cardinal'], [/^COCHRANE/, 'Cochrane', 49.060, -81.020], [/^DESTEC/, 'Destec Kingston', 'destec kingston'],
  [/^DOWCHEMICAL/, 'Dow Sarnia', 42.920, -82.430], [/^DPNTMTLND/, 'Durham (Dupont Maitland)', 44.630, -75.620], [/^EAST WINDSOR/, 'East Windsor', 42.310, -82.950],
  [/^GREENFIELD ENERGY/, 'Greenfield Energy Centre', 'greenfield energy centre'], [/^GREENFIELD SOUTH/, 'Greenfield South', 42.860, -82.420], [/^GTAA/, 'Pearson Airport cogeneration', 43.690, -79.620],
  [/^HALTONHILLS/, 'Halton Hills', 'halton hills'], [/HRPP/, 'Portlands Hydrogen Ready', 43.652, -79.345], [/^KAPGS/, 'Kapuskasing', 49.420, -82.430], [/^LAKESUPERIOR/, 'Lake Superior', 'lake superior'],
  [/^LENNOX/, 'Lennox', 'lennox'], [/^NAPANEE$/, 'Napanee', 44.170, -76.990], [/^NIPIGON/, 'Nipigon', 49.020, -88.270], [/^NORTHBAY/, 'North Bay', 46.310, -79.450],
  [/^NPIROQ/, 'Iroquois Falls', 'iroquois falls'], [/^NPKIRKLAND/, 'Kirkland Lake', 'kirkland g1 g5'], [/^PORTLANDS/, 'Portlands', 'portlands'], [/^SITHE GOREWAY/, 'Goreway', 'goreway'],
  [/^STCLAIR/, 'St. Clair', 'st clair'], [/^TAOHSC/, 'Ottawa Health Sciences', 45.400, -75.650], [/^TASARNIA/, 'Sarnia cogeneration', 'transalta sarnia'], [/^TAWINDSOR/, 'Windsor cogeneration', 42.300, -83.070],
  [/^THOROLD/, 'Thorold', 'thorold'], [/^TUNIS/, 'Tunis', 49.070, -80.920], [/^WESTWINDSOR/, 'West Windsor', 'west windsor'], [/^WHITBY/, 'Whitby', 43.870, -78.910], [/^YORKCGS/, 'York Energy Centre', 'york energy centre'],
  [/^ABKENORA/, 'Kenora', 49.770, -94.500], [/^APIROQUOIS/, 'Abitibi Canyon', 'abitibi canyon'], [/^ALEXANDER/, 'Alexander', 'alexander'], [/^BARRETT/, 'Barrett Chute', 'barrett chute'],
  [/^BECK1/, 'Sir Adam Beck 1', 'sir adam beck 1'], [/^BECK2 PGS/, 'Sir Adam Beck pumped storage', 'sir adam beck pump'], [/^BECK2/, 'Sir Adam Beck 2', 'sir adam beck 2'],
  [/^CAMERONFALLS/, 'Cameron Falls', 'cameron falls opg'], [/^CANYON/, 'Abitibi Canyon', 'abitibi canyon'], [/^CHATSFALLS/, 'Chats Falls', 45.470, -76.240], [/^DECEWFALLS/, 'DeCew Falls 2', 'decew falls 2'],
  [/^DECEWND1/, 'DeCew Falls 1', 'decew falls 1'], [/^DESJOACHIMS/, 'Des Joachims', 'des joachims'], [/^HARMON/, 'Harmon', 'harmon'], [/^HOLDEN/, 'Otto Holden', 'otto holden'],
  [/^HOLINGSWTH/, 'Hollingsworth', 'hollingsworth'], [/^KIPLING/, 'Kipling', 'kipling'], [/^LITTLELONG/, 'Little Long', 'little long'], [/^LONGSAULTE/, 'Long Sault Rapids', 'long sault rapids'],
  [/^LOWERNOTCH/, 'Lower Notch', 'lower notch'], [/^MANITOUFALLS/, 'Manitou Falls', 'manitou falls'], [/^MTNCHUTE/, 'Mountain Chute', 'mountain chute'], [/^OTTERRAPIDS/, 'Otter Rapids', 'otter rapids'],
  [/^SAUNDERS/, 'R.H. Saunders', 'robert h saunders'], [/^SILVERFALLS/, 'Silver Falls', 'silver falls'], [/^SMOKY/, 'Smoky Falls', 'smoky falls'], [/^STEWARTVLE/, 'Stewartville', 'stewartville'],
  [/^WHITEDOG/, 'Whitedog Falls', 'whitedog falls'], [/^REDROCK/, 'Red Rock Falls', 'red rock falls'], [/^EARFALLS/, 'Ear Falls', 'lac seul ear falls'], [/^FORTFRANCSWC/, 'Fort Frances', 48.610, -93.400],
  [/^PINEPORTAGE/, 'Pine Portage', 'pine portage'], [/^CARIBOUFALLS/, 'Caribou Falls', 'caribou falls'], [/^AUBREYFALLS/, 'Aubrey Falls', 'aubrey falls'], [/^UMBATA/, 'Umbata Falls', 'umbata falls'],
  [/^UPPER WHITE/, 'Upper White River', 48.650, -85.300], [/^LOWER WHITE/, 'Lower White River', 48.600, -85.900], [/^MACKAYGS/, 'MacKay', 'mackay'], [/^DA WATSON/, 'D.A. Watson', 48.130, -84.550],
  [/^AMARANTH/, 'Melancthon (Amaranth)', 'melancthon ii'], [/^HENVEY/, 'Henvey Inlet', 45.860, -80.580], [/^CRYSLER|^SANDUSK|^SHANNON|^MCLEANS/, null],
  [/^PORTALMA/, 'Port Alma', 'port alma'], [/^PAROCHES/, 'Pointe aux Roches', 'pointes aux roches'], [/^GRANDWF/, 'Grand Renewable wind', 'grand renewable energy'], [/^GOSFIELD/, 'Gosfield', 'gosfield'],
  [/^PRINCEFARM/, 'Prince', 'prince'], [/^KINGSBRIDGE/, 'Kingsbridge', 'kingsbridge 1'], [/^SOUTHGATE/, 'Southgate Solar', 'southgate solar'], [/^STONE MILLS/, 'Stone Mills Solar', 'stone mills'],
  [/^GRANDSF/, 'Grand Renewable solar', 'grand renewable energy'], [/^KINGSTONSF/, 'Sol-Luce Kingston', 'sol luce kingston'], [/^NANTICOKE SOLAR/, 'Nanticoke Solar', 42.800, -80.050], [/^NORTHLAND/, null],
  [/^WINDSOR AIRPORT/, 'Windsor Airport Solar', 'windsor airport sf'], [/^ATIKOKAN/, 'Atikokan', 'atikokan g1'], [/^CALSTOCK/, 'Calstock', 'calstock'], [/^TBAYBOWATER/, 'Thunder Bay (Resolute)', 'thunder bay condensing turbine'],
  [/^ARLEN BESS/, null], [/^ELORA BESS/, 'Elora battery', 43.680, -80.430], [/^GOREWAY BESS/, 'Goreway battery', 43.750, -79.680], [/^HAGERSVILLE/, 'Hagersville battery', 42.960, -80.050],
  [/^HEDLEY/, 'Hedley battery', 43.000, -79.900], [/^NAPANEE BESS/, 'Napanee battery', 44.180, -77.010], [/^ONEIDA/, 'Oneida battery', 43.000, -79.990], [/^TILBURY/, 'Tilbury battery', 42.260, -82.430],
  [/^YORK BESS/, 'York battery', 44.020, -79.540], [/^VAUGHAN/, null],
];
const IESO_FUEL = { NUCLEAR: 'Nuclear', GAS: 'Gas', HYDRO: 'Hydro', WIND: 'Wind', SOLAR: 'Solar', BIOFUEL: 'Biomass', OTHER: 'Other' };

async function main() {
  // ---------- outlines
  const zones = {}, geo = JSON.parse(await file('prov.geojson'));
  for (const f of geo.features) {
    const [z, name] = PROV[+f.properties.PRUID];
    const rings = geoRings(f.geometry, { tol: 3, minArea: 80 }), [cx, cy] = label(rings);
    zones[z] = { name, d: pathOf(rings), cx, cy, slug: slug(name), ...(ISLANDS.includes(z) ? { island: true } : {}), rings };
  }
  const pts = Object.values(zones).flatMap(q => q.rings.flat()), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(v => Math.round(v));
  for (const q of Object.values(zones)) delete q.rings;

  // ---------- NACEI plants and the turbine database: the places we can look up, {zone, name, key, fuel, mw, lat, lon}
  const nacei = new Map();
  for (const f of ['big.xlsx', 'renew.xlsx']) for (const r of xlsx(await file(f))) {
    if (r.Country !== 'Canada') continue;
    const zone = zoneOfName(r['State / Province / Territory']), name = r['Facility Name'].trim();
    const src = plain(r['Primary Energy Source']), fuel = FUEL[src] || 'Other';
    if (!zone) continue;
    nacei.set(`${zone}|${plain(name)}|${fuel}`, { zone, name, key: key(name), fuel, mw: +r['Total Capacity (MW)'], lat: +r.Latitude, lon: +r.Longitude });
  }
  const farms = new Map();
  for (const r of xlsx(await file('wind.xlsx'))) {
    const zone = zoneOfName(r.Province_Territory), name = r['Project Name'].trim();
    if (!zone || !(+r.Latitude)) continue;
    const k = zone + '|' + name, f = farms.get(k) || farms.set(k, { zone, name, key: key(name), fuel: 'Wind', mw: +r['Total Project Capacity (MW)'], lat: 0, lon: 0, n: 0 }).get(k);
    f.lat += +r.Latitude; f.lon += +r.Longitude; f.n++;
  }
  for (const f of farms.values()) { f.lat /= f.n; f.lon /= f.n; }
  const places = [...[...nacei.values()].filter(p => p.fuel !== 'Wind'), ...farms.values()];
  const find = (zone, k, fuel) => {
    const c = places.filter(p => p.zone === zone && (!fuel || p.fuel === fuel));
    return c.find(p => p.key === k) || c.find(p => plain(p.name) === k) || c.filter(p => p.key && (p.key.startsWith(k + ' ') || k.startsWith(p.key + ' '))).sort((a, b) => b.mw - a.mw)[0];
  };

  const units = [], unplaced = [], seen = new Set();
  const push = (zone, fuel, name, mw, lat, lon) => {
    let id = `CA-${zone.slice(1)}-${slug(name)}`;
    while (seen.has(id)) id += '-2';
    seen.add(id);
    units.push([id, ...ll(lat, lon), zone, fuel, name, Math.round(mw * 10) / 10]);
    return id;
  };
  const cap = { _AB: {}, _ON: {} };

  // ---------- Alberta: AESO's assets
  const aeso = {};
  let section = '', untitled = 0;
  // the report titles only its four gas blocks; the rest follow in this order, each after a blank line
  const UNTITLED = ['HYDRO', 'STORAGE', 'SOLAR', 'WIND', 'OTHER'];
  const abGroups = new Map();
  for (const line of String(await file('aeso-csd.csv')).split(/\r?\n/)) {
    const head = /<b>(.*?)<\/b>/.exec(line)?.[1];
    const cells = [...line.matchAll(/"([^"]*)"/g)].map(m => m[1]);
    if (head) { section = head.toUpperCase(); continue; }
    if (!line.trim() && (untitled || section === 'GAS FIRED STEAM')) { section = UNTITLED[untitled++] || 'OTHER'; continue; }
    const m = /^(.*?)\s*\(([A-Z0-9]{2,5})\)[*^]*$/.exec(cells[0] || '');
    if (!m || cells.length < 4) continue;
    const [, name, code] = m, mc = +cells[1];
    const fuel = /COGEN|COMBINED|SIMPLE|STEAM/.test(section) ? 'Gas' : /WIND/.test(section) ? 'Wind' : /SOLAR/.test(section) ? 'Solar' : /HYDRO/.test(section) ? 'Hydro' : /STORAGE/.test(section) ? 'Storage'
      : /athabasca|daishowa|ethel|grande prairie eco|slave lake|weldwood|westlock|weyerhaeuser|whitecourt/i.test(name) ? 'Biomass' : 'Other';
    cap._AB[fuel] = (cap._AB[fuel] || 0) + mc;
    if (code === 'FNG1') continue;   // Fort Nelson: in AESO's market but stands in British Columbia; counted, not drawn
    const site = AB_SITE.find(s => s[0].test(name));
    const label_ = site ? site[1] : name.replace(/\s*#\s*\d+|\s+\d+$|\s*(Wind Power Facility|Windfarm|Wind Farm|Wind Project)\b/g, '').replace(/^BUL\d |^BRD1 |^BUR1 |^COL1 |^NPC\d /, '').trim();
    const g = abGroups.get(label_ + '|' + fuel) || abGroups.set(label_ + '|' + fuel, { name: label_, fuel, mw: 0, codes: [], at: site && site[2] != null ? [site[2], site[3]] : null }).get(label_ + '|' + fuel);
    g.mw += mc; g.codes.push(code);
  }
  for (const g of [...abGroups.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const hit = find('_AB', key(g.name), g.fuel), at = g.at || (hit && [hit.lat, hit.lon]);
    if (!at) { unplaced.push(`AB ${g.name} ${g.fuel} ${g.mw}`); continue; }
    if (g.mw < 10) continue;
    const id = push('_AB', g.fuel, g.name, g.mw, at[0], at[1]);
    for (const c of g.codes) aeso[c] = id;
  }

  // ---------- Ontario: IESO's generators
  const ieso = {}, onGroups = new Map();
  for (const [, x] of String(await file('ieso-gen.xml')).matchAll(/<Generator>([\s\S]*?)<\/Generator>/g)) {
    const gen = unxml(/<GeneratorName>(.*?)</.exec(x)[1]), fuel = /BESS|STORAGE/.test(gen) ? 'Storage' : IESO_FUEL[/<FuelType>(.*?)</.exec(x)[1]];
    const capability = Math.max(0, ...[...(/<Capabilities>([\s\S]*?)<\/Capabilities>/.exec(x)?.[1] || '').matchAll(/<EnergyMW>([\d.]+)</g)].map(m => +m[1]));
    const output = Math.max(0, ...[...(/<Outputs>([\s\S]*?)<\/Outputs>/.exec(x)?.[1] || '').matchAll(/<EnergyMW>([\d.]+)</g)].map(m => +m[1]));
    const stem = gen.replace(/-?LT\..*$|-G\d+(-G\d+)?$|-T\d+$|-G$/, '').trim();
    const site = ON_SITE.find(s => s[0].test(stem));
    const name = site?.[1] || stem.toLowerCase().replace(/\b\p{L}/gu, c => c.toUpperCase()).replace(/\bBess\b/, 'battery');
    const g = onGroups.get(name + '|' + fuel) || onGroups.set(name + '|' + fuel, { name, fuel, mw: 0, gens: [], site }).get(name + '|' + fuel);
    g.mw += Math.max(capability, output); g.gens.push(gen);
  }
  for (const g of [...onGroups.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const s = g.site, k = typeof s?.[2] === 'string' ? s[2] : key(g.name);
    const hit = typeof s?.[2] === 'number' ? null : find('_ON', k, g.fuel) || find('_ON', k);
    const at = typeof s?.[2] === 'number' ? [s[2], s[3]] : hit && [hit.lat, hit.lon];
    // the plant's nameplate where the lookup has it: the report's capability is only what was on offer that day
    const mw = hit && hit.mw > g.mw && hit.mw < g.mw * 4 + 50 && s?.[2] !== 'grand renewable energy' ? hit.mw : g.mw || hit?.mw || 0;
    cap._ON[g.fuel] = (cap._ON[g.fuel] || 0) + mw;
    if (!at) { unplaced.push(`ON ${g.name} ${g.fuel} ${mw}`); continue; }
    if (!(mw >= 10)) continue;
    const id = push('_ON', g.fuel, g.name, mw, at[0], at[1]);
    for (const n of g.gens) ieso[n] = id;
  }

  // ---------- the other provinces: NACEI (wind from the turbine database), 10 MW or more
  const rest = places.filter(p => !['_AB', '_ON', ...ISLANDS].includes(p.zone) && p.mw >= 10 && !CLOSED.test(plain(p.name)));
  for (const p of rest.sort((a, b) => a.zone.localeCompare(b.zone) || a.name.localeCompare(b.name, 'en'))) {
    const rename = Object.entries(NAME_ON_MAP).find(([, re]) => re.test(p.name))?.[0];
    push(p.zone, p.fuel, rename || p.name, p.mw, p.lat, p.lon);
  }
  for (const [zone, name, fuel, mw, lat, lon] of ADD) if (!units.some(u => u[3] === zone && key(u[5]) === key(name))) push(zone, fuel, name, mw, lat, lon);

  // ---------- installed capacity by fuel, MW (Alberta and Ontario are the operators' own, above)
  const stat = {};
  {
    const csv = unzip(await file('capacity.zip')).get('25100022.csv')().replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean)
      .map(l => [...l.matchAll(/"((?:[^"]|"")*)"/g)].map(m => m[1]));
    const h = csv[0], col = n => h.indexOf(n), year = csv.slice(1).reduce((y, r) => (r[col('REF_DATE')] > y ? r[col('REF_DATE')] : y), '');
    for (const r of csv.slice(1)) if (r[col('REF_DATE')] === year && r[col('Class of electricity producer')].startsWith('Total')) {
      const z = zoneOfName(r[col('GEO')]);
      if (z) (stat[z] ||= {})[r[col('Type of electricity generation')]] = +r[col('VALUE')] / 1000;
    }
    console.log('Statistics Canada capacity, year', year);
  }
  for (const [z, s] of Object.entries(stat)) {
    if (cap[z] || ISLANDS.includes(z)) continue;
    const c = cap[z] = { Hydro: s['Hydraulic turbine'] || 0, Wind: s['Wind power turbine'] || 0, Solar: s['Solar power'] || 0, Nuclear: s['Nuclear steam turbine'] || 0 };
    // Statistics Canada counts the rest by kind of engine, not fuel: share it as NACEI's plants of that province burn
    const burn = {};
    for (const p of nacei.values()) if (p.zone === z && ['Gas', 'Coal', 'Oil', 'Biomass'].includes(p.fuel) && !CLOSED.test(plain(p.name))) burn[p.fuel] = (burn[p.fuel] || 0) + p.mw;
    const thermal = (s['Total thermal'] || 0) - c.Nuclear, all = Object.values(burn).reduce((a, b) => a + b, 0);
    for (const f in burn) c[f] = thermal * burn[f] / all;
    if (!all && thermal) c.Gas = thermal;
  }
  for (const [z, c] of Object.entries(cap)) {
    for (const u of units) if (u[3] === z && !(u[4] in c)) c[u[4]] = 0;
    for (const f in c) c[f] = Math.round(Math.max(c[f], units.filter(u => u[3] === z && u[4] === f).reduce((s, u) => s + u[6], 0)));
    for (const f in c) if (!c[f]) delete c[f];
  }

  // ---------- interties to the US: one line per province and US neighbour (EIA-930 respondent code), by NACEI's crossings
  const groups = new Map();
  for (const r of xlsx(await file('crossings.xlsx'))) {
    if (r.Country !== 'Canada') continue;
    const zone = zoneOfName(r['State / Province / Territory']), state = [r['State or Province From'], r['State or Province To']].find(s => !zoneOfName(s));
    const kv = parseFloat(r['Line Voltage (kV)']), lat = +r.Latitude, lon = +r.Longitude;
    if (!zone || !state || kv < 100) continue;
    // Maine's 138 kV lines from New Brunswick feed northern Maine, which is not in ISO New England
    const to = { Washington: '_BPAT', Montana: '_NWMT', 'North Dakota': zone === '_SK' ? '_SWPP' : '_MISO', Minnesota: '_MISO', Michigan: '_MISO', 'New York': '_NYIS', Vermont: '_ISNE', Maine: kv >= 300 ? '_ISNE' : 'US' }[state];
    const g = groups.get(`${zone}|${to}|${state}`) || groups.set(`${zone}|${to}|${state}`, { zone, to, state, w: 0, lat: 0, lon: 0 }).get(`${zone}|${to}|${state}`);
    g.w += kv; g.lat += lat * kv; g.lon += lon * kv;
  }
  const NAME = { _BC: 'BC', _AB: 'Alberta', _SK: 'Saskatchewan', _MB: 'Manitoba', _ON: 'Ontario', _QC: 'Québec', _NB: 'New Brunswick' };
  const lines = [...groups.values()].map(g => {
    const [x, y] = ll(g.lat / g.w, g.lon / g.w), q = zones[g.zone];
    // 40 km each side of the crossing, along the way to the province's label point
    const d = Math.hypot(q.cx - x, q.cy - y), dx = (q.cx - x) / d * 40, dy = (q.cy - y) / d * 40, r = v => Math.round(v * 10) / 10;
    const same = [...groups.values()].filter(o => o.zone === g.zone && o.to === g.to);
    return { zone: g.zone, to: g.to, label: `${NAME[g.zone]} – ${g.state}`, share: Math.round(g.w / same.reduce((s, o) => s + o.w, 0) * 100) / 100, x1: r(x + dx), y1: r(y + dy), x2: r(x - dx), y2: r(y - dy) };
  });

  // ---------- links between provinces (rough transfer capability, GW). The server gives measured flows where published.
  const links = [['_BC', '_AB', 1.2, 'BC – Alberta'], ['_AB', '_SK', 0.15, 'McNeill back-to-back'], ['_SK', '_MB', 0.3, 'Saskatchewan – Manitoba'], ['_MB', '_ON', 0.3, 'Manitoba – Ontario'],
    ['_ON', '_QC', 2.7, 'Ontario – Québec'], ['_QC', '_NB', 1.0, 'Québec – New Brunswick'], ['_NB', '_NS', 0.3, 'New Brunswick – Nova Scotia'], ['_NB', '_PE', 0.56, 'PEI cables'],
    ['_NL', '_QC', 5.4, 'Churchill Falls'], ['_NL', '_NS', 0.5, 'Maritime Link']];

  const out = { cc: 'ca', name: 'Canada', view, zones, links, units, cap, lines, aeso, ieso };
  fs.mkdirSync(path.join(ROOT, 'data/na'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data/na/geo-ca.json'), JSON.stringify(out));
  console.log(`view ${view.join(' ')} km; ${Object.keys(zones).length} zones; ${units.length} stations (${Object.keys(aeso).length} AESO assets, ${Object.keys(ieso).length} IESO generators mapped); ${lines.length} intertie lines`);
  console.log('not placed:', unplaced.join('; '));
  for (const [z, c] of Object.entries(cap)) console.log(z, Object.entries(c).map(([f, v]) => `${f} ${v}`).join(', '));
  if (process.argv.includes('--list')) for (const u of units) console.log(u[3], u[4], u[6], u[5]);
}
main().catch(e => { console.error(e); process.exit(1); });
