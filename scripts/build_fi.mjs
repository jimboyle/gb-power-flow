// Writes data/geo-fi.json (docs/COUNTRY.md): Finland's outline (one zone), the nuclear stations, hydro stations of 40 MW
// and over, thermal plants of 50 MW and over, wind farms of 90 MW and over, installed capacity by fuel, and the border lines.
//   node scripts/build_fi.mjs
// Sources (downloads are cached in inputs/fi, the outline in inputs/eu; delete a file there to fetch it again):
//   Outline     Eurostat GISCO, NUTS 2024 level 3, Finland's regions merged, 1:1 million, © EuroGeographics
//   Capacity    Energiavirasto (the Energy Authority, Finland's regulator), power plant register (Voimalaitosrekisteri), an
//               .xlsx linked from https://energiavirasto.fi/toimitusvarmuus. No licence statement checked. It gives names,
//               types, fuels and maximum capacity, but no coordinates
//   Places      Wikidata (CC0), each row naming its item; EU Joint Research Centre, Open Power Plants Database 2019
//               (CC BY 4.0, inputs/eu/jrc), which also gives the EIC codes; and hand-read approximate positions (table below)
//   Lines       end points hand-read, approximate (table below)
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, dissolve } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IN = path.join(ROOT, 'inputs', 'fi');
const GISCO = 'https://gisco-services.ec.europa.eu/distribution/v2/nuts/geojson/NUTS_RG_01M_2024_4326_LEVL_3.geojson';
const AUTHORITY = 'https://energiavirasto.fi';
const SPARQL = 'SELECT ?p ?c WHERE { ?p wdt:P17 wd:Q33; wdt:P31/wdt:P279* wd:Q159719; wdt:P625 ?c. }';   // power stations in Finland

// ---------- stations: [name on the map, fuel, the register's row name(s), place, JRC plant name for the EIC code]
// place: 'Q…' a Wikidata item; 'JRC' the JRC's position for the named plant; [lat, lon] hand-read from the author's knowledge
// of the town or industrial site in the register's row, approximate (a few km, for the newer wind farms perhaps 20 km).
// Thermal plants carry the fuel "Other", whatever they burn, because the live figures give thermal output as one total; the
// register's main fuel is in the name. Oil-fired reserve turbines stay "Oil".
const STATIONS = [
  // nuclear
  ['Olkiluoto 1', 'Nuclear', ['Olkiluoto 1'], 'JRC', 'Olkiluoto 1'], ['Olkiluoto 2', 'Nuclear', ['Olkiluoto 2'], 'JRC', 'Olkiluoto 2'],
  ['Olkiluoto 3', 'Nuclear', ['Olkiluoto 3'], 'JRC', 'Olkiluoto 3'], ['Loviisa 1', 'Nuclear', ['Loviisa Y1'], 'JRC', 'Loviisa 1'],
  ['Loviisa 2', 'Nuclear', ['Loviisa Y2'], 'JRC', 'Loviisa 2'],
  // hydro
  ['Imatra', 'Hydro', ['Imatra'], 'Q11864761', 'Imatra'], ['Petäjäskoski', 'Hydro', ['Petäjäskoski'], 'Q11887859'], ['Pyhäkoski', 'Hydro', ['Pyhäkoski'], 'Q11889254'],
  ['Seitakorva', 'Hydro', ['Seitakorva'], 'Q5394629'], ['Pirttikoski', 'Hydro', ['Pirttikoski'], 'Q11888266'], ['Taivalkoski', 'Hydro', ['Taivalkoski'], 'Q11896084'],
  ['Ossauskoski', 'Hydro', ['Ossauskoski'], 'Q11994324', 'Ossauskoski'], ['Isohaara', 'Hydro', ['Isohaara'], 'Q18659395', 'Isohaara'],
  ['Harjavalta', 'Hydro', ['Harjavalta'], 'Q11861542'], ['Vanttauskoski', 'Hydro', ['Vanttauskoski'], 'Q19394279'], ['Valajaskoski', 'Hydro', ['Valajaskoski'], 'Q12008820'],
  ['Nuojua', 'Hydro', ['Nuojua'], 'Q19384090'], ['Pamilo', 'Hydro', ['Pamilo'], 'Q7129315'], ['Melo', 'Hydro', ['Melo'], 'Q14835059'],
  ['Tainionkoski', 'Hydro', ['Tainionkoski'], 'Q11896016'], ['Utanen', 'Hydro', ['Utanen'], 'Q12008628'], ['Raasakka', 'Hydro', ['Raasakka'], 'Q11889609'],
  ['Pälli', 'Hydro', ['Pälli'], 'Q11889423'], ['Jylhämä', 'Hydro', ['Jylhämä'], 'Q19376635'], ['Montta', 'Hydro', ['Montta'], 'Q11883198'],
  ['Kolsi', 'Hydro', ['Kolsi'], 'Q11872277'], ['Aittokoski', 'Hydro', ['Aittokoski'], 'Q56171174'], ['Pahkakoski', 'Hydro', ['Pahkakoski'], 'Q18661156'],
  ['Merikoski', 'Hydro', ['Merikoski'], 'Q9252547'], ['Porttipahta', 'Hydro', ['Porttipahta'], [67.970, 26.800]],
  // thermal: combined heat and power, and condensing
  ['Vuosaari (gas CHP)', 'Other', ['Vuosaari A', 'Vuosaari B'], 'JRC', 'Vuosaari'], ['Meri-Pori (coal)', 'Other', ['Meri-Pori'], 'Q11882096', 'Meri-Pori'],
  ['Alholmens Kraft, Pietarsaari (peat and wood CHP)', 'Other', ['Alholma AK 2', 'Pietarsaari (TG6)'], 'JRC', 'Alholmens Kraft'],
  ['Äänekoski mill (black liquor CHP)', 'Other', ['Äänekoski, Biotuotetehdas', 'Äänekoski ht'], 'JRC', 'Äänekoski'],
  ['Suomenoja (gas CHP)', 'Other', ['Suomenojan voimalaitos'], 'JRC', 'Suomenoja'], ['Vaskiluoto (coal CHP)', 'Other', ['Vaskiluoto 2'], 'Q11900623', 'Vaskiluoto'],
  ['Kemi mill (black liquor CHP)', 'Other', ['Kemin biotuotetehdas'], [65.700, 24.600]], ['Keljonlahti (peat CHP)', 'Other', ['Keljonlahti'], 'Q11870799', 'Keljonlahti'],
  ['Anjalankoski (wood residue CHP)', 'Other', ['Anjalankoski'], 'Q125791851'], ['Lielahti (gas CHP)', 'Other', ['Lielahti'], 'Q18660558', 'Lielahti'],
  ['Kaukopää mill, Imatra (black liquor CHP)', 'Other', ['Kaukopää'], 'JRC', 'Kaukopää'], ['Naantali (wood CHP)', 'Other', ['Naantali'], 'Q18660943'],
  ['Kirkniemi mill (gas CHP)', 'Other', ['Kirkniemi'], [60.190, 23.990]], ['Kaukas mill, Lappeenranta (wood CHP)', 'Other', ['Lappeenranta, Kaukaan tehdas', 'Kaukas'], [61.068, 28.235]],
  ['Seinäjoki (peat CHP)', 'Other', ['Seinäjoki (SEVO)'], 'Q18661929', 'Seinäjoki'], ['Haapaniemi, Kuopio (peat CHP)', 'Other', ['Haapaniemi'], 'Q5396398', 'Haapaniemi'],
  ['Oulu mill (black liquor CHP)', 'Other', ['Oulu'], [65.000, 25.430]], ['Uimaharju mill (black liquor CHP)', 'Other', ['Uimaharju 2 + 1 vp/lv'], 'JRC', 'Uimaharju'],
  ['Toppila, Oulu (peat CHP)', 'Other', ['Toppila 2'], 'Q796751', 'Toppila'], ['Raahe steelworks (blast furnace gas CHP)', 'Other', ['Raahe'], 'JRC', 'Raahen Voima'],
  ['Kymi mill, Kuusankoski (wood CHP)', 'Other', ['Kymi', 'Kuusankoski bv'], [60.900, 26.620]], ['Joutseno mill (black liquor CHP)', 'Other', ['Joutseno'], [61.120, 28.520]],
  ['Rauma mills (wood CHP)', 'Other', ['Rauma'], [61.135, 21.465]], ['Pori industrial CHP', 'Other', ['Pori'], [61.570, 21.620]],
  ['Vantaa waste-to-energy (CHP)', 'Other', ['Vantaan jätevoimala'], 'Q18085279'], ['Rauhalahti, Jyväskylä (peat CHP)', 'Other', ['Rauhalahti'], 'Q3432740'],
  ['Kainuun Voima, Kajaani (peat CHP)', 'Other', ['Kavo'], [64.230, 27.720]], ['Porvoo refinery (gas CHP)', 'Other', ['Porvoo kt 2', 'Porvoo kt 3'], [60.310, 25.550]],
  ['Nokia (gas CHP)', 'Other', ['Nokia kombi'], [61.475, 23.505]], ['Kotka mill (black liquor CHP)', 'Other', ['Kotka'], [60.470, 26.935]],
  ['Laanila, Oulu (wood CHP)', 'Other', ['Laanilan biovoimalaitos'], [65.040, 25.520]], ['Hämeenlinna (wood CHP)', 'Other', ['Hämeenlinna'], [60.980, 24.470]],
  ['Naistenlahti, Tampere (wood CHP)', 'Other', ['Naistenlahti 3'], 'Q69564063'], ['Kymijärvi, Lahti (coal and waste-gas CHP)', 'Other', ['Kymijärvi 1', 'Kymijärvi 2'], 'Q5404479', 'Kymijärvi'],
  ['Varkaus mill (black liquor CHP)', 'Other', ['Varkaus lä'], [62.315, 27.875]],
  // oil-fired reserve and peak plants
  ['Forssa reserve turbines', 'Oil', ['Forssa kt'], 'Q11859838'], ['Huutokoski reserve turbines', 'Oil', ['Huutokoski kt'], 'JRC', 'Huutokoski kt'],
  ['Kellosaari reserve plant', 'Oil', ['Kellosaari'], 'Q108884980', 'Kellosaari'], ['Mertaniemi', 'Oil', ['Mertaniemi 1 ja 2'], 'Q23040210'],
  ['Olkiluoto reserve turbines', 'Oil', ['Olkiluoto kt'], 'JRC', 'Olkiluoto kt'], ['Tolkkinen reserve plant', 'Oil', ['Porvoo Tolkkinen'], [60.340, 25.580]],
  ['Kristiinankaupunki reserve turbines', 'Oil', ['Kristiinankaupunki kt'], [62.256, 21.325]],
  // wind farms
  ['Lestijärvi', 'Wind', ['Lestijärvi'], 'Q123300677'], ['Pjelax', 'Wind', ['Pjelax-tuulipuisto'], 'Q123484622'], ['Lappfjärd', 'Wind', ['Lappfjärdin tuulipuisto'], 'Q123469345'],
  ['Karhukangas and Navettakangas', 'Wind', ['Karhukankaan ja Navettakankaan tuulipuisto, Siikajoki'], [64.700, 24.800]],
  ['Piiparinmäki', 'Wind', ['Piiparinmäen tuulipuisto'], 'Q123379067'], ['Mutkalampi', 'Wind', ['Mutkalampi tuulipuisto north', 'Mutkalampi tuulipuisto south'], 'Q123371535'],
  ['Karhunnevankangas', 'Wind', ['Karhunnevankankaan tuulipuisto'], 'Q123511308'], ['Pahkakoski wind farm', 'Wind', ['Pahkakoski, Ii'], [65.450, 26.100]],
  ['Kalistanneva', 'Wind', ['Kalistanneva, Kurikka'], [62.550, 22.250]], ['Karahka', 'Wind', ['Oulainen, Karahka'], [64.200, 24.800]],
  ['Sarvisuo', 'Wind', ['Sarvisuon tuulipuisto'], [65.750, 25.250]], ['Matkussaari', 'Wind', ['Matkussaari, Kurikka'], [62.450, 22.200]],
  ['Niinimäki', 'Wind', ['Niinimäki, Pieksämäki'], [62.300, 27.000]], ['Louhukangas', 'Wind', ['Louhukangas'], 'Q124418955'],
  ['Metsälamminkangas', 'Wind', ['Metsälamminkankaan tuulipuisto'], 'Q124289339'], ['Isoneva', 'Wind', ['Isonevan tuulipuisto'], 'Q123509638'],
  ['Murtotuuli', 'Wind', ['Murtotuulen tuulipuisto'], 'Q123496952'], ['Paskoonharju', 'Wind', ['Paskoonharju 2'], 'Q124453786'],
  ['Metsälä', 'Wind', ['Metsälän tuulivoimapuisto'], 'Q123458351'], ['Mikonkeidas', 'Wind', ['Mikonkeidas, Kristiinankaupunki'], 'Q131101506'],
  ['Storbötet', 'Wind', ['Storbötet'], [63.450, 22.650]], ['Välikangas', 'Wind', ['Välikankaan tuulipuisto'], 'Q124428904'],
  ['Norrskogen', 'Wind', ['Norrskogenin tuulipuisto'], 'Q124476323'], ['Nuolivaara', 'Wind', ['Nuolivaaran tuulipuisto'], 'Q124466050'],
  ['Murtomäki', 'Wind', ['Murtomäen tuulipuisto'], 'Q130387246'], ['Oosinselkä', 'Wind', ['Oosinselkä, Pori, Eurajoki'], 'Q124741948'],
  ['Alajoki-Peuralinna', 'Wind', ['Alajoki-Peuralinna tuulipuisto'], 'Q124734354'], ['Sandbacka', 'Wind', ['Sandbacka'], [63.300, 22.550]],
  ['Mustilankangas', 'Wind', ['Mustilankangas'], 'Q18659767'], ['Oltava', 'Wind', ['Oltavan tuulipuisto'], 'Q124536234'], ['Kalax', 'Wind', ['Kalax'], 'Q124528018'],
];

// ---------- lines: [to, label, share of that neighbour's flow, Finnish end lat, lon, far end lat, lon]. End points are
// hand-read approximate substation or converter positions (Fingrid, Svenska kraftnät, Statnett and Elering station names).
// Shares are indicative capacities; the map uses them only when a flow does not say which line it is on. Finland lists the
// borders with Sweden and Norway (fi comes before no and se).
const LINES = [
  ['_SE1', 'Keminmaa – Svartbyn', 0.35, 65.800, 24.550, 66.050, 22.850],
  ['_SE1', 'Petäjäskoski – Letsi', 0.30, 66.270, 25.340, 66.500, 20.400],
  ['_SE1', 'Aurora Line (Pyhänselkä – Messaure)', 0.35, 65.870, 24.450, 66.690, 20.340],
  ['_SE3', 'Fenno-Skan (Rauma – Dannebo)', 1, 61.120, 21.510, 60.390, 18.130],
  ['_NO4', 'Ivalo – Varangerbotn', 1, 68.660, 27.550, 70.170, 28.560],
  ['EE', 'EstLink 1 (Espoo – Harku)', 0.35, 60.210, 24.550, 59.390, 24.560],
  ['EE', 'EstLink 2 (Anttila – Püssi)', 0.65, 60.370, 25.590, 59.360, 27.040],
  ['RU', 'Yllikkälä – Vyborg (no trade since 2022)', 1, 61.050, 28.150, 60.710, 28.750],
];

// ---------- downloads, cached
async function cached(file, url, headers = {}) {
  if (!fs.existsSync(file)) {
    const r = await fetch(url, { headers: { 'User-Agent': 'power-flow-map-build/1.0', ...headers }, signal: AbortSignal.timeout(180000) });
    if (!r.ok) throw new Error(`${r.status} ${url}`);
    const body = Buffer.from(await r.arrayBuffer());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.part' + process.pid, body);   // then renamed: other builds share inputs/eu
    fs.renameSync(file + '.part' + process.pid, file);
  }
  return fs.readFileSync(file);
}

// ---------- the register: the English sheet (the third) of the .xlsx, read with Node's own inflate
function unzip(b) {
  let end = b.length - 22; while (b.readUInt32LE(end) !== 0x06054b50) end--;
  const out = {};
  for (let i = 0, p = b.readUInt32LE(end + 16); i < b.readUInt16LE(end + 10); i++) {
    const method = b.readUInt16LE(p + 10), size = b.readUInt32LE(p + 20), n = b.readUInt16LE(p + 28), at = b.readUInt32LE(p + 42);
    const start = at + 30 + b.readUInt16LE(at + 26) + b.readUInt16LE(at + 28), data = b.subarray(start, start + size);
    out[b.toString('utf8', p + 46, p + 46 + n)] = () => (method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8');
    p += 46 + n + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  return out;
}
const text = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
function sheetRows(xlsx, sheet) {   // [{ A: …, B: … }]
  const z = unzip(xlsx);
  const strings = [...z['xl/sharedStrings.xml']().matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => text([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(t => t[1]).join('')));
  return [...z[`xl/worksheets/sheet${sheet}.xml`]().matchAll(/<row [^>]*>([\s\S]*?)<\/row>/g)].map(row => {
    const out = {};
    for (const c of row[1].matchAll(/<c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const v = c[3] && /<v>([\s\S]*?)<\/v>/.exec(c[3]); if (v) out[c[1]] = /t="s"/.test(c[2]) ? strings[+v[1]] : text(v[1]);
    }
    return out;
  });
}
async function register() {
  const file = path.join(IN, 'register', 'register.xlsx');
  let url = null;
  if (!fs.existsSync(file)) {   // the link changes with each release
    const page = await fetch(`${AUTHORITY}/toimitusvarmuus`, { signal: AbortSignal.timeout(60000) }).then(r => r.text());
    const href = /href="([^"]*voimalaitosrekisteri[^"#]*\.xlsx[^"]*)"/i.exec(page)?.[1];
    if (!href) throw new Error('no register link on the Energy Authority\'s page');
    url = new URL(href.replace(/&amp;/g, '&'), AUTHORITY).href;
  }
  const rows = sheetRows(await cached(file, url), 3);
  const head = rows.findIndex(r => r.A === 'Name');
  if (head < 0 || rows[head].H !== 'Type' || !/^Maximum, total/i.test(rows[head].R) || rows[head].U !== 'Main fuel') throw new Error('the register\'s columns have changed');
  return { updated: rows[0].C, rows: rows.slice(head + 1).filter(r => r.A).map(r => ({ name: r.A.trim(), type: r.H || '', fuel: r.U || '', mw: +r.R || 0 })) };
}
// the register's type and main fuel -> the map's fuel
function fuelOf(r) {
  if (r.type === 'Hydro power') return 'Hydro';
  if (r.type === 'Wind power') return 'Wind';
  if (r.type === 'Solar') return 'Solar';
  if (r.type === 'Nuclear energy') return 'Nuclear';
  if (r.type === 'Separate electricity production' && /distillates/i.test(r.fuel)) return 'Oil';
  return 'Other';   // all other thermal plant
}

function csv(s) {
  const lines = s.split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v])));
}

async function main() {
  // ---------- outline
  const nuts = JSON.parse(await cached(path.join(ROOT, 'inputs', 'eu', 'NUTS_RG_01M_2024_4326_LEVL_3.geojson'), GISCO));
  const regions = nuts.features.filter(f => f.properties.CNTR_CODE === 'FI').map(f => f.geometry);
  if (regions.length < 19) throw new Error('Finnish regions missing from the outline file');
  const rings = geoRings(dissolve(regions), { tol: 1.0, minArea: 8 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys)), Math.ceil(Math.max(...xs)), Math.ceil(Math.max(...ys))];

  // ---------- register, places
  const reg = await register();
  const wd = JSON.parse(await cached(path.join(IN, 'wikidata.json'), `https://query.wikidata.org/sparql?query=${encodeURIComponent(SPARQL)}`, { Accept: 'application/sparql-results+json' }));
  const places = new Map(wd.results.bindings.map(b => { const [lon, lat] = b.c.value.slice(6, -1).split(' ').map(Number); return [b.p.value.split('/').pop(), [lat, lon]]; }));
  const jrc = new Map(csv(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8')).filter(r => r.country === 'Finland').map(r => [r.name_p, r]));

  // ---------- stations
  const units = [], from = { Wikidata: 0, JRC: 0, hand: 0 }, taken = new Set();
  let n = 0;
  for (const [name, fuel, names, place, plant] of STATIONS) {
    const rows = reg.rows.filter(r => names.includes(r.name));
    const lost = names.filter(x => !rows.some(r => r.name === x)); if (lost.length) throw new Error(`not in the register: ${lost.join(', ')}`);
    for (const r of rows) { if (taken.has(r)) throw new Error(`register row used twice: ${r.name}`); taken.add(r); }
    const j = plant ? jrc.get(plant) : null; if (plant && !j) throw new Error('JRC plant missing: ' + plant);
    let at, how;
    if (Array.isArray(place)) { at = place; how = 'hand'; }
    else if (place === 'JRC') { at = [+j.lat, +j.lon]; how = 'JRC'; }
    else { at = places.get(place); how = 'Wikidata'; if (!at) throw new Error(`Wikidata item ${place} (${name}) has no position`); }
    from[how]++;
    const mw = Math.round(rows.reduce((s, r) => s + r.mw, 0) * 10) / 10;
    units.push([j?.eic_p || `FI-${++n}`, ...ll(at[0], at[1]), '_FI', fuel, name, mw]);
  }
  if (new Set(units.map(u => u[0])).size !== units.length) throw new Error('duplicate station ids');

  const cap = {};
  for (const r of reg.rows) cap[fuelOf(r)] = (cap[fuelOf(r)] || 0) + r.mw;
  for (const f in cap) cap[f] = Math.round(cap[f]);

  const lines = LINES.map(([to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone: '_FI', to, label, share, x1, y1, x2, y2 }; });

  const geo = { cc: 'fi', name: 'Finland', view, zones: { _FI: { name: 'Finland', d: pathOf(rings), cx, cy, slug: 'finland' } }, links: [], units, cap: { _FI: cap }, lines };
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-fi.json'), JSON.stringify(geo));

  console.log(`Finland: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`Register (${reg.updated}): ${reg.rows.length} rows; ${units.length} stations drawn, placed by Wikidata ${from.Wikidata}, JRC ${from.JRC}, hand ${from.hand}; ${units.filter(u => !u[0].startsWith('FI-')).length} with an EIC code`);
  for (const f in cap) console.log(`  ${f.padEnd(8)} installed ${String(cap[f]).padStart(5)} MW, drawn ${String(Math.round(units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0))).padStart(5)} MW`);
  console.log(`Border lines: ${lines.length}`);
}
main().catch(e => { console.error(e); process.exitCode = 1; });
