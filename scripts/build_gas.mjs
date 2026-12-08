// Writes data/gas.json: where Europe's metered gas points are, the real pipe routes that exist as open data, and a short
// arrow axis for every border point. The server joins daily flows to it by ENTSOG pointKey; the page draws it.
//   node scripts/build_gas.mjs
// Downloads are cached in inputs/gas (git-ignored); delete a file there to fetch it again.
//
// Sources
//   Points      ENTSOG Transparency Platform: connection points, operator point directions, interconnections. They give
//               pointKey, label, type, operators and countries, but no geography: tpMapX/Y are positions on ENTSOG's own
//               drawn map (about 100 km off), so they are not used. Terms of use 5.1/5.2: re-use in good faith, credit
//               "ENTSOG TP [DD-MM-YYYY] https://transparency.entsog.eu/".
//   Routes      Norwegian Offshore Directorate (Sodir) FactMaps, main pipelines: Norway's gas lines and export trunks. NLOD.
//               EMODnet Human Activities, pipelines (European Commission; compiled from national authorities): the other
//               subsea gas lines. CC BY 4.0.
//               ODRÉ (Open Data Réseaux Énergies): NaTran (GRTgaz) and Teréga transmission networks. Licence Ouverte 2.0.
//               Nothing else is drawn: no OpenStreetMap, no tracing of ENTSOG or GIE maps (owner decision, 8 Dec 2026).
//   Positions   One source per site, in this order (the SITES table below names it in each row):
//               1 the end of an official pipe layer (Sodir, EMODnet, ODRÉ);
//               2 a register: Marktstammdatenregister (Bundesnetzagentur, DL-DE BY 2.0) for German storage and LNG units,
//                 and Eurostat GISCO LAU 2024 (municipal boundaries, (c) EuroGeographics) for the municipality a point is
//                 named after: a border point sits where that municipality meets the neighbouring country;
//                 the national gazetteers Kadaster PDOK Locatieserver (Netherlands, BAG settlements) and the ONS Index of
//                 Place Names in Great Britain (Office for National Statistics, OGL), and the EMODnet Human Activities
//                 port locations (European Commission) for terminals that stand inside a named port;
//               3 nothing published found: the row says `unverified`, keeps the position the operator's description
//                 implies (terminal, port, landfall, metering station) and is printed at the end of every build.
//               Every row carries that described position as well. Rows with a source must land within 12 km of it, so
//               a wrong name or a wrong guess stops the build instead of drawing a point in the wrong place.
//               Owner rule (8 Dec 2026): original publishers only, so an own guess is never a source. Each node records
//               the URL of the layer or service its position came from (`url`).
//
// What a node is
//   One physical site and one role. ENTSOG lists a site once per operator and often once more as a virtual point, so a
//   node carries several pointKeys; each pointKey is in one node only. Kinds:
//     border      cross-border point, or the landfall of an import line. `ax` = [a, b, ux, uy]: the two systems it joins,
//                 in alphabetical order, and the unit vector (map km, y down) of flow from a to b.
//     lng         LNG terminal send-out          production  production entry          storage  position only for now
//     transfer    hand-over between two operators inside one country that carries outside gas (TAP, IGB)
//   Country codes are ENTSOG's (UK, GR), plus NI for Northern Ireland, which ENTSOG treats as a system of its own.
//   `cc` says where the node stands; `ax` says what it joins (a landfall stands in one country and joins two).
//   A virtual point (VIP) is kept in the node of the largest physical point it covers; `vips` lists what each one
//   covers, so the server can avoid counting a flow twice.
import { mkdir, readFile, writeFile, rename, stat } from 'node:fs/promises';
import { ll, simplify, parsePath } from './eu_proj.mjs';

const root = new URL('../', import.meta.url), cache = new URL('inputs/gas/', root);
const TP = 'https://transparency.entsog.eu/api/v1/';
// The gas day used only to report how many flowing points the table covers. It does not change data/gas.json.
const FLOW_DAY = process.env.GAS_DAY || '2026-12-06';
// Where each position layer is published; every node carries the one it was placed from (`url`).
const EMODNET_WFS = 'https://ows.emodnet-humanactivities.eu/wfs?service=WFS&version=2.0.0&request=GetFeature&typeNames=emodnet:';
const ONS = 'https://services1.arcgis.com/ESMARspQHYMw9BZ9/ArcGIS/rest/services/Index%20of%20Place%20Names%20in%20Great%20Britain%20(July%202016)_new/FeatureServer/0';
const PDOK = 'https://api.pdok.nl/bzk/locatieserver/search/v3_1/free';
const URLS = {
  sodir: 'https://factmaps.sodir.no/api/rest/services/DataService/Data/FeatureServer/6100',
  emodnet: EMODNET_WFS + 'pipelines', port: EMODNET_WFS + 'portlocations',
  odre: 'https://odre.opendatasoft.com/explore/dataset/trace-du-reseau-grt-250/',
  lau: 'https://gisco-services.ec.europa.eu/distribution/v2/lau/geojson/LAU_RG_01M_2024_4326.geojson',
  mastr: 'https://www.marktstammdatenregister.de/MaStR', ons: ONS, pdok: PDOK,
};
const nap = ms => new Promise(r => setTimeout(r, ms));
const r1 = v => Math.round(v * 10) / 10;

// ---------- downloads
async function input(file, url, { json = true, tries = 5 } = {}) {
  const f = new URL(file, cache);
  try { const b = await readFile(f); return json ? JSON.parse(b.toString('utf8')) : b; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (let n = 1; ; n++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(600000), headers: { 'user-agent': 'Mozilla/5.0 (map build script)' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);   // ENTSOG answers 503 "Too many exports are running" under load
      const b = Buffer.from(await res.arrayBuffer());
      if (json) JSON.parse(b.toString('utf8'));
      await mkdir(cache, { recursive: true });
      await writeFile(new URL(file + '.part', cache), b); await rename(new URL(file + '.part', cache), f);
      console.log(`fetched ${file} (${Math.round(b.length / 1024)} KB)`);
      return json ? JSON.parse(b.toString('utf8')) : b;
    } catch (e) { if (n === tries) throw new Error(`${url}: ${e.message}`); await nap(15000 * n); }
  }
}

// ---------- geometry in map km
const proj = ([lon, lat]) => ll(lat, lon);
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const lineKm = pts => { let s = 0; for (let i = 1; i < pts.length; i++) s += dist(pts[i - 1], pts[i]); return s; };
const lineD = pts => 'M' + pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L');   // an open line: M x,y L x,y …
function segDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}
const inside = (p, rings) => { let c = false; for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++)
  if ((r[i][1] > p[1]) !== (r[j][1] > p[1]) && p[0] < (r[j][0] - r[i][0]) * (p[1] - r[i][1]) / (r[j][1] - r[i][1]) + r[i][0]) c = !c; return c; };
function ringsDist(p, rings) {   // 0 inside, else km to the nearest edge
  if (inside(p, rings)) return 0;
  let d = Infinity;
  for (const r of rings) { if (p[0] < r.x0 - d || p[0] > r.x1 + d || p[1] < r.y0 - d || p[1] > r.y1 + d) continue;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) d = Math.min(d, segDist(p, r[j], r[i])); }
  return d;
}
function nearestOn(p, rings) {   // the point of an outline nearest to p
  let best = null, d = Infinity;
  for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const a = r[j], b = r[i], dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L)) : 0, q = [a[0] + t * dx, a[1] + t * dy], k = dist(p, q); if (k < d) { d = k; best = q; } }
  return best;
}
const boxed = r => { r.x0 = Math.min(...r.map(p => p[0])); r.x1 = Math.max(...r.map(p => p[0])); r.y0 = Math.min(...r.map(p => p[1])); r.y1 = Math.max(...r.map(p => p[1])); return r; };
const lines = g => (!g ? [] : g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : []);
const slug = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/ø/g, 'o').replace(/æ/g, 'ae').replace(/ß/g, 'ss').replace(/ł/g, 'l').replace(/đ/g, 'd').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// A grid of points already drawn, to drop a line that runs beside one (twin strings, and EMODnet's copies of Sodir lines)
function nearGrid(cell = 1.5) {
  const m = new Set(), k = (x, y) => Math.floor(x / cell) + ',' + Math.floor(y / cell);
  const walk = (pts, fn) => { for (let i = 1; i < pts.length; i++) { const n = Math.max(1, Math.ceil(dist(pts[i - 1], pts[i]) / (cell / 2)));
    for (let s = 0; s <= n; s++) fn(pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * s / n, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * s / n); } };
  return {
    add: pts => walk(pts, (x, y) => m.add(k(x, y))),
    share: pts => { let n = 0, hit = 0; walk(pts, (x, y) => { n++; const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) if (m.has((cx + i) + ',' + (cy + j))) { hit++; return; } }); return n ? hit / n : 0; },
  };
}
// Segments that meet end to end become one line (ODRÉ publishes about four vertices per segment)
function joinLines(segs) {
  const key = p => p[0].toFixed(5) + ',' + p[1].toFixed(5), at = new Map();
  segs.forEach((l, i) => { for (const p of [l[0], l.at(-1)]) { const k = key(p); (at.get(k) || at.set(k, []).get(k)).push(i); } });
  const used = new Uint8Array(segs.length), out = [];
  const next = p => { const a = at.get(key(p)); if (a.length !== 2) return -1; const i = used[a[0]] ? a[1] : a[0]; return used[i] ? -1 : i; };   // only through a plain joint, never a branch
  segs.forEach((l, i) => {
    if (used[i]) return; used[i] = 1; let chain = l.slice();
    for (let pass = 0; pass < 2; pass++) {
      for (let j; (j = next(chain.at(-1))) >= 0;) { used[j] = 1; const s = segs[j]; chain = chain.concat((key(s[0]) === key(chain.at(-1)) ? s : s.slice().reverse()).slice(1)); }
      chain.reverse();
    }
    out.push(chain);
  });
  return out;
}

// ---------- routes
const TOL = 1;   // km, Douglas-Peucker
// Lines whose terminal no longer takes gas, though EMODnet still calls them Active: Theddlethorpe closed in August 2018.
const DEAD = /THEDDLETHORPE/;
// Friendlier names for the lines a metered point sits on, and the nodes they feed one to one
const EMODNET_NAMES = [
  [/^BACTON TO ZEEBRUGE$/, 'Interconnector (Bacton – Zeebrugge)', ['bacton-iuk', 'zeebrugge-izt']],
  [/^BBL BALGZAND TO BACTON$/, 'BBL (Balgzand – Bacton)', ['julianadorp', 'bacton-bbl']],
  [/^INTERCONNECTOR 1 SCOTLAND TO IRELAND IC1$/, 'Interconnector 1 (Scotland – Ireland)', ['moffat']],
  [/^INTERCONNECTOR 2 SCOTLAND TO IRELAND IC2$/, 'Interconnector 2 (Scotland – Ireland)', ['moffat']],
  [/^SCOTLAND TO N IRELAND PIPELINE \(SNIP\)$/, 'Scotland – Northern Ireland pipeline (SNIP)', ['twynholm']],
  [/^ROUGH 47\/3B IMPORT\/EXPORT$/, 'Rough – Easington', ['rough']],
  [/^Balticconnector$/, 'Balticconnector', ['balticconnector']],
  [/^NORD STREAM 1$/, 'Nord Stream 1', ['greifswald']],
];
const SODIR_NODES = { 'zeepipe-i': ['zeebrugge-zpt'], 'europipe-i': ['dornum'], 'europipe-ii': ['dornum'], 'norpipe-gassledning': ['emden'], franpipe: ['dunkerque'],
  langeled: ['easington'], vesterled: ['st-fergus'], 'baltic-pipe': ['north-sea-entry', 'baltic-pipe'] };
const title = s => s.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()).replace(/\bTo\b/g, 'to').replace(/\b(Cats|Seal|Flags|Sage|Sirge|Nlgp|Hfc|Wos|Eos|Md|Pp|Ar|Cp|Pt|Bt|Ap|A2d|Mcp01)\b/g, c => c.toUpperCase());

async function buildRoutes() {
  const routes = [], ends = [], verts = { sodir: [], emodnet: [], odre: [] }, whole = [], grid = nearGrid(), stats = {};
  const count = (src, km) => { const s = stats[src] || (stats[src] = { routes: 0, km: 0 }); s.routes++; s.km += km; };
  const noteEnds = (src, name, pts) => { ends.push({ src, name, p: pts[0] }, { src, name, p: pts.at(-1) }); for (const p of pts) verts[src].push({ name, p }); if (src !== 'odre') whole.push({ src, name, pts }); };

  // Sodir: gas lines in service, one route per named system (Zeepipe I is two features; Statpipe is five)
  const sodir = await input('sodir_pipelines.geojson', 'https://factmaps.sodir.no/api/rest/services/DataService/Data/FeatureServer/6100/query?where=1%3D1&outFields=*&f=geojson&outSR=4326');
  const groups = new Map();
  for (const f of sodir.features) {
    const p = f.properties; if (p.pplMedium !== 'Gas' || p.pplCurrentPhase !== 'IN SERVICE' || !f.geometry) continue;
    // Two lines have no map label: the Baltic Pipe from its tee on Europipe II to Poland, and a short Gassled piece
    const name = /NYBRO TEE/.test(p.pplName) ? 'Baltic Pipe' : (p.pplMapLabel || '').trim().replace('Statpipie', 'Statpipe') || title(p.pplName.replace(/^[\d." ]+Gas /, ''));
    for (const l of lines(f.geometry)) (groups.get(name) || groups.set(name, []).get(name)).push(l.map(proj));
  }
  for (const [name, parts] of groups) {
    let d = '', km = 0;
    for (const pts of parts) { km += lineKm(pts); grid.add(pts); noteEnds('sodir', name, pts); d += lineD(simplify(pts, TOL)); }
    routes.push({ id: slug(name), name, d, nodes: SODIR_NODES[slug(name)] || [], source: 'sodir' }); count('sodir', km);
  }

  // EMODnet: gas lines called Active, of 25 km or more and 16 inches or more (shorter and thinner ones are field
  // flowlines and gas-lift lines), outside Norway's own set, and not running beside a line already kept. Longest first, so of two twin strings the longer one stays.
  const emod = await input('emodnet_pipelines.geojson', 'https://ows.emodnet-humanactivities.eu/wfs?service=WFS&version=2.0.0&request=GetFeature&typeNames=emodnet:pipelines&outputFormat=application/json');
  const cand = [];
  for (const f of emod.features) {
    const p = f.properties, name = (p.name || '').trim(), named = EMODNET_NAMES.find(n => n[0].test(name));
    const parts = lines(f.geometry).map(l => l.map(proj)); if (!parts.length) continue;
    if (/^Gas/.test(p.medium || '')) for (const pts of parts) noteEnds('emodnet', name, pts);   // every gas line may place a terminal, drawn or not
    else if (named || /^Gasoducto Magreb$/.test(name)) for (const pts of parts) noteEnds('emodnet', name, pts);   // Maghreb–Europe: EMODnet leaves its medium empty, so only its ends are used (Tarifa), not drawn
    const km = parts.reduce((s, pts) => s + lineKm(pts), 0);
    const ok = named || (p.status === 'Active' && /^Gas/.test(p.medium || '') && p.country !== 'Norway' && km >= 25 && parseFloat(p.size_in) >= 16 && !DEAD.test(name));
    if (ok) cand.push({ name, named, parts, km });
  }
  cand.sort((a, b) => b.km - a.km);
  const seen = new Set();
  for (const c of cand) {
    const keep = c.parts.filter(pts => { if (grid.share(pts) >= 0.8) return false; grid.add(pts); return true; });   // Nord Stream 1 is drawn as two strings: one stays
    if (!keep.length) continue;
    let id = slug(c.named ? c.named[1] : c.name); while (seen.has(id) || routes.some(r => r.id === id)) id += '-2'; seen.add(id);
    const r = { id, name: c.named ? c.named[1] : title(c.name), d: keep.map(pts => lineD(simplify(pts, TOL))).join(''), nodes: c.named ? c.named[2] : [], source: 'emodnet' };
    if (/^NORD STREAM/.test(c.name)) r.idle = 1;   // blown up in September 2022; kept so the page can grey it or leave it out
    routes.push(r); count('emodnet', keep.reduce((s, pts) => s + lineKm(pts), 0));
  }

  // ODRÉ: the whole French transmission network. The files carry no name, diameter or pressure, so trunk lines cannot be
  // told from laterals: everything is kept as one faint path per operator. Joined pieces under 2 km are dropped; paths are simplified to 2 km.
  for (const [id, name, file, ds] of [['fr-natran', 'NaTran network (France)', 'odre_grtgaz.geojson', 'trace-du-reseau-grt-250'], ['fr-terega', 'Teréga network (France)', 'odre_terega.geojson', 'terega-trace-du-reseau']]) {
    const g = await input(file, `https://odre.opendatasoft.com/api/explore/v2.1/catalog/datasets/${ds}/exports/geojson`);
    let d = '', km = 0;
    for (const l of joinLines(g.features.flatMap(f => lines(f.geometry)).filter(l => l.length > 1))) {
      const pts = l.map(proj), len = lineKm(pts); noteEnds('odre', name, pts);
      if (len < 2) continue; km += len; d += lineD(simplify(pts, 2));   // 2 km: the faint backdrop needs no more, and it saves 30 KB
    }
    routes.push({ id, name, d, nodes: [], source: 'odre' }); count('odre', km);
  }
  return { routes, ends, verts, whole, stats };
}

// ---------- registers
// Eurostat GISCO LAU 2024: 98,000 municipalities, 150 MB. Read once by scanning for each feature (parsing it whole needs
// gigabytes), then only the names, centres and the outlines the table asks for are kept in inputs/gas/lau_*.json.
const fold = s => slug(s.split(',')[0].split(' / ')[0].replace(/^(Oraş|Municipiul|Comuna) /, ''));   // "Lebus, Stadt" -> lebus; "Voeren / Fourons" -> voeren; "Oraş Isaccea" -> isaccea
async function lauFeatures(each) {
  const b = await input('lau_2024.geojson', 'https://gisco-services.ec.europa.eu/distribution/v2/lau/geojson/LAU_RG_01M_2024_4326.geojson', { json: false });
  let depth = 0, str = false, esc = false, start = -1;
  for (let i = 0; i < b.length; i++) { const c = b[i];
    if (str) { if (esc) esc = false; else if (c === 92) esc = true; else if (c === 34) str = false; continue; }
    if (c === 34) str = true;
    else if (c === 123) { if (++depth === 2) start = i; }
    else if (c === 125) { if (depth-- === 2) { const f = JSON.parse(b.toString('utf8', start, i + 1)); if (f.type === 'Feature') each(f); } } }
}
const outer = g => (g.type === 'Polygon' ? [g.coordinates] : g.coordinates).map(p => p[0]);
async function loadLau() {
  let index;
  try { index = JSON.parse(await readFile(new URL('lau_index.json', cache), 'utf8')); } catch {
    index = [];
    await lauFeatures(f => { const p = f.properties, big = outer(f.geometry).map(r => r.map(proj)).reduce((a, r) => (r.length > a.length ? r : a));
      let cx = 0, cy = 0, s = 0; for (let i = 0, j = big.length - 1; i < big.length; j = i++) { const w = big[j][0] * big[i][1] - big[i][0] * big[j][1]; cx += (big[j][0] + big[i][0]) * w; cy += (big[j][1] + big[i][1]) * w; s += w; }
      index.push([p.GISCO_ID, p.CNTR_CODE, p.LAU_NAME, r1(cx / (3 * s)), r1(cy / (3 * s))]); });
    await writeFile(new URL('lau_index.json', cache), JSON.stringify(index));
  }
  let rings = {}; try { rings = JSON.parse(await readFile(new URL('lau_rings.json', cache), 'utf8')); } catch { /* first run */ }
  const byName = new Map(), byId = new Map();
  for (const u of index) { byId.set(u[0], u); const k = u[1] + ':' + fold(u[2]); (byName.get(k) || byName.set(k, []).get(k)).push(u); }
  const want = new Set();
  return {
    find(spec) {   // "NL:Oldambt" or "#LT_59" -> every unit of that name (there are 20 Neustadts)
      if (spec[0] === '#') { const u = byId.get(spec.slice(1)); if (!u) throw new Error('no LAU ' + spec); return [u]; }
      const [cc, name] = spec.split(':'), a = byName.get((cc === 'GR' ? 'EL' : cc) + ':' + fold(name));
      if (!a) throw new Error(`no municipality "${spec}" in GISCO LAU 2024`);
      return a;
    },
    need(u) { want.add(u[0]); },
    async load() {   // outlines of the wanted units, as rings in map km
      const missing = [...want].filter(id => !rings[id]);
      if (missing.length) { const m = new Set(missing);
        await lauFeatures(f => { if (m.has(f.properties.GISCO_ID)) rings[f.properties.GISCO_ID] = outer(f.geometry).map(r => r.map(proj)); });
        await writeFile(new URL('lau_rings.json', cache), JSON.stringify(rings)); }
      return id => rings[id];
    },
  };
}

// ---------- the sites
// [id, name, kind, where, lat, lon, how, pointKeys, note]
//   where  border: the two systems it joins, e.g. 'DE NL'. Other kinds: the country it stands in.
//   lat, lon  the hand position: the terminal, landfall, station or border crossing the operator names. It is the
//          position itself when `how` is empty, and the cross-check otherwise.
//   how    ''                 nothing published found: the row is `unverified`; the note says what was placed
//          'sodir:Name'       nearest end of that Sodir line; 'sodir~:Name' its nearest vertex (a landfall along a line)
//          'emodnet:REGEX'    nearest end of an EMODnet gas line of that name ('emodnet' alone: of any gas line)
//          'lau:CC:Name'      centre of that municipality (GISCO LAU 2024); '#ID' instead of CC:Name gives the GISCO id
//          'lau:CC:Name>XX'   where that municipality meets country XX, nearest the hand position
//          'lau:A|B'          where municipalities A and B meet
//          'port:NAME'        EMODnet port location of that name (the terminal stands in that port; the position is the port's)
//          'ons:Name|TYPE'    ONS Index of Place Names, GB: the place of that name and type (LOC locality, PAR parish, BUA built-up area)
//          'pdok:TYPE:Name'   Kadaster PDOK Locatieserver: the first object of that type (woonplaats) of that name
//          'mastr:REGEX'      Marktstammdatenregister units of that name: their coordinates, or their municipality's centre
//          '…+odre'           then moved to the nearest vertex of the French network within 4 km (the pipe itself)
//   note   what was placed, for hand rows; a remark otherwise. '*' at the start marks a line or point that carries no gas now.
const B = 'border', L = 'lng', P = 'production', S = 'storage', T = 'transfer';
const SITES = [
  // ----- Germany – Netherlands. VIP TTF-THE-H is kept at Oude Statenzijl (three operators' H-gas points), the L-gas VIP at Zevenaar.
  ['oude-statenzijl', 'Oude Statenzijl / Bunde', B, 'DE NL', 53.20, 7.21, 'lau:NL:Oldambt|DE:Bunde', 'ITP-00076 ITP-00102 ITP-00103 ITP-00107 ITP-00118 ITP-00507 ITP-00516 ITP-10012 ITP-00554 ITP-00553'],
  ['vlieghuis', 'Vlieghuis / Kalle', B, 'DE NL', 52.67, 6.78, 'lau:NL:Coevorden>DE', 'ITP-00151'],
  ['winterswijk', 'Winterswijk / Vreden', B, 'DE NL', 52.00, 6.79, 'lau:NL:Winterswijk>DE', 'ITP-00078'],
  ['zevenaar', 'Zevenaar / Elten', B, 'DE NL', 51.90, 6.13, 'lau:NL:Zevenaar|DE:Emmerich am Rhein', 'ITP-00259 ITP-10010 ITP-00552'],
  ['dinxperlo', 'Dinxperlo', B, 'DE NL', 51.86, 6.49, 'lau:NL:Aalten>DE', 'ITP-00305'],
  ['tegelen', 'Tegelen', B, 'DE NL', 51.34, 6.19, 'lau:NL:Venlo>DE', 'ITP-00244'],
  ['haanrade', 'Haanrade', B, 'DE NL', 50.88, 6.08, 'lau:NL:Kerkrade>DE', 'ITP-00071'],
  ['bocholtz', 'Bocholtz / Vetschau', B, 'DE NL', 50.82, 6.03, 'lau:NL:Simpelveld>DE', 'ITP-00169 ITP-00025 ITP-00551'],
  // ----- Belgium and Luxembourg
  ['zelzate', 'Zelzate', B, 'BE NL', 51.21, 3.81, 'lau:BE:Zelzate>NL', 'ITP-00101 ITP-00110'],
  ['zandvliet', 'Zandvliet', B, 'BE NL', 51.37, 4.30, 'lau:BE:Antwerpen>NL', 'ITP-00088 ITP-00555'],
  ['hilvarenbeek', 'Hilvarenbeek / Poppel', B, 'BE NL', 51.45, 5.05, 'lau:NL:Hilvarenbeek|BE:Ravels', 'ITP-00038 ITP-00254 ITP-00648'],
  ['s-gravenvoeren', "'s-Gravenvoeren", B, 'BE NL', 50.77, 5.77, 'lau:BE:Voeren>NL', 'ITP-00258', "one ENTSOG point for two crossings ('s-Gravenvoeren and Dilsen / Obbicht); drawn at 's-Gravenvoeren"],
  ['eynatten', 'Eynatten / Raeren / Lichtenbusch', B, 'BE DE', 50.70, 6.11, 'lau:BE:Raeren>DE', 'ITP-00112 ITP-00159 ITP-00614 ITP-00542'],
  ['petange', 'Bras / Pétange', B, 'BE LU', 49.56, 5.86, 'lau:LU:Pétange>BE', 'ITP-00113', 'one ENTSOG point for two crossings (Bras and Pétange); drawn at Pétange'],
  ['remich', 'Remich', B, 'DE LU', 49.545, 6.37, 'lau:LU:Remich>DE', 'ITP-00072'],
  ['taisnieres', 'Blaregnies / Taisnières', B, 'BE FR', 50.36, 3.88, 'lau:FR:Taisnières-sur-Hon>BE+odre', 'ITP-00115 ITP-00152 ITP-00526'],
  ['alveringem', 'Alveringem', B, 'BE FR', 50.97, 2.63, 'lau:BE:Alveringem>FR+odre', 'LNG-00005', 'ENTSOG files it under LNG: the line from the Dunkerque terminal into Belgium'],
  // ----- France
  ['medelsheim', 'Obergailbach / Medelsheim', B, 'DE FR', 49.13, 7.24, 'lau:FR:Obergailbach>DE+odre', 'ITP-00137 ITP-00540'],
  ['oltingue', 'Oltingue / Rodersdorf', B, 'CH FR', 47.49, 7.42, 'lau:FR:Oltingue|CH:Rodersdorf+odre', 'ITP-00039'],
  ['jura', 'Jura (La Cure)', B, 'CH FR', 46.465, 6.075, 'lau:FR:Les Rousses>CH+odre', 'ITP-00281'],
  ['larrau', 'Larrau', B, 'ES FR', 42.96, -1.00, 'lau:FR:Larrau>ES+odre', 'ITP-00018 ITP-00304'],
  ['irun', 'Biriatou / Irun', B, 'ES FR', 43.34, -1.76, 'lau:FR:Biriatou|ES:Irun+odre', 'ITP-00033'],
  // ----- Iberia
  ['badajoz', 'Badajoz / Campo Maior', B, 'ES PT', 38.99, -7.03, 'lau:ES:Badajoz>PT', 'ITP-00064 ITP-00286'],
  ['tui', 'Valença do Minho / Tui', B, 'ES PT', 42.04, -8.645, 'lau:ES:Tui>PT', 'ITP-00052'],
  ['almeria', 'Almería (Medgaz)', B, 'DZ ES', 36.84, -2.39, '', 'ITP-00048', 'Medgaz landfall, Playa del Perdigal, east of Almería'],
  ['tarifa', 'Tarifa (Maghreb – Europe)', B, 'ES MA', 36.10, -5.80, 'emodnet:Gasoducto Magreb', 'ITP-00082', 'Maghreb–Europe landfall on the coast of Tarifa municipality, near Zahara de los Atunes (to about 5 km)'],
  // ----- Italy
  ['mazara', 'Mazara del Vallo (Transmed)', B, 'DZ IT', 37.66, 12.53, '', 'ITP-00093', 'Transmed landfall at Capo Feto, Mazara del Vallo'],
  ['gela', 'Gela (Greenstream)', B, 'IT LY', 37.06, 14.27, 'port:Gela', 'ITP-00074', 'Greenstream landfall and receiving terminal, Gela'],
  ['melendugno', 'Melendugno (TAP)', B, 'AL IT', 40.30, 18.39, '', 'ITP-00008', 'TAP landfall at San Foca, Melendugno'],
  ['passo-gries', 'Passo Gries / Griespass', B, 'CH IT', 46.46, 8.37, 'lau:IT:Formazza>CH', 'ITP-00136'],
  ['bizzarone', 'Bizzarone', B, 'CH IT', 45.835, 8.945, 'lau:IT:Bizzarone>CH', 'ITP-00278'],
  ['tarvisio', 'Tarvisio / Arnoldstein', B, 'AT IT', 46.545, 13.66, 'lau:IT:Tarvisio|AT:Arnoldstein', 'ITP-00040'],
  ['gorizia', 'Gorizia / Šempeter', B, 'IT SI', 45.93, 13.635, 'lau:IT:Gorizia|SI:Šempeter-Vrtojba', 'ITP-00049'],
  ['san-marino', 'San Marino', B, 'IT SM', 43.975, 12.50, '', 'ITP-00283', 'the border at Dogana'],
  // ----- Austria and its neighbours
  ['baumgarten', 'Baumgarten', B, 'AT SK', 48.31, 16.88, 'lau:AT:Weiden an der March>SK', 'ITP-00168'],
  ['oberkappel', 'Oberkappel', B, 'AT DE', 48.56, 13.77, 'lau:AT:Oberkappel>DE', 'ITP-00140 ITP-00539'],
  ['uberackern', 'Überackern / Burghausen', B, 'AT DE', 48.19, 12.87, 'lau:AT:Überackern>DE', 'ITP-00007 ITP-00019'],
  ['kiefersfelden', 'Kiefersfelden / Kufstein', B, 'AT DE', 47.61, 12.19, 'lau:DE:Kiefersfelden>AT', 'ITP-00070 ITP-00282 ITP-00291'],
  ['pfronten', 'Pfronten / Vils', B, 'AT DE', 47.57, 10.58, 'lau:DE:Pfronten>AT', 'ITP-00206'],
  ['lindau', 'Lindau', B, 'AT DE', 47.555, 9.735, 'lau:AT:Hörbranz>DE', 'ITP-00227'],
  ['mosonmagyarovar', 'Mosonmagyaróvár', B, 'AT HU', 47.87, 17.27, 'lau:HU:Mosonmagyaróvár', 'ITP-00043', 'named for the Hungarian station, 8 km inside the border'],
  ['murfeld', 'Murfeld / Ceršak', B, 'AT SI', 46.705, 15.67, 'lau:SI:Šentilj>AT', 'ITP-00079'],
  ['rogatec', 'Rogatec', B, 'HR SI', 46.225, 15.70, 'lau:SI:Rogatec>HR', 'ITP-00042'],
  // ----- Hungary, Slovakia, Czechia, Poland
  ['dravaszerdahely', 'Drávaszerdahely', B, 'HR HU', 45.83, 18.16, 'lau:HU:Drávaszerdahely>HR', 'ITP-00011'],
  ['balassagyarmat', 'Balassagyarmat / Veľké Zlievce', B, 'HU SK', 48.085, 19.30, 'lau:HU:Balassagyarmat>SK', 'ITP-00027'],
  ['csanadpalota', 'Csanádpalota', B, 'HU RO', 46.22, 20.72, 'lau:HU:Csanádpalota>RO', 'ITP-00032'],
  ['kiskundorozsma', 'Kiskundorozsma / Horgoš', B, 'HU RS', 46.175, 19.99, 'lau:HU:Röszke>RS', 'ITP-00055 ITP-10013', 'named for the Hungarian station near Szeged; drawn at the crossing by Röszke'],
  ['beregdaroc', 'Beregdaróc / Beregovo', B, 'HU UA', 48.20, 22.54, 'lau:HU:Beregdaróc>UA', 'ITP-00095 ITP-00307 ITP-10006'],
  ['velke-kapusany', 'Veľké Kapušany / Uzhhorod', B, 'SK UA', 48.55, 22.08, 'lau:SK:Veľké Kapušany', 'ITP-00117', 'named for the Slovak compressor station, 8 km inside the border'],
  ['budince', 'Budince', B, 'SK UA', 48.545, 22.12, 'lau:SK:Budince', 'ITP-00421'],
  ['lanzhot', 'Lanžhot', B, 'CZ SK', 48.71, 16.985, 'lau:CZ:Lanžhot>SK', 'ITP-00051'],
  ['vyrava', 'Výrava', B, 'PL SK', 49.25, 22.02, 'lau:SK:Výrava>PL', 'ITP-00177'],
  ['cieszyn', 'Cieszyn / Český Těšín', B, 'CZ PL', 49.75, 18.63, 'lau:PL:Cieszyn>CZ', 'ITP-00158'],
  ['brandov', 'Brandov / Olbernhau / Deutschneudorf', B, 'CZ DE', 50.635, 13.39, 'lau:CZ:Brandov>DE', 'ITP-00010 ITP-00123 ITP-00150 ITP-00535 ITP-00537 ITP-00015', 'three crossings within 4 km (OPAL, STEGAL, EUGAL, Hora Svaté Kateřiny), one node'],
  ['waidhaus', 'Waidhaus', B, 'CZ DE', 49.65, 12.52, 'lau:DE:Waidhaus>CZ', 'ITP-00139 ITP-00538'],
  ['mallnow', 'Mallnow', B, 'DE PL', 52.45, 14.50, 'lau:DE:Lebus', 'ITP-00096', 'the Mallnow station is in the town of Lebus, on the Oder'],
  ['lasow', 'GCP GAZ-SYSTEM / ONTRAS (Lasów)', B, 'DE PL', 51.23, 15.03, 'lau:PL:Pieńsk>DE', 'ITP-00497 ITP-00682', 'a grid connection point of three crossings (Lasów, Gubin, Kamminke); drawn at Lasów, the largest'],
  ['hermanowice', 'GCP GAZ-SYSTEM / UA TSO (Hermanowice)', B, 'PL UA', 49.72, 22.87, 'lau:PL:Przemyśl>UA', 'ITP-10008'],
  // ----- Germany's other borders
  ['ellund', 'Ellund', B, 'DE DK', 54.80, 9.31, 'lau:DE:Handewitt>DK', 'ITP-00135 ITP-10011'],
  ['wallbach', 'Wallbach', B, 'CH DE', 47.565, 7.90, 'lau:CH:Wallbach>DE', 'ITP-00294 ITP-00544'],
  ['basel', 'Basel', B, 'CH DE', 47.59, 7.61, 'lau:DE:Weil am Rhein>CH', 'ITP-00228'],
  ['thayngen', 'Thayngen / Fallentor', B, 'CH DE', 47.75, 8.71, 'lau:CH:Thayngen>DE', 'ITP-00229'],
  // ----- Norway's export lines: the landfall is the end of Sodir's line
  ['dornum', 'Dornum (Europipe I and II)', B, 'DE NO', 53.68, 7.33, 'sodir:Europipe II', 'ITP-00208 ITP-00525'],
  ['emden', 'Emden (Norpipe)', B, 'DE NO', 53.35, 7.19, 'sodir:Norpipe Gassledning', 'ITP-00209 ITP-00210'],
  ['zeebrugge-zpt', 'Zeebrugge (Zeepipe)', B, 'BE NO', 51.35, 3.23, 'sodir:Zeepipe I', 'ITP-00106'],
  ['dunkerque', 'Dunkerque (Franpipe)', B, 'FR NO', 51.05, 2.25, 'sodir:Franpipe', 'ITP-00045'],
  ['easington', 'Easington (Langeled)', B, 'NO UK', 53.66, 0.11, 'sodir:Langeled', 'ITP-00091'],
  ['st-fergus', 'St Fergus (Vesterled)', B, 'NO UK', 57.58, -1.83, 'sodir:Vesterled', 'ITP-00022'],
  ['north-sea-entry', 'North Sea Entry (Europipe II branch)', B, 'DK NO', 55.76, 8.17, 'sodir~:Baltic Pipe', 'ITP-00630', 'where the Baltic Pipe from the Europipe II tee comes ashore on Jutland'],
  ['baltic-pipe', 'Baltic Pipe (Faxe – Niechorze)', B, 'DK PL', 54.10, 15.08, 'sodir:Baltic Pipe', 'ITP-10009', 'ENTSOG names the Danish end (Faxe); drawn at the Polish landfall, the end of the line'],
  // ----- Russia: nothing flows; kept for their place on the map
  ['greifswald', 'Greifswald / Lubmin (Nord Stream)', B, 'DE RU', 54.15, 13.65, 'emodnet:NORD STREAM 1', 'ITP-00120 ITP-00501', '*no flow since September 2022'],
  ['imatra', 'Imatra', B, 'FI RU', 61.21, 28.84, 'lau:FI:Imatra>RU', 'ITP-00024', '*no flow since May 2022'],
  // ----- Britain and Ireland. Bacton AGG and Bacton IPs are National Gas's totals over both interconnectors.
  ['bacton-iuk', 'Bacton (Interconnector)', B, 'BE UK', 52.86, 1.47, 'emodnet:BACTON TO ZEEBRUGE', 'ITP-00005 ITP-00436 ITP-00492'],
  ['zeebrugge-izt', 'Zeebrugge (Interconnector)', B, 'BE UK', 51.33, 3.18, 'emodnet:BACTON TO ZEEBRUGE', 'ITP-00061'],
  ['bacton-bbl', 'Bacton (BBL)', B, 'NL UK', 52.86, 1.47, 'emodnet:BBL BALGZAND TO BACTON', 'ITP-00207'],
  ['julianadorp', 'Julianadorp / Balgzand (BBL)', B, 'NL UK', 52.88, 4.70, 'emodnet:BBL BALGZAND TO BACTON', 'ITP-00063'],
  ['moffat', 'Moffat', B, 'IE UK', 55.33, -3.44, 'ons:Moffat|LOC', 'ITP-00090', 'National Gas offtake at Moffat, where the line to the Irish interconnectors leaves the British network'],
  ['twynholm', 'Twynholm (SNIP)', B, 'NI UK', 54.86, -4.08, 'ons:Twynholm|LOC', 'ITP-00077', 'offtake at Twynholm for the Scotland – Northern Ireland pipeline'],
  ['south-north', 'South North CSEP', B, 'IE NI', 54.11, -6.36, '', 'ITP-00222', 'the South–North pipeline at the border north of Dundalk (to about 5 km)'],
  // ----- Baltic states and Finland
  ['balticconnector', 'Balticconnector (Inkoo)', B, 'EE FI', 60.01, 23.98, 'emodnet:Balticconnector', 'ITP-00550', 'one ENTSOG point for the whole line; drawn at the Finnish landfall'],
  ['kiemenai', 'Kiemėnai', B, 'LT LV', 56.385, 24.33, '', 'ITP-00054', 'Amber Grid metering station at Kiemėnai, on the Latvian border'],
  ['santaka', 'Santaka (GIPL)', B, 'LT PL', 54.22, 23.40, 'lau:#LT_59>PL', 'ITP-00556', 'GIPL crosses in Lazdijai district; the place along that border is known only to about 15 km'],
  ['kotlovka', 'Kotlovka', B, 'BY LT', 54.72, 25.75, 'lau:#LT_41>BY', 'ITP-00085'],
  ['sakiai', 'Šakiai', B, 'LT RU', 54.92, 22.88, 'lau:#LT_84>RU', 'ITP-00050', 'the crossing to Kaliningrad in Šakiai district (to about 10 km)'],
  ['luhamaa', 'Luhamaa', B, 'EE RU', 57.63, 27.37, '', 'ITP-00493', 'Elering metering point at the Luhamaa border crossing'],
  // ----- Romania, Bulgaria, Greece
  ['isaccea', 'Isaccea / Orlovka', B, 'RO UA', 45.275, 28.46, 'lau:RO:Isaccea>UA', 'ITP-00087 ITP-00299 ITP-00300 ITP-00167 ITP-00438'],
  ['mediesu-aurit', 'Medieșu Aurit / Tekovo', B, 'RO UA', 47.79, 23.14, 'lau:RO:Medieşu Aurit', 'ITP-00084', 'named for the Romanian station, 25 km inside the border'],
  ['ungheni', 'Ungheni', B, 'MD RO', 47.21, 27.79, 'lau:RO:Ungheni>MD', 'ITP-00154'],
  ['negru-voda', 'Negru Vodă / Kardam', B, 'BG RO', 43.80, 28.21, 'lau:RO:Negru Vodă>BG', 'ITP-00058 ITP-00059'],
  ['giurgiu', 'Ruse / Giurgiu', B, 'BG RO', 43.87, 25.96, 'lau:RO:Giurgiu>BG', 'ITP-00153'],
  ['strandzha', 'Strandzha / Malkoçlar (TurkStream)', B, 'BG TR', 42.00, 27.05, 'lau:#BG_JAM03>TR', 'ITP-00041 ITP-00549'],
  ['kulata', 'Kulata / Sidirokastro', B, 'BG GR', 41.385, 23.365, '', 'ITP-00128', 'the Kulata – Promachonas border crossing'],
  ['kyustendil', 'Kyustendil / Zidilovo', B, 'BG MK', 42.24, 22.47, '', 'ITP-00036', 'the Gyueshevo – Deve Bair border crossing'],
  ['kalotina', 'Kalotina / Dimitrovgrad', B, 'BG RS', 42.995, 22.86, '', 'ITP-00134', 'the Kalotina border crossing'],
  ['kireevo', 'Kireevo / Zaječar (Balkan Stream)', B, 'BG RS', 43.80, 22.37, 'lau:#BG_VID25>RS', 'ITP-00529'],
  ['komotini', 'Komotini (IGB)', B, 'BG GR', 41.10, 25.47, '', 'ITP-00275 ITP-00450', 'where the Greece–Bulgaria interconnector (IGB) starts, east of Komotini; TAP and DESFA both feed it'],
  ['kipoi', 'Kipoi', B, 'GR TR', 40.955, 26.33, '', 'ITP-00046 ITP-00274', 'the Kipoi border crossing on the Evros: DESFA from Botaş, and TAP from TANAP'],
  ['nea-mesimvria', 'Nea Mesimvria (TAP to DESFA)', T, 'GR', 40.75, 22.78, '', 'ITP-00427', 'TAP offtake at Nea Mesimvria, west of Thessaloniki'],
  ['stara-zagora', 'Stara Zagora (IGB to Bulgartransgaz)', T, 'BG', 42.42, 25.63, 'lau:#BG_SZR31', 'ITP-00276', 'the end of IGB at Stara Zagora'],
  ['carrickfergus', 'Carrickfergus', T, 'UK', 54.72, -5.81, '', 'ITP-00298', 'hand-over from Premier Transmission to GNI (UK) at Carrickfergus'],

  // ----- LNG terminals: the terminal or the FSRU berth
  ['lng-zeebrugge', 'Zeebrugge LNG', L, 'BE', 51.355, 3.215, 'port:Zeebrugge', 'LNG-00017', 'Fluxys LNG terminal in the outer port of Zeebrugge'],
  ['lng-dunkerque', 'Dunkerque LNG', L, 'FR', 51.035, 2.195, '+odre', 'LNG-00047', 'terminal at Loon-Plage, west harbour of Dunkerque'],
  ['lng-montoir', 'Montoir-de-Bretagne', L, 'FR', 47.305, -2.135, '+odre', 'LNG-00024', 'Elengy terminal on the Loire'],
  ['lng-fos', 'Fos (Tonkin and Cavaou)', L, 'FR', 43.41, 4.875, '+odre', 'LNG-00029', 'the two Elengy terminals at Fos-sur-Mer, 4 km apart'],
  ['lng-le-havre', 'Le Havre (FSRU)', L, 'FR', 49.475, 0.15, 'port:Le Havre', 'LNG-00071', 'FSRU berth in the port of Le Havre'],
  ['lng-gate', 'Gate terminal', L, 'NL', 51.975, 4.075, 'pdok:woonplaats:Maasvlakte', 'LNG-00027', 'Gate terminal on the Maasvlakte, Rotterdam'],
  ['lng-eemshaven', 'Eems Energy Terminal', L, 'NL', 53.455, 6.835, 'pdok:woonplaats:Eemshaven', 'LNG-00068', 'the FSRUs at Eemshaven'],
  ['lng-wilhelmshaven', 'Wilhelmshaven (LNG 1 and 2)', L, 'DE', 53.64, 8.11, 'mastr:^LNG-Terminal Wilhelmshaven', 'LNG-00083 LNG-00066 LNG-00080'],
  ['lng-brunsbuttel', 'Brunsbüttel (FSRU)', L, 'DE', 53.89, 9.17, 'mastr:^LNG-Terminal Brunsbüttel', 'LNG-00060'],
  ['lng-stade', 'Stade (FSRU)', L, 'DE', 53.65, 9.51, 'mastr:^LNG-Terminal Stade', 'LNG-00078'],
  ['lng-mukran', 'Mukran (Deutsche Ostsee)', L, 'DE', 54.485, 13.585, 'port:Sassnitz', 'LNG-00079 LNG-00075', 'Deutsche ReGas terminal in the port of Mukran on Rügen; ENTSOG still names both points Baltic Energy Gate'],
  ['lng-swinoujscie', 'Świnoujście', L, 'PL', 53.91, 14.295, 'port:Swinoujscie', 'LNG-00006', 'terminal east of the mouth of the Świna'],
  ['lng-klaipeda', 'Klaipėda (FSRU)', L, 'LT', 55.665, 21.14, 'port:Klaipeda', 'LNG-00030', 'FSRU Independence in the port of Klaipėda'],
  ['lng-inkoo', 'Inkoo (FSRU)', L, 'FI', 60.015, 23.95, 'port:Inkoo', 'LNG-00072', 'FSRU Exemplar at the deep-water port of Inkoo (to about 3 km)'],
  ['lng-hamina', 'Hamina', L, 'FI', 60.535, 27.17, 'port:Hamina', 'LNG-00011', 'Hamina LNG terminal in the port of Hamina'],
  ['lng-milford-haven', 'Milford Haven (South Hook and Dragon)', L, 'UK', 51.705, -5.05, 'port:Milford Haven', 'LNG-00049', 'two terminals 4 km apart on the Haven, one ENTSOG point'],
  ['lng-grain', 'Isle of Grain', L, 'UK', 51.445, 0.71, 'ons:Isle of Grain|PAR', 'LNG-00008', 'Grain LNG on the Medway'],
  ['lng-sines', 'Sines', L, 'PT', 37.935, -8.845, 'port:Sines', 'LNG-00026', 'REN Atlântico terminal in the port of Sines'],
  ['lng-mugardos', 'Mugardos', L, 'ES', 43.46, -8.24, 'lau:ES:Mugardos', 'LNG-00021', 'Reganosa terminal in the Ría de Ferrol'],
  ['lng-musel', 'El Musel (Gijón)', L, 'ES', 43.565, -5.70, 'port:Gijón', 'LNG-00016', 'terminal in the port of El Musel'],
  ['lng-bilbao', 'Bilbao', L, 'ES', 43.365, -3.09, 'lau:ES:Zierbena', 'LNG-00013', 'Bahía de Bizkaia Gas at Zierbena'],
  ['lng-barcelona', 'Barcelona', L, 'ES', 41.335, 2.155, 'port:Barcelona', 'LNG-00012', 'Enagás terminal in the port of Barcelona'],
  ['lng-sagunto', 'Sagunto', L, 'ES', 39.645, -0.215, '', 'LNG-00023', 'Saggas terminal in the port of Sagunto'],
  ['lng-cartagena', 'Cartagena', L, 'ES', 37.575, -0.955, 'port:Cartagena', 'LNG-00022', 'Enagás terminal at Escombreras'],
  ['lng-huelva', 'Huelva', L, 'ES', 37.18, -6.905, 'lau:ES:Palos de la Frontera', 'LNG-00018', 'Enagás terminal at Palos de la Frontera'],
  ['lng-panigaglia', 'Panigaglia', L, 'IT', 44.075, 9.83, 'port:La Spezia', 'LNG-00019', 'terminal in the Gulf of La Spezia'],
  ['lng-olt', 'OLT Offshore LNG Toscana', L, 'IT', 43.645, 9.99, '', 'LNG-00004', 'FSRU about 22 km off Livorno'],
  ['lng-piombino', 'Piombino (FSRU)', L, 'IT', 42.935, 10.545, 'port:Piombino', 'LNG-00069', 'FSRU in the port of Piombino'],
  ['lng-ravenna', 'Ravenna (FSRU)', L, 'IT', 44.50, 12.42, '', 'LNG-00082', 'FSRU about 8 km off Punta Marina'],
  ['lng-adriatic', 'Adriatic LNG (Porto Levante)', L, 'IT', 45.09, 12.585, '', 'LNG-00015', 'offshore terminal about 15 km off Porto Levante; ENTSOG names its onshore entry, Cavarzere'],
  ['lng-krk', 'Krk (FSRU)', L, 'HR', 45.205, 14.535, 'port:Omisalj', 'LNG-00032', 'FSRU at Omišalj on Krk'],
  ['lng-revithoussa', 'Revithoussa (Agia Triada)', L, 'GR', 37.96, 23.40, '', 'LNG-00014', 'terminal on Revithoussa island; ENTSOG names its onshore entry, Agia Triada'],
  ['lng-alexandroupolis', 'Alexandroupolis (FSRU)', L, 'GR', 40.745, 25.73, '', 'LNG-00042', 'FSRU about 17 km south-west of Alexandroupolis; ENTSOG names its onshore entry, Amfitriti'],

  // ----- production entries. Norway has no ENTSOG production point: its gas shows at the landfalls above.
  ['bacton-ukcs', 'Bacton (UK fields)', P, 'UK', 52.86, 1.46, 'emodnet:SHEARWATER TO BACTON', 'PRD-00156'],
  ['teesside', 'Teesside', P, 'UK', 54.62, -1.11, 'emodnet:CATS TRUNKLINE', 'LNG-00007', 'ENTSOG keys it LNG-, but its type is a production point: the CATS and Teesside gas plants'],
  ['barrow', 'Barrow', P, 'UK', 54.09, -3.18, 'emodnet:RIVERS ONSHORE TERMINAL', 'PRD-00151'],
  ['burton-point', 'Burton Point', P, 'UK', 53.26, -3.03, 'ons:Burton|LOC', 'PRD-00152', 'network entry for Liverpool Bay gas, on the Dee near Burton (to about 5 km)'],
  ['nybro', 'Nybro', P, 'DK', 55.68, 8.41, '', 'ITP-00097', 'Nybro gas treatment plant north-west of Varde, where Danish North Sea gas lands (to about 5 km)'],
  ['nl-production', 'Dutch production (national total)', P, 'NL', 52.95, 4.79, '', 'PRD-00196', 'one figure for every Dutch field; drawn at the Den Helder gas plant, where the offshore lines land'],

  // ----- storage: positions only. German sites come from the Marktstammdatenregister, which gives each unit's municipality.
  ['ugs-etzel', 'Etzel', S, 'DE', 53.46, 7.90, 'mastr:Etzel', 'UGS-00265 UGS-00266 UGS-00267 UGS-00339 UGS-00341 UGS-00345 UGS-00347 UGS-00349 UGS-00351 UGS-00353 UGS-00379 UGS-00447 UGS-00471 UGS-00472'],
  ['ugs-nuttermoor', 'Nüttermoor', S, 'DE', 53.26, 7.42, 'mastr:Nüttermoor', 'UGS-00001 UGS-00268 UGS-00297 UGS-00298 UGS-00389 UGS-00391 UGS-00398 UGS-00532 UGS-00534'],
  ['ugs-jemgum', 'Jemgum', S, 'DE', 53.27, 7.38, 'mastr:Jemgum', 'UGS-00299 UGS-00300 UGS-00385 UGS-00395 UGS-00396 UGS-00397 UGS-00399 UGS-00533'],
  ['ugs-huntorf', 'Huntorf (EWE zones)', S, 'DE', 53.19, 8.41, 'mastr:EWE H-Gas Zone', 'UGS-00257 UGS-00479', "EWE's H- and L-gas zones pool Huntorf, Nüttermoor and Jemgum; drawn at Huntorf, where the register puts the zone"],
  ['ugs-epe', 'Epe', S, 'DE', 52.18, 7.04, 'mastr:Epe', 'UGS-00269 UGS-00270 UGS-00271 UGS-00290 UGS-00291 UGS-00295 UGS-00296 UGS-00361 UGS-00367 UGS-00369 UGS-00449 UGS-00450 UGS-00458 UGS-00459 UGS-00499 UGS-00546'],
  ['ugs-xanten', 'Xanten', S, 'DE', 51.66, 6.45, 'mastr:^UGS Xanten', 'UGS-00302 UGS-00303'],
  ['ugs-uelsen', 'Uelsen', S, 'DE', 52.50, 6.85, 'mastr:Uelsen', 'UGS-00393'],
  ['ugs-rehden', 'Rehden', S, 'DE', 52.61, 8.48, 'mastr:^UGS Rehden', 'UGS-00087 UGS-00535'],
  ['ugs-peckensen', 'Peckensen', S, 'DE', 52.76, 11.05, 'mastr:Peckensen', 'UGS-00102'],
  ['ugs-krummhorn', 'Krummhörn', S, 'DE', 53.44, 7.10, 'mastr:Krummhörn', 'UGS-00161'],
  ['ugs-tep', 'TEP storage hub (Allmenhausen, Kirchheilingen)', S, 'DE', 51.21, 10.72, 'mastr:^TEP Storage Hub', 'UGS-00080 UGS-00498 UGS-00311'],
  ['ugs-bernburg', 'Bernburg', S, 'DE', 51.80, 11.74, 'mastr:^UGS Bernburg', 'UGS-00308'],
  ['ugs-bad-lauchstadt', 'Bad Lauchstädt (VNG storage hub)', S, 'DE', 51.42, 11.83, 'mastr:Bad Lauchstädt', 'UGS-00309 UGS-00441'],
  ['ugs-katharina', 'Katharina (Bernburg)', S, 'DE', 51.80, 11.74, 'mastr:Katharina', 'UGS-00320 UGS-00442'],
  ['ugs-kraak', 'Kraak', S, 'DE', 53.47, 11.42, 'mastr:Kraak', 'UGS-00312'],
  ['ugs-stassfurt', 'Staßfurt', S, 'DE', 51.86, 11.59, 'mastr:Staßfurt', 'UGS-00313'],
  ['ugs-empelde', 'Empelde', S, 'DE', 52.33, 9.66, 'mastr:Empelde', 'UGS-00314 UGS-00531'],
  ['ugs-fronhofen', 'Fronhofen', S, 'DE', 47.86, 9.43, 'mastr:Fronhofen', 'UGS-00316'],
  ['ugs-harsefeld', 'Harsefeld', S, 'DE', 53.45, 9.50, 'mastr:Harsefeld', 'UGS-00383'],
  ['ugs-lesum', 'Lesum', S, 'DE', 53.17, 8.70, '', 'UGS-00387 UGS-00480', 'Storengy caverns at Bremen-Lesum; the register gives only the city of Bremen, 9 km away at its centre'],
  ['ugs-bierwang', 'Bierwang', S, 'DE', 48.11, 12.33, 'mastr:Bierwang', 'UGS-00355'],
  ['ugs-breitbrunn', 'Breitbrunn', S, 'DE', 47.94, 12.44, 'mastr:Breitbrunn', 'UGS-00357'],
  ['ugs-eschenfelden', 'Eschenfelden', S, 'DE', 49.56, 11.59, 'mastr:^UST Eschenfelden', 'UGS-00363'],
  ['ugs-hahnlein', 'Hähnlein', S, 'DE', 49.76, 8.57, 'mastr:Hähnlein', 'UGS-00371'],
  ['ugs-stockstadt', 'Stockstadt', S, 'DE', 49.83, 8.47, 'mastr:Stockstadt', 'UGS-00375 UGS-00444'],
  ['ugs-inzenham', 'Inzenham', S, 'DE', 47.92, 12.13, 'mastr:Inzenham', 'UGS-00294'],
  ['ugs-wolfersberg', 'Wolfersberg', S, 'DE', 48.02, 11.82, 'mastr:Wolfersberg', 'UGS-00301'],
  ['ugs-reckrod', 'Reckrod', S, 'DE', 50.77, 9.80, 'mastr:Reckrod', 'UGS-00487'],
  ['ugs-frankenthal', 'Frankenthal', S, 'DE', 49.54, 8.35, 'mastr:Frankenthal', 'UGS-00497'],
  ['ugs-haiming', '7Fields at Haiming', S, 'DE', 48.21, 12.89, 'lau:DE:Haiming', 'ITP-00308 UGS-00416 UGS-00476', "Austrian storage (RAG) tied into bayernets' network at Haiming"],
  ['ugs-haidach', 'Haidach', S, 'AT', 47.98, 13.25, 'lau:AT:Straßwalchen', 'UGS-00274'],
  // Netherlands, Belgium, Denmark, Sweden
  ['ugs-norg', 'Norg', S, 'NL', 53.10, 6.45, 'lau:NL:Noordenveld', 'UGS-00146'],
  ['ugs-grijpskerk', 'Grijpskerk', S, 'NL', 53.26, 6.31, 'pdok:woonplaats:Grijpskerk', 'UGS-00145', 'NAM storage at Grijpskerk'],
  ['ugs-bergermeer', 'Bergermeer and Alkmaar', S, 'NL', 52.65, 4.72, '', 'UGS-00149 UGS-00160', 'TAQA storages at Bergermeer and Alkmaar, 3 km apart'],
  ['ugs-zuidwending', 'Zuidwending', S, 'NL', 53.08, 6.93, 'lau:NL:Veendam', 'UGS-00138'],
  ['ugs-loenhout', 'Loenhout', S, 'BE', 51.40, 4.64, 'lau:BE:Wuustwezel', 'UGS-00002'],
  ['ugs-lille-torup', 'Lille Torup', S, 'DK', 56.64, 9.37, '', 'UGS-00006', 'Gas Storage Denmark caverns at Lille Torup, north of Viborg'],
  ['ugs-stenlille', 'Stenlille', S, 'DK', 55.54, 11.60, '', 'UGS-00214', 'Gas Storage Denmark aquifer storage at Stenlille'],
  ['ugs-skallen', 'Skallen', S, 'SE', 56.66, 12.88, '', 'UGS-00014', 'Swedegas rock cavern at Skallen, near Halmstad (to about 5 km)'],
  // Britain
  ['rough', 'Rough', S, 'UK', 53.83, 0.44, 'emodnet:ROUGH 47/3B IMPORT/EXPORT', 'UGS-00235'],
  ['ugs-hornsea', 'Hornsea (Atwick)', S, 'UK', 53.94, -0.19, 'ons:Atwick|PAR', 'UGS-00282 UGS-00409 UGS-00423', 'SSE salt caverns at Atwick, north of Hornsea'],
  ['ugs-aldbrough', 'Aldbrough', S, 'UK', 53.83, -0.09, 'ons:Aldbrough|PAR', 'UGS-00279', 'SSE and Equinor salt caverns at Aldbrough'],
  ['ugs-hatfield-moor', 'Hatfield Moor', S, 'UK', 53.55, -0.94, '', 'UGS-00280 UGS-00408 UGS-00420 ITP-00279', 'depleted field under Hatfield Moors, east of Doncaster'],
  ['ugs-holford', 'Holford', S, 'UK', 53.22, -2.42, 'ons:Byley|PAR', 'UGS-00181', 'Uniper salt caverns at Byley, Cheshire'],
  ['ugs-stublach', 'Stublach', S, 'UK', 53.24, -2.41, 'ons:Stublach|LOC', 'UGS-00216', 'Storengy salt caverns at Stublach, Cheshire'],
  ['ugs-hill-top', 'Hill Top Farm and Hole House Farm', S, 'UK', 53.145, -2.435, 'ons:Warmingham|PAR', 'UGS-00182 UGS-00178', 'two salt cavern sites at Warmingham, Cheshire, 1 km apart'],
  ['ugs-humbly-grove', 'Humbly Grove', S, 'UK', 51.20, -1.02, 'ons:Herriard|PAR', 'UGS-00275', 'depleted oil field near Alton, Hampshire'],
  // France: Storengy sells its sites in groups, each one ENTSOG point. Each is drawn at its main site.
  ['ugs-lussagnet', 'Lussagnet', S, 'FR', 43.77, -0.23, 'lau:FR:Lussagnet+odre', 'UGS-00017'],
  ['ugs-atlantique', 'Storengy Atlantique (at Chémery)', S, 'FR', 47.35, 1.48, 'lau:FR:Chémery+odre', 'ITP-00541', 'a group of sites (Chémery, Céré-la-Ronde, Soings); drawn at Chémery'],
  ['ugs-nord-ouest', 'Storengy Nord-Ouest and Nord-B (at Gournay-sur-Aronde)', S, 'FR', 49.50, 2.70, 'lau:FR:Gournay-sur-Aronde+odre', 'UGS-00284 UGS-00285', 'two groups of sites north and west of Paris; drawn at Gournay-sur-Aronde'],
  ['ugs-nord-est', 'Storengy Nord-Est (at Cerville)', S, 'FR', 48.70, 6.32, 'lau:FR:Cerville+odre', 'UGS-00286', 'a group of sites in Lorraine; drawn at Cerville'],
  ['ugs-sud-est', 'Storengy Sud-Est (at Étrez)', S, 'FR', 46.33, 5.19, 'lau:FR:Bresse Vallons+odre', 'UGS-00288', 'a group of salt cavern sites (Étrez, Tersanne, Hauterives); drawn at Étrez, now in Bresse Vallons'],
  // the rest of Europe: single sites only
  ['ugs-szoreg', 'Szőreg-1', S, 'HU', 46.22, 20.20, '', 'UGS-00547', 'strategic storage in the Szőreg-1 field, by Szeged (to about 5 km)'],
  ['ugs-cornegliano', 'Cornegliano Laudense', S, 'IT', 45.28, 9.47, 'lau:IT:Cornegliano Laudense', 'UGS-00475'],
  ['ugs-carrico', 'Carriço', S, 'PT', 39.97, -8.80, 'lau:PT:Carriço', 'UGS-00010', 'REN salt caverns at Carriço, Pombal (to about 5 km)'],
  ['ugs-dolni-bojanovice', 'Dolní Bojanovice', S, 'CZ', 48.86, 17.03, 'lau:CZ:Dolní Bojanovice', 'UGS-00069 UGS-00537'],
  ['ugs-lab', 'Láb', S, 'SK', 48.37, 16.97, 'lau:SK:Láb', 'UGS-00538'],
  ['ugs-wierzchowice', 'Wierzchowice', S, 'PL', 51.46, 17.38, 'lau:PL:Krośnice', 'UGS-00426'],
  ['ugs-targu-mures', 'Târgu Mureș', S, 'RO', 46.55, 24.56, '', 'UGS-00332', 'Depomureș storage at Târgu Mureș (to about 5 km)'],
  ['ugs-chiren', 'Chiren', S, 'BG', 43.33, 23.57, '', 'UGS-00019', 'Bulgartransgaz storage at Chiren, north of Vratsa (to about 5 km)'],
  ['ugs-okoli', 'Okoli', S, 'HR', 45.61, 16.60, 'lau:HR:Velika Ludina', 'UGS-00028'],
  ['ugs-incukalns', 'Inčukalns', S, 'LV', 57.10, 24.69, '', 'UGS-00029', 'Conexus storage at Inčukalns (to about 5 km)'],
  ['ugs-banatski-dvor', 'Banatski Dvor', S, 'RS', 45.52, 20.51, '', 'UGS-00052', 'storage at Banatski Dvor (to about 5 km)'],
];

// Why a point with data is not on the map. Anything not matched here and not in SITES is printed as NOT PLACED.
const VIRTUAL = 'virtual or national total: no single site', INSIDE = 'hand-over between operators inside one country', GONE = 'closed, or never built';
const SKIP = [
  [/^(PRD-00153|PRD-00154|PRD-00155|PRD-00157|PRD-00162|PRD-00167|PRD-00168|PRD-00197|PRD-00198|PRD-00200|PRD-00202|PRD-00203|PRD-00209|PRD-00218|PRD-00219|PRD-00231|PRD-00234|PRD-00235|PRD-00236|PRD-00240|PRD-00242|PRD-00243|PRD-00268|PRD-00330|PRD-00331)$/, VIRTUAL],
  [/^PRD-(00021|0022\d)$/, 'single German production sites of Nowega, reported without values; the total is PRD-00234'],
  [/^(UGS-00008|UGS-00023|UGS-00024|UGS-00020|UGS-00013|UGS-00003|UGS-00004|UGS-00446|UGS-00427|UGS-00428|UGS-00443|UGS-00424|UGS-00425|UGS-00277|UGS-00322)$/, VIRTUAL],
  [/^(UGS-00272|UGS-00306|UGS-00307|UGS-00310|UGS-00318|UGS-00007|UGS-00217|UGS-00400|UGS-00401|UGS-00402|UGS-00404|UGS-00419|UGS-00421|UGS-00422|UGS-00276|UGS-00414|UGS-00278|UGS-00283|UGS-00287|ITP-00284)$/, GONE],
  [/^(UGS-0032[3578]|UGS-00330|UGS-00334|UGS-00289)$/, 'no values reported; its figures are in a national total'],
  [/^UGS-004(29|3\d|40)$/, 'Ukrainian storage, no data'],
  [/^(ITP-00293|ITP-00288|ITP-00289|ITP-00290|ITP-00543|ITP-00190|ITP-00191|ITP-00192|ITP-00193|ITP-00194|ITP-00195|ITP-00196|ITP-00200|ITP-00203|ITP-00256|ITP-00268|ITP-00306|ITP-00498|ITP-00499|ITP-00513|ITP-00517|ITP-00523|ITP-00536)$/, INSIDE],
  [/^(ITP-00428|ITP-00429|ITP-00440|ITP-00444|ITP-00557|ITP-00649)$/, 'Ukraine – Moldova points: position not established'],
  [/^(ITP-00053|ITP-00100|ITP-00187|ITP-00243|ITP-00494)$/, 'Estonian border points without data'],
  [/^(LNG-0005[345]|UGS-0040[567])$/, GONE],
  [/^(ITP-0017[89]|ITP-0018[0-5]|ITP-0044[1-36]|ITP-00445|ITP-00035|ITP-00531)$/, 'outside the EU and without data'],
];

// ---------- main
const landId = c => (c === 'GR' ? 'EL' : c === 'NI' ? 'UK' : c);

async function main() {
  await mkdir(cache, { recursive: true });
  const cp = (await input('connectionpoints.json', TP + 'connectionpoints?limit=-1')).connectionpoints;
  const opd = (await input('operatorpointdirections.json', TP + 'operatorpointdirections?limit=-1')).operatorPointDirections;
  const ic = (await input('interconnections.json', TP + 'interconnections?limit=-1')).interconnections;
  const flow = (await input(`flow_${FLOW_DAY}.json`, `${TP}operationalData?indicator=Physical%20Flow&periodType=day&from=${FLOW_DAY}&to=${FLOW_DAY}&timezone=CET&limit=-1`)).operationalData;
  const mastr = (await input('mastr_gaserzeugung.json', 'https://www.marktstammdatenregister.de/MaStR/Einheit/EinheitJson/GetErweiterteOeffentlicheEinheitGaserzeugung?page=1&pageSize=2000&sort=&group=&filter=')).Data;
  const geo = JSON.parse(await readFile(new URL('data/geo.json', root), 'utf8'));
  const land = new Map(geo.land.map(l => [l.id, parsePath(l.d).map(boxed)]));
  const { routes, ends, verts, whole, stats } = await buildRoutes();
  const lau = await loadLau();
  const ports = (await input('emodnet_portlocations.json', EMODNET_WFS + 'portlocations&outputFormat=application/json&srsName=EPSG:4326')).features.map(f => ({ n: f.properties.port, src: f.properties.source, p: ll(f.geometry.coordinates[1], f.geometry.coordinates[0]) }));

  // --- pass 1: which municipalities are needed
  const lauSpecs = how => (/^lau:/.test(how) ? how.slice(4).split('+')[0].split('>')[0].split('|') : []);
  const missing = [];
  for (const s of SITES) for (const spec of lauSpecs(s[6])) { try { for (const u of lau.find(spec)) lau.need(u); } catch (e) { missing.push(s[0] + ': ' + e.message); } }
  if (missing.length) throw new Error(missing.join('\n'));
  const units = mastr.filter(u => u.BetriebsStatusName === 'In Betrieb');
  for (const s of SITES) if (/^mastr:/.test(s[6])) for (const u of units) if (new RegExp(s[6].slice(6)).test(u.EinheitName) && !u.Breitengrad) lau.need(['DE_' + u.Gemeindeschluessel]);
  const ringsOf = await lau.load();
  const centre = rings => { const big = rings.reduce((a, r) => (r.length > a.length ? r : a)); let cx = 0, cy = 0, s = 0;
    for (let i = 0, j = big.length - 1; i < big.length; j = i++) { const w = big[j][0] * big[i][1] - big[i][0] * big[j][1]; cx += (big[j][0] + big[i][0]) * w; cy += (big[j][1] + big[i][1]) * w; s += w; }
    return [cx / (3 * s), cy / (3 * s)]; };

  // --- pass 2: place every site
  // Flow rows often carry an operator's own key for a point (ITP-00126 'Dornum / NETRA (OGE)') instead of the connection
  // point's (ITP-00208 'Dornum'). The interconnection table ties each to its connection point; a node carries both.
  const subs = new Map();
  for (const r of ic) for (const k of [r.fromPointKey, r.toPointKey]) if (k && k !== r.pointKey) (subs.get(r.pointKey) || subs.set(r.pointKey, new Set()).get(r.pointKey)).add(k);
  const known = new Map(cp.map(p => [p.pointKey, p])), usedKeys = new Map(), nodes = [], problems = [];
  for (const r of ic) for (const k of [r.pointKey, r.fromPointKey, r.toPointKey]) if (k && !known.has(k)) known.set(k, { pointKey: k, pointLabel: (k === r.fromPointKey ? r.fromPointLabel : k === r.toPointKey ? r.toPointLabel : r.pointLabel) || r.pointLabel, hasData: true });
  for (const [id, name, kind, where, lat, lon, how, keys, note = ''] of SITES) {
    const hint = ll(lat, lon), sys = where.split(' ');
    let p = hint, source = 'unverified: ' + note.replace(/^\*/, '');
    const [main, snap] = how.split('+');
    try {
      if (/^(sodir|emodnet)/.test(main)) {   // 1: the end (or with ~ a vertex) of an official line
        const [layer, pat] = main.split(/:(.*)/), src = layer.replace('~', ''), re = pat ? new RegExp(src === 'sodir' ? '^' + pat + '$' : pat) : /./;
        const pool = layer.endsWith('~')
          ? whole.filter(w => w.src === src && re.test(w.name)).flatMap(w => w.pts.slice(1).map((q, i) => { const a = w.pts[i], dx = q[0] - a[0], dy = q[1] - a[1], L = dx * dx + dy * dy,
            t = L ? Math.max(0, Math.min(1, ((hint[0] - a[0]) * dx + (hint[1] - a[1]) * dy) / L)) : 0; return { name: w.name, p: [a[0] + t * dx, a[1] + t * dy] }; }))   // Sodir's vertices can be 20 km apart
          : ends.filter(e => e.src === src && re.test(e.name));
        if (!pool.length) throw new Error('no line matches ' + main);
        const best = pool.reduce((a, e) => (dist(e.p, hint) < dist(a.p, hint) ? e : a));
        p = best.p; source = `${src}: ${layer.endsWith('~') ? 'on' : 'end of'} ${best.name}`;
      } else if (/^lau:/.test(main)) {   // 2: the municipality the point is named after
        const [a, toward] = main.slice(4).split('>'), [sa, sb] = a.split('|');
        // GISCO draws a straight stretch of boundary with two vertices, so each outline gets a point every 0.5 km
        const dense = r => r.flatMap((q, i) => { const a = r[(i + r.length - 1) % r.length], k = Math.ceil(dist(a, q) / 0.5) || 1; return Array.from({ length: k }, (_, j) => [a[0] + (q[0] - a[0]) * (j + 1) / k, a[1] + (q[1] - a[1]) * (j + 1) / k]); });
        const pick = (spec, score) => lau.find(spec).map(u => ({ u, rings: ringsOf(u[0]).map(dense) })).reduce((x, y) => (score(y) < score(x) ? y : x));
        const far = toward && land.get(landId(toward));
        if (toward && !far) throw new Error('no land outline for ' + toward);
        // of several municipalities of one name: the one on that border, else the one nearest the hand position
        const A = pick(sa, far ? c => Math.min(...c.rings.flat().map(v => ringsDist(v, far))) + dist([c.u[3], c.u[4]], hint) / 1000 : c => dist([c.u[3], c.u[4]], hint));
        let cand = null;
        if (sb) { const Bm = pick(sb, c => dist([c.u[3], c.u[4]], hint)), segs = Bm.rings;
          const d = A.rings.flat().map(v => [v, Math.min(...segs.map(r => { let m = Infinity; for (let i = 0, j = r.length - 1; i < r.length; j = i++) m = Math.min(m, segDist(v, r[j], r[i])); return m; }))]);
          const dmin = Math.min(...d.map(x => x[1])); cand = d.filter(x => x[1] <= dmin + 0.4).map(x => x[0]);
          source = `lau: where ${A.u[2]} (${A.u[1]}) meets ${Bm.u[2]} (${Bm.u[1]})`;
        } else if (far) { const d = A.rings.flat().map(v => [v, ringsDist(v, far)]), dmin = Math.min(...d.map(x => x[1]));
          cand = d.filter(x => x[1] <= dmin + 1.5).map(x => x[0]);
          source = `lau: where ${A.u[2]} (${A.u[1]}) meets ${toward}`;
        } else { p = centre(A.rings); source = `lau: centre of ${A.u[2]} (${A.u[1]})`; }
        if (cand) { const near = cand.reduce((x, y) => (dist(y, hint) < dist(x, hint) ? y : x)), grp = cand.filter(v => dist(v, near) <= 3);   // the stretch of that border nearest the hand position
          p = [grp.reduce((s, v) => s + v[0], 0) / grp.length, grp.reduce((s, v) => s + v[1], 0) / grp.length]; }
      } else if (/^port:/.test(main)) {   // 2: EMODnet port locations (European Commission)
        const hit = ports.filter(q => q.n === main.slice(5)).reduce((a, q) => (!a || dist(q.p, hint) < dist(a.p, hint) ? q : a), null);
        if (!hit) throw new Error('no EMODnet port ' + main.slice(5));
        p = hit.p; source = `emodnet: port location ${hit.n} (${hit.src})`;
      } else if (/^ons:/.test(main)) {   // 2: ONS Index of Place Names in Great Britain
        const [nm, ty] = main.slice(4).split('|'), hits = (await input('ons_' + slug(nm) + '.json', ONS + '/query?f=json&outFields=place15nm,descnm,lad15nm,lat,long&where=' + encodeURIComponent(`place15nm='${nm}'`))).features
          .map(f => f.attributes).filter(a => a.descnm === ty);
        if (!hits.length) throw new Error(`no ONS place ${nm} (${ty})`);
        const a = hits.map(h => ({ h, p: ll(h.lat, h.long) })).reduce((x, y) => (dist(y.p, hint) < dist(x.p, hint) ? y : x));
        p = a.p; source = `ons: ${nm} (${ty}, ${a.h.lad15nm}), Index of Place Names in Great Britain`;
      } else if (/^pdok:/.test(main)) {   // 2: Kadaster PDOK Locatieserver
        const [ty, nm] = main.slice(5).split(/:(.*)/), d = (await input('pdok_' + slug(nm) + '.json', PDOK + '?rows=10&fl=weergavenaam,centroide_ll,type&q=' + encodeURIComponent(nm))).response.docs.find(x => x.type === ty);
        if (!d) throw new Error(`no PDOK ${ty} ${nm}`);
        const [lo, la] = d.centroide_ll.match(/-?[\d.]+/g).map(Number); p = ll(la, lo); source = `pdok: ${ty} ${d.weergavenaam} (Kadaster BAG)`;
      } else if (/^mastr:/.test(main)) {   // 2: the German register
        const re = new RegExp(main.slice(6)), us = units.filter(u => re.test(u.EinheitName));
        if (!us.length) throw new Error('no MaStR unit matches ' + main);
        const pts = us.map(u => (u.Breitengrad ? ll(u.Breitengrad, u.Laengengrad) : centre(ringsOf('DE_' + u.Gemeindeschluessel))));
        p = [pts.reduce((s, v) => s + v[0], 0) / pts.length, pts.reduce((s, v) => s + v[1], 0) / pts.length];
        const towns = [...new Set(us.map(u => u.Gemeinde))];
        source = us[0].Breitengrad ? `mastr: ${us.map(u => u.EinheitName).join(', ')}` : `mastr: ${us.length} unit${us.length > 1 ? 's' : ''} in ${towns.join(', ')} (centre of the municipality)`;
      }
      if (main && dist(p, hint) > 12) throw new Error(`${source} is ${Math.round(dist(p, hint))} km from the hand position`);
      if (snap === 'odre') { const v = verts.odre.reduce((a, e) => (dist(e.p, p) < dist(a.p, p) ? e : a));
        if (dist(v.p, p) <= 4) { p = v.p; source = (main ? source + '; ' : '') + `odre: on the ${v.name.replace(/ \(France\)/, '')}` + (main ? '' : ' at the ' + note.replace(/^the /, '')); } }
    } catch (e) { problems.push(`${id}: ${e.message}`); continue; }
    const pointKeys = keys.split(' ').flatMap(k => [k, ...(subs.get(k) || [])]).filter((k, i, a) => a.indexOf(k) === i);
    for (const k of pointKeys) { if (!known.has(k)) problems.push(`${id}: ENTSOG has no ${k}`); if (usedKeys.has(k)) problems.push(`${k} is in ${usedKeys.get(k)} and ${id}`); usedKeys.set(k, id); }
    const layer = /^(sodir|emodnet|lau|mastr|port|ons|pdok)/.exec(main)?.[1] || (/odre:/.test(source) ? 'odre' : null);
    const n = { id, name, x: r1(p[0]), y: r1(p[1]), kind, cc: sys, pointKeys, source };
    if (layer) n.url = URLS[layer]; else n.unverified = 1;
    if (note && main && !note.startsWith('*')) n.note = note;
    if (note.startsWith('*')) { n.idle = 1; n.note = note.slice(1); }
    if (kind === B) {   // it stands in whichever of its two systems has land within 15 km (a landfall: one; a land border: both)
      n.cc = sys.filter(c => land.has(landId(c)) && ringsDist(p, land.get(landId(c))) <= 15).map(c => (c === 'NI' ? 'UK' : c)).filter((c, i, a) => a.indexOf(c) === i);
      if (!n.cc.length) problems.push(`${id}: more than 15 km from both ${where}`);
      n.ax = sys.slice().sort();
    }
    nodes.push(n);
  }
  if (problems.length) { console.error(problems.join('\n')); throw new Error(`${problems.length} rows of SITES need fixing`); }
  const byId = new Map(nodes.map(n => [n.id, n]));
  for (const r of routes) for (const id of r.nodes) if (!byId.has(id)) throw new Error(`route ${r.id} names an unknown node ${id}`);

  // --- corridors: the direction of flow from a to b at each border node
  for (const n of nodes) { if (n.kind !== B) continue;
    const [a, b] = n.ax, p = [n.x, n.y], mean = { [a]: [0, 0, 0], [b]: [0, 0, 0] };
    for (const rad of [12, 25]) for (let k = 0; k < 48; k++) { const v = [rad * Math.cos(k * Math.PI / 24), rad * Math.sin(k * Math.PI / 24)], q = [p[0] + v[0], p[1] + v[1]];
      for (const c of [a, b]) if (land.has(landId(c)) && inside(q, land.get(landId(c)))) { mean[c][0] += v[0]; mean[c][1] += v[1]; mean[c][2]++; break; } }
    const here = n.cc[0] === (b === 'NI' ? 'UK' : b) ? b : a;   // the system it stands in; the other is across the water
    let v;
    if (a !== 'NI' && b !== 'NI' && mean[a][2] >= 3 && mean[b][2] >= 3) v = [mean[b][0] / mean[b][2] - mean[a][0] / mean[a][2], mean[b][1] / mean[b][2] - mean[a][1] / mean[a][2]];   // a land border: across it
    else {   // a landfall or an inland offtake
      // At the end of its line: the way the line arrives, over its last 10 to 60 km. Far from its line (Moffat is 100 km
      // from the Irish interconnectors' landfall): from the line's end towards the node. Along a line (the Baltic Pipe
      // crossing Jutland), or with no line (Transmed): from the sea towards the land. Inland with no line (Komotini,
      // 25 km from Bulgaria): away from the nearest point of the other country.
      const pts = routes.filter(r => r.nodes.includes(n.id)).flatMap(r => parsePath(r.d)), tips = pts.flatMap(l => [l[0], l.at(-1)]), all = pts.flat();
      let inward = mean[here][2] ? [mean[here][0], mean[here][1]] : [0, -1];
      if (tips.some(t => dist(t, p) <= 5)) { const back = all.filter(q => dist(q, p) >= 10 && dist(q, p) <= 60), use = back.length ? back : [all.filter(q => dist(q, p) > 1).reduce((x, y) => (dist(y, p) < dist(x, p) ? y : x))];
        inward = [p[0] - use.reduce((t, q) => t + q[0], 0) / use.length, p[1] - use.reduce((t, q) => t + q[1], 0) / use.length]; }
      else if (all.length && Math.min(...all.map(q => dist(q, p))) > 30) { const tip = tips.reduce((x, y) => (dist(y, p) < dist(x, p) ? y : x)); inward = [p[0] - tip[0], p[1] - tip[1]]; }
      else if (!all.length && mean[here][2] >= 80 && land.has(landId(here === a ? b : a))) { const q = nearestOn(p, land.get(landId(here === a ? b : a))); inward = [p[0] - q[0], p[1] - q[1]]; }
      v = here === b ? inward : [-inward[0], -inward[1]];
    }
    const len = Math.hypot(v[0], v[1]) || 1;
    n.ax = [a, b, Math.round(v[0] / len * 100) / 100, Math.round(v[1] / len * 100) / 100];
  }

  // --- what each virtual point covers (ENTSOG's own field, plus National Gas's Bacton totals)
  const vips = { 'ITP-00436': ['ITP-00005', 'ITP-00207'], 'ITP-00492': ['ITP-00005', 'ITP-00207'] };
  for (const p of cp) if (p.virtualPointKey && usedKeys.has(p.virtualPointKey) && usedKeys.has(p.pointKey)) (vips[p.virtualPointKey] || (vips[p.virtualPointKey] = [])).push(p.pointKey);

  // --- every other ENTSOG point of these four families, with the reason it is not drawn
  const ccOf = k => [...new Set(opd.filter(o => o.pointKey === k).map(o => o.operatorKey.slice(0, 2)))].sort();
  const flowing = new Set(flow.filter(f => f.value !== '' && f.value != null).map(f => f.pointKey));
  const unplaced = [], loud = [];
  for (const p of known.values()) { const k = p.pointKey; if (!/^(ITP|LNG|PRD|UGS)-/.test(k) || usedKeys.has(k)) continue;
    const why = p.isPlanned ? 'planned' : (SKIP.find(s => s[0].test(k)) || [])[1] || (!p.hasData ? 'no data' : null);
    if (!why) loud.push(`${k} ${p.pointLabel}${flowing.has(k) ? ' (carried flow)' : ''}`);
    if (p.hasData && !p.isPlanned) unplaced.push([k, p.pointLabel.trim(), ccOf(k).join(' '), why || 'not placed']); }
  if (loud.length) console.log(`NOT PLACED, no reason given (${loud.length}):\n  ` + loud.join('\n  '));

  // --- ENTSOG's interconnection table must agree on which systems each border node joins
  for (const n of nodes) { if (n.kind !== B) continue;
    const seen = new Set(ic.filter(r => n.pointKeys.includes(r.pointKey)).flatMap(r => [r.fromCountryKey, r.toCountryKey]).filter(Boolean));
    const odd = n.ax.slice(0, 2).filter(c => c !== 'NI' && !seen.has(c));
    if (odd.length && seen.size > 1) console.log(`check ${n.id}: ENTSOG lists ${[...seen].join('/')} at ${n.pointKeys.join(' ')}, the table says ${n.ax.slice(0, 2).join('/')}`); }

  // --- write
  const day = async f => { const d = (await stat(new URL(f, cache))).mtime; return d.toISOString().slice(0, 10); };
  const out = {
    crs: geo.crs,
    sources: [
      { id: 'entsog', name: 'ENTSOG Transparency Platform', url: 'https://transparency.entsog.eu/', licence: 'ENTSOG TP terms of use: re-use with credit', date: await day('connectionpoints.json') },
      { id: 'sodir', name: 'Norwegian Offshore Directorate (Sodir), FactMaps pipelines', url: 'https://factmaps.sodir.no/', licence: 'NLOD', date: await day('sodir_pipelines.geojson') },
      { id: 'emodnet', name: 'EMODnet Human Activities, pipelines', url: 'https://emodnet.ec.europa.eu/en/human-activities', licence: 'CC BY 4.0', date: await day('emodnet_pipelines.geojson') },
      { id: 'odre', name: 'ODRÉ: NaTran and Teréga transmission networks', url: 'https://odre.opendatasoft.com/', licence: 'Licence Ouverte 2.0', date: await day('odre_grtgaz.geojson') },
      { id: 'mastr', name: 'Marktstammdatenregister, Bundesnetzagentur', url: 'https://www.marktstammdatenregister.de/', licence: 'DL-DE BY 2.0', date: await day('mastr_gaserzeugung.json') },
      { id: 'lau', name: 'Eurostat GISCO, Local Administrative Units 2024', url: 'https://ec.europa.eu/eurostat/web/gisco/geodata/statistical-units/local-administrative-units', licence: '(c) EuroGeographics for the administrative boundaries', date: await day('lau_2024.geojson') },
      { id: 'port', name: 'EMODnet Human Activities, port locations (Eurostat GISCO ports; the terminal stands in that port)', url: 'https://emodnet.ec.europa.eu/en/human-activities', licence: 'CC BY 4.0', date: await day('emodnet_portlocations.json') },
      { id: 'ons', name: 'ONS Index of Place Names in Great Britain (July 2016)', url: 'https://geoportal.statistics.gov.uk/', licence: 'Open Government Licence v3.0', date: null },
      { id: 'pdok', name: 'Kadaster PDOK Locatieserver (BAG settlements)', url: 'https://api.pdok.nl/bzk/locatieserver/search/v3_1/', licence: 'CC0 1.0', date: null },
      { id: 'unverified', name: 'No published position found: placed where the operator describes the site', url: null, licence: null, date: null },
    ],
    nodes, routes, vips, unplaced,
  };
  const text = JSON.stringify(out).replace(/\},\{"id"/g, '},\n{"id"');   // one node or route per line, for readable diffs
  await writeFile(new URL('data/gas.json', root), text + '\n');

  // --- report
  const kinds = {}; for (const n of nodes) kinds[n.kind] = (kinds[n.kind] || 0) + 1;
  const bySrc = {}; for (const n of nodes) { const s = n.source.split(':')[0]; bySrc[s] = (bySrc[s] || 0) + 1; }
  console.log(`\nnodes ${nodes.length}: ${Object.entries(kinds).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  const unv = nodes.filter(n => n.unverified);   // owner rule: a position with no published source is shown, never hidden
  console.log(`UNVERIFIED positions, no published source found (${unv.length} of ${nodes.length}):`);
  for (const n of unv) console.log(`  ${n.id} (${n.kind}): ${n.note || n.source.replace(/^unverified: /, '')}`);
  console.log(`placed by: ${Object.entries(bySrc).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  console.log(`pointKeys on the map ${usedKeys.size}; with data but not drawn ${unplaced.length}`);
  const fam = k => k.slice(0, 3), want = [...flowing].filter(k => /^(ITP|LNG|PRD|UGS)-/.test(k));
  for (const f of ['ITP', 'LNG', 'PRD', 'UGS']) { const w = want.filter(k => fam(k) === f); console.log(`  ${f}: ${w.filter(k => usedKeys.has(k)).length} of ${w.length} points with a value on ${FLOW_DAY} are on the map`); }
  const gwh = new Map(); for (const f of flow) if (f.value) gwh.set(f.pointKey, Math.max(gwh.get(f.pointKey) || 0, Math.abs(+f.value) / 1e6));
  const why = {}; for (const k of want) if (!usedKeys.has(k)) { const w = unplaced.find(u => u[0] === k)?.[3] || (known.get(k)?.isPlanned ? 'planned' : '?'); (why[w] || (why[w] = [])).push(`${k} ${(known.get(k)?.pointLabel || flow.find(f => f.pointKey === k).pointLabel).trim()} ${Math.round(gwh.get(k) || 0)}`); }
  for (const [w, a] of Object.entries(why)) console.log(`  not drawn, ${w} (${a.length}): ${a.join('; ')}`);
  for (const [s, v] of Object.entries(stats)) console.log(`routes ${s}: ${v.routes}, ${Math.round(v.km)} km`);
  console.log(`data/gas.json ${Math.round(Buffer.byteLength(text) / 1024)} KB (routes ${Math.round(routes.reduce((s, r) => s + r.d.length, 0) / 1024)} KB of path)`);
}
main().catch(e => { console.error(e); process.exit(1); });
