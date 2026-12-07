// Writes data/geo-dk.json: Denmark's two price zones, the large power stations and offshore wind farms, installed capacity
// by zone and fuel, and the border lines (docs/COUNTRY.md).
//   node scripts/build_dk.mjs
// Sources (downloaded into inputs/dk on first run):
//   Zone outlines     Eurostat GISCO, NUTS 2024 level 2, 1:1 million (© EuroGeographics for the administrative boundaries):
//                     DK1 = DK03 + DK04 + DK05 (Funen/South, Central and North Jutland), DK2 = DK01 + DK02 (Copenhagen,
//                     Zealand, Lolland-Falster, Bornholm)
//   Wind turbines     Energistyrelsen (Danish Energy Agency), master data register of wind turbines ("Vinddata", monthly):
//                     capacity and UTM 32N position of every turbine. ens.dk states no licence on the download page
//   Power plants      Energistyrelsen, plant master data ("Stamdata hovedbrændsel og brændselsfordeling (anlæg)", yearly;
//                     the 2025 edition): electrical capacity, main fuel and municipality of every generating set
//   Wind, solar MW    Energinet, Energi Data Service, CapacityPerMunicipality (monthly). CC BY 4.0, "Source: Energinet"
//   Substations       Energinet, Energi Data Service, ConnectionPointsInGrid. CC BY 4.0, "Source: Energinet"
//   Plant positions   JRC Open Power Plants Database, units list (EU Joint Research Centre, 2019). CC BY 4.0
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, dissolve } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IN = path.join(ROOT, 'inputs', 'dk');
const EDS = 'https://api.energidataservice.dk/dataset';
const ENS_PAGE = 'https://ens.dk/analyser-og-statistik/data-oversigt-over-energisektoren';
const GISCO = 'https://gisco-services.ec.europa.eu/distribution/v2/nuts/geojson/NUTS_RG_01M_2024_4326_LEVL_2.geojson';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const r1 = v => Math.round(v * 10) / 10;

// A download kept in inputs/dk. Energinet answers 429 with Retry-After when a dataset is asked for too often (up to
// five minutes for the monthly ones), so wait and try again.
async function cached(name, url) {
  const f = path.join(IN, name);
  if (!fs.existsSync(f)) {
    for (let i = 0; ; i++) {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (power-flow map build)' }, signal: AbortSignal.timeout(120000) });
      if (r.status === 429 && i < 3) { const s = Number(r.headers.get('retry-after')) || 60; console.log(`rate limited, waiting ${s} s: ${url}`); await sleep((s + 1) * 1000); continue; }
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      const b = Buffer.from(await r.arrayBuffer()); if (!b.length) throw new Error(`empty reply ${url}`);
      fs.mkdirSync(IN, { recursive: true }); fs.writeFileSync(f, b); break;
    }
  }
  return fs.readFileSync(f);
}
const records = async (name, url) => JSON.parse(await cached(name, url)).records;

// ---------- a minimal .xlsx reader: the first sheet as rows of cells (an xlsx file is a zip of XML parts)
function unzip(buf) {
  let e = buf.length - 22; while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not a zip file');
  let p = buf.readUInt32LE(e + 16); const files = new Map();
  for (let i = 0, n = buf.readUInt16LE(e + 10); i < n; i++) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), nl = buf.readUInt16LE(p + 28), local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl), start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    files.set(name, () => (method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8'));
    p += 46 + nl + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return files;
}
const entities = s => s.replace(/&#(\d+);/g, (m, c) => String.fromCodePoint(+c)).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const texts = x => entities([...x.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map(m => m[1]).join(''));
function firstSheet(buf) {
  const z = unzip(buf), shared = z.has('xl/sharedStrings.xml') ? [...z.get('xl/sharedStrings.xml')().matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => texts(m[1])) : [];
  const xml = z.get('xl/worksheets/sheet1.xml')(), rows = [];
  for (const r of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const c of r[1].matchAll(/<c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      let col = 0; for (const ch of c[1]) col = col * 26 + ch.charCodeAt(0) - 64;
      const v = /<v>([^<]*)<\/v>/.exec(c[3] || '');
      row[col - 1] = v ? (/t="s"/.test(c[2]) ? shared[+v[1]] : /t="str"/.test(c[2]) ? entities(v[1]) : Number(v[1])) : texts(c[3] || '') || undefined;
    }
    rows.push(row);
  }
  return rows;
}
// The register's file addresses change with each release, so they are read from the Agency's data page
async function ensFile(name, label) {
  if (fs.existsSync(path.join(IN, name))) return fs.readFileSync(path.join(IN, name));
  const page = (await cached('ens_page.html', ENS_PAGE)).toString('utf8');
  const m = new RegExp(`href="([^"]*/media/\\d+/download)"[^>]*>\\s*${label}`).exec(page);
  if (!m) throw new Error('link not found on ' + ENS_PAGE + ': ' + label);
  return cached(name, new URL(m[1], ENS_PAGE).href);
}
const num = v => typeof v === 'number' ? v : v ? Number(String(v).replace(',', '.')) : NaN;   // the turbine sheet holds numbers as "1234,5"

// UTM zone 32N (ETRS89 / WGS84) metres -> [lat, lon] degrees (Snyder, Map Projections, transverse Mercator inverse)
function utm32(E, N) {
  const a = 6378137, e2 = 0.00669437999, k0 = 0.9996, ep2 = e2 / (1 - e2), D = Math.PI / 180;
  const mu = N / k0 / (a * (1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256)), e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const p = mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu) + (21 * e1 ** 2 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu) + (151 * e1 ** 3 / 96) * Math.sin(6 * mu);
  const C = ep2 * Math.cos(p) ** 2, T = Math.tan(p) ** 2, nu = a / Math.sqrt(1 - e2 * Math.sin(p) ** 2), rho = a * (1 - e2) / (1 - e2 * Math.sin(p) ** 2) ** 1.5, d = (E - 500000) / (nu * k0);
  const lat = p - (nu * Math.tan(p) / rho) * (d ** 2 / 2 - (5 + 3 * T + 10 * C - 4 * C ** 2 - 9 * ep2) * d ** 4 / 24 + (61 + 90 * T + 298 * C + 45 * T ** 2 - 252 * ep2 - 3 * C ** 2) * d ** 6 / 720);
  const lon = (d - (1 + 2 * T + C) * d ** 3 / 6 + (5 - 2 * C + 28 * T - 3 * C ** 2 + 8 * ep2 + 24 * T ** 2) * d ** 5 / 120) / Math.cos(p);
  return [lat / D, 9 + lon / D];
}

// Municipality codes: 101-400 are the Capital Region, Zealand and Bornholm (DK2); 410-860 are Funen and Jutland (DK1).
// Energinet's code 1 holds the 1,058 MW of the Thor wind farm, which lies in no municipality (west Jutland, DK1).
const zoneOfMunicipality = k => (Number(k) === 1 || Number(k) >= 410 ? '_DK1' : '_DK2');
// The plant register's fuel groups -> the map's fuels
const FUELS = { kul: 'Coal', naturgas: 'Gas', olie: 'Oil', 'fast biomasse': 'Biomass', biogas: 'Biomass', 'bio-olie': 'Biomass', affald: 'Other', vandkraft: 'Hydro' };

// ---------- large combined heat and power stations that run today. Capacity: the plant register's sets with that main fuel
// that ran in 2025. [id, name, register plant number (vaerk_id), fuel, position: JRC plant EIC code or Energinet connection point]
// A plant burning two fuels in separate blocks is drawn once per fuel, the second dot 1.5 km to the east.
// Not drawn because the register shows no electricity set in operation: Esbjergværket (block 3, coal, shut 2024),
// Asnæs blocks 2 and 5, Studstrup block 4, Kyndby block 21, H.C. Ørsted block 7, Svanemølleværket.
const PLANTS = [
  ['45W000000000016R', 'Nordjyllandsværket', 636, 'Coal', '45W000000000016R'],          // block 3, the last coal unit; due to stop by 2029
  ['45W000000000015T', 'Studstrupværket', 259, 'Biomass', '45W000000000015T'],          // block 3, wood pellets (its 14 MW emergency set is left to the total)
  ['45W000000000014V', 'Fynsværket (gas)', 251, 'Gas', '45W000000000014V'],             // block 7, off coal since 2024
  ['DK-1', 'Fynsværket (biomass)', 251, 'Biomass', '45W000000000014V', 1.5],            // block 8 and BioBlok 2
  ['45W0000000000110', 'Skærbækværket (gas)', 282, 'Gas', '45W0000000000110'],          // block 3
  ['DK-2', 'Skærbækværket (biomass)', 282, 'Biomass', '45W0000000000110', 1.5],         // unit 40, wood chips
  ['45W0000000000102', 'Avedøreværket', 269, 'Biomass', '45W0000000000102'],            // blocks 1 and 2, wood pellets and straw
  ['45W000000000013X', 'Amagerværket', 330, 'Biomass', '45W000000000013X'],             // units 1 and 4, pellets and chips
  ['DK-3', 'H.C. Ørsted Værket', 331, 'Gas', 'HCV'],                                    // block 8
  ['45W000000000012Z', 'Asnæsværket', 277, 'Biomass', '45W000000000012Z'],              // block 6, wood chips
  ['45W000000000009O', 'Kyndbyværket', 274, 'Oil', '45W000000000009O'],                 // reserve plant: block 22, gas turbines, engine
];

// ---------- offshore wind farms. Capacity and array position: the turbine register, by park number (turbines not taken
// down; the position is their mean). Landing points are approximate hand entries, source beside each.
const FARMS = [
  // [id, name, zone, register park numbers (first 8 characters), landing lat, lon, landing name]
  ['45W000000000023U', 'Horns Rev 1', '_DK1', ['4C2AE442'], 55.558, 8.13, 'Hvidbjerg Strand'],          // PNNL Tethys project page
  ['45W000000000024S', 'Horns Rev 2', '_DK1', ['06E2FF64'], 55.735, 8.17, 'Blåbjerg coast'],            // approximate: Energinet's Blåbjerg station route to Endrup
  ['DK-4', 'Horns Rev 3', '_DK1', ['1449BBFF'], 55.765, 8.17, 'Houstrup Strand'],                       // Vattenfall Horns Rev 3 newsletter 1
  ['45W000000000022W', 'Anholt', '_DK1', ['CE2B6FF3'], 56.435, 10.92, 'Grenå north'],                   // Energistyrelsen Anholt project documents
  ['45W000000000208I', 'Vesterhav Nord', '_DK1', ['0B053315'], 56.53, 8.12, 'Vejlby Klit'],                         // Miljøstyrelsen permit for the onshore works
  ['45W000000000207K', 'Vesterhav Syd', '_DK1', ['7E4E68D7'], 56.11, 8.12, 'Søndervig coast'],                      // approximate: landing point not confirmed from a publisher
  ['DK-7', 'Thor', '_DK1', ['9FF2FEBA'], 56.43, 8.125, 'Tuskær'],                                       // offshorewind.biz, 13 March 2020; turbines connected during 2026
  ['45W000000000126K', 'Kriegers Flak', '_DK2', ['17470F01', '826CB46A'], 55.25, 12.37, 'Rødvig'],                  // offshorewind.biz, export cable landfall 2017
  ['45W000000000019L', 'Rødsand 1 (Nysted)', '_DK2', ['B0848D6C'], 54.66, 11.72, 'Lolland south coast'], // approximate: grid connection at Energinet's Radsted station
  ['45W000000000021Y', 'Rødsand 2', '_DK2', ['8E6EA078'], 54.655, 11.66, 'Lolland south coast'],         // approximate, as above
  ['DK-9', 'Middelgrunden', '_DK2', ['743E77AA', 'A2470AFA'], 55.6852, 12.6245, 'Amagerværket'],         // Energinet connection point AMV
];

// ---------- ENTSO-E per-unit output (16.1.A, control area Denmark): unit EIC -> station id where they differ, matched on the
// unit name ENTSO-E gives, for server/dk.mjs
const A73 = {
  '45W000000000029I': '45W0000000000102', '45W000000000030X': '45W0000000000102',   // Avedoerevaerket 1 and 2
  '45W000000000038H': '45W000000000016R',                                           // Nordjyllandsvaerket 3
  '45W000000000036L': '45W000000000015T',                                           // Studstrupvaerket 3
  '45W000000000035N': '45W000000000014V',                                           // Fynsvaerket 7 (the gas block)
  '45W000000000031V': '45W0000000000110',                                           // Skaerbaekvaerket 3 (the gas block)
  '45W000000000113T': '45W000000000013X',                                           // Amagervaerket 4
  '45W000000000026O': '45W000000000009O', '45W000000000027M': '45W000000000009O',   // Kyndbyvaerket 21 and 22
  '45W000000000044M': '45W000000000019L', '45W000000000045K': '45W000000000021Y',   // Roedsand 1 and 2
  '45W000000000047G': '45W000000000023U', '45W000000000048E': '45W000000000024S',   // Horns Rev A and B
};

async function main() {
  // ---- zones
  const local = path.join(ROOT, 'inputs', 'eu', 'nuts2_2024.geojson');
  const nuts = JSON.parse(fs.existsSync(local) ? fs.readFileSync(local) : await cached('nuts2_2024.geojson', GISCO));
  const nutsGeom = id => { const f = nuts.features.find(f => f.properties.NUTS_ID === id); if (!f) throw new Error('no NUTS region ' + id); return f.geometry; };
  const ZONES = { _DK1: ['DK1 West (Jutland, Funen)', 'dk1-west', ['DK03', 'DK04', 'DK05']], _DK2: ['DK2 East (Zealand)', 'dk2-east', ['DK01', 'DK02']] };
  const zones = {}, bb = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [z, [name, slug, ids]] of Object.entries(ZONES)) {
    const rings = geoRings(dissolve(ids.map(nutsGeom)), { tol: 0.6, minArea: 2 }), [cx, cy] = labelPoint(rings);
    for (const r of rings) for (const [x, y] of r) { bb[0] = Math.min(bb[0], x); bb[1] = Math.min(bb[1], y); bb[2] = Math.max(bb[2], x); bb[3] = Math.max(bb[3], y); }
    zones[z] = { name, d: pathOf(rings), cx, cy, slug };
  }

  // ---- positions
  const points = await records('connection_points.json', `${EDS}/ConnectionPointsInGrid?limit=0`);
  const station = code => { const p = points.find(p => p.ConnectionPointCode === code && p.ConnectionPointLatitude); if (!p) throw new Error('no connection point ' + code); return [p.ConnectionPointLatitude, p.ConnectionPointLongitude]; };
  const jrc = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).map(l => (l.match(/("[^"]*"|[^,]*)(,|$)/g) || []).map(c => c.replace(/,$/, '').replace(/^"|"$/g, '')));
  const col = k => jrc[0].indexOf(k);
  const jrcAt = eic => { const r = jrc.find(r => r[col('eic_p')] === eic); if (!r) throw new Error('not in JRC: ' + eic); return [Number(r[col('lat')]), Number(r[col('lon')])]; };

  // ---- thermal stations and thermal capacity of every size
  const sheet = firstSheet(await ensFile('ens_plants.xlsx', 'Stamdata[^<]*\\(anl'));
  const H = sheet[0], c = k => { const i = H.indexOf(k); if (i < 0) throw new Error('plant register: no column ' + k); return i; };
  const sets = sheet.slice(1).filter(r => num(r[c('elkapacitet_MW')]) > 0 && !r[c('skrotdato')])
    .map(r => ({ plant: num(r[c('vaerk_id')]), mw: num(r[c('elkapacitet_MW')]), fuel: FUELS[r[c('Hovedbrændselsgruppe')]], group: r[c('Hovedbrændselsgruppe')], zone: zoneOfMunicipality(r[c('vaerk_kommune')]) }));
  const units = [], cap = { _DK1: {}, _DK2: {} };
  const addCap = (z, f, mw) => { cap[z][f] = (cap[z][f] || 0) + mw; };
  const skipped = {};
  for (const s of sets) if (s.fuel) addCap(s.zone, s.fuel, s.mw); else skipped[s.group] = r1((skipped[s.group] || 0) + s.mw);
  for (const [id, name, plant, fuel, at, east] of PLANTS) {
    const mine = sets.filter(s => s.plant === plant && s.fuel === fuel);
    const mw = mine.reduce((s, x) => s + x.mw, 0);
    if (!(mw > 0)) { console.log(`  not drawn, no capacity in the register: ${name}`); continue; }
    const [lat, lon] = /^45W/.test(at) ? jrcAt(at) : station(at), [x, y] = ll(lat, lon);
    units.push([id, r1(x + (east || 0)), y, mine[0].zone, fuel, name, r1(mw)]);
  }

  // ---- offshore wind farms
  const wind = firstSheet(await ensFile('ens_wind.xlsx', 'Vinddata \\('));
  const hr = wind.findIndex(r => String(r[0]).startsWith('Møllenummer')), W = wind[hr].map(s => String(s ?? '').trim());
  const w = k => { const i = W.findIndex(n => n.startsWith(k)); if (i < 0) throw new Error('turbine register: no column ' + k); return i; };
  for (const [id, name, zone, parks, la, lo, landing] of FARMS) {
    const t = wind.slice(hr + 1).filter(r => parks.includes(String(r[w('Parknummer')] || '').slice(0, 8)) && !r[w('Dato for afmeldning')]);
    if (!t.length) throw new Error('turbine register: no turbines for ' + name);
    const mw = t.reduce((s, r) => s + num(r[w('Kapacitet')]) / 1000, 0);
    const mean = k => t.reduce((s, r) => s + num(r[w(k)]), 0) / t.length;
    const [lat, lon] = utm32(mean('UTM x'), mean('UTM y')), [x, y] = ll(lat, lon), [lx, ly] = ll(la, lo);
    units.push([id, x, y, zone, 'Wind', name, r1(mw), lx, ly, landing]);
  }

  // ---- wind (on- and offshore) and solar capacity of every size, latest month
  const from = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 7) + '-01';
  const muni = await records('capacity_per_municipality.json', `${EDS}/CapacityPerMunicipality?start=${from}&limit=0`);
  const month = muni.map(r => r.Month).sort().at(-1);
  for (const r of muni.filter(r => r.Month === month)) {
    const z = zoneOfMunicipality(r.MunicipalityNo);
    addCap(z, 'Wind', (r.OffshoreWindCapacity || 0) + (r.OnshoreWindCapacity || 0));
    addCap(z, 'Solar', r.SolarPowerCapacity || 0);
  }
  for (const z in cap) for (const f in cap[z]) cap[z][f] = r1(cap[z][f]);

  // ---- borders. Danish ends: Energinet's connection points; far ends: approximate hand positions of the converter station
  // or substation. share splits one country-level figure between a pair's lines, by rated capacity. Viking Link to Great
  // Britain is left out (Elexon meters it). Belongs to Denmark, not Norway: dk comes first alphabetically.
  const kf = units.find(u => u[5] === 'Kriegers Flak');
  const line = (zone, to, label, share, own, far) => {
    const [x1, y1] = Array.isArray(own) ? ll(...own) : [own.x, own.y], [x2, y2] = ll(...far);
    return { zone, to, label, share, x1, y1, x2, y2 };
  };
  const lines = [
    line('_DK1', 'DE', 'Kassø – Schleswig-Holstein', 1, station('KAS'), [54.31, 9.72]),                       // to Audorf
    line('_DK1', 'NL', 'COBRAcable (Endrup – Eemshaven)', 1, station('EDR'), [53.436, 6.865]),
    line('_DK1', '_NO2', 'Skagerrak (Tjele – Kristiansand)', 1, station('TJE'), [58.26, 7.90]),
    line('_DK1', 'SE', 'Konti-Skan (Vester Hassing – Lindome)', 1, station('VHA'), [57.575, 12.07]),
    line('_DK2', 'DE', 'Kontek (Bjæverskov – Bentwisch)', 0.6, station('BJS'), [54.10, 12.215]),               // 600 MW
    line('_DK2', 'DE', 'Kriegers Flak Combined Grid Solution', 0.4, { x: kf[1], y: kf[2] }, [54.10, 12.215]),   // 400 MW
    line('_DK2', 'SE', 'Øresund cables (north Zealand – Helsingborg)', 0.97, station('SKBØ'), [56.05, 12.73]), // about 1,700 MW
    line('_DK2', 'SE', 'Bornholm – Sweden (Hasle – Borrby)', 0.03, station('HAE'), [55.45, 14.18]),            // about 60 MW
  ];

  const geo = {
    cc: 'dk', name: 'Denmark', view: bb.map(Math.round), zones,
    links: [['_DK1', '_DK2', 0.6, 'Great Belt link (Funen – Zealand)']],
    units, cap, lines, a73: A73,
  };
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-dk.json'), JSON.stringify(geo));
  console.log(`Denmark: ${Object.keys(zones).length} zones, ${units.length} stations (${Math.round(units.reduce((s, u) => s + u[6], 0))} MW), ${lines.length} border lines; wind and solar capacity as of ${month.slice(0, 7)}`);
  for (const u of units) console.log(`  ${u[3]} ${u[4].padEnd(7)} ${String(u[6]).padStart(7)} MW  ${u[5]}${u[9] ? ' -> ' + u[9] : ''}`);
  for (const z in cap) console.log(`  capacity ${z}: ${Object.entries(cap[z]).map(([f, v]) => `${f} ${Math.round(v)}`).join(', ')}`);
  if (Object.keys(skipped).length) console.log('  register fuel groups not counted (MW):', skipped);
}
main().catch(e => { console.error(e); process.exit(1); });
