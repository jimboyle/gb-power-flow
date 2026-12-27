// Writes data/na/geo-mx.json: Mexico's zones (CENACE's control regions), stations, installed capacity, border lines,
// indicative paths between regions, and what server/na/mx.mjs needs to ask for prices and to split generation by fuel.
//   node scripts/na/build_mx.mjs
// Sources (downloads are cached in inputs/na/mx; delete a file there to fetch it again):
//   Regions    CENACE, "Catálogo NodosP" (which control region each municipality's nodes belong to, and its load zones),
//              https://www.cenace.gob.mx/Paginas/SIM/NodosP.aspx. Public market information.
//   Outlines   INEGI, Marco Geoestadístico (municipalities, web service wscatgeo). Free use with credit:
//              https://www.inegi.org.mx/inegi/terminos.html
//   Stations   NACEI (Mexico, Canada and the U.S. governments' joint maps), "Power plants, 100 MW or more" and
//              "Renewable power plants, 1 MW or more", August 2017, from Natural Resources Canada's download server.
//              Open Government Licence - Canada.
//   Capacity   CENACE, "Reporte de Planeación Operativa de Mediano Plazo", August 2022 (figures 17 and tables 35-37)
//   Gen. mix   CENACE, "Energía generada por tipo de tecnología" (read by server/na/mx.mjs; a copy is kept in the geo file)
import fs from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, dissolve } from '../na_proj.mjs';
import { latestMix } from '../../server/na/mx.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const IN = path.join(ROOT, 'inputs/na/mx');
const UA = { 'User-Agent': 'power-flow map' };
const CENACE = 'https://www.cenace.gob.mx';

async function cached(file, url) {
  const f = path.join(IN, file);
  if (fs.existsSync(f)) return fs.readFileSync(f);
  const r = await fetch(encodeURI(url), { headers: UA, signal: AbortSignal.timeout(180000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const b = Buffer.from(await r.arrayBuffer());
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, b);
  return b;
}

// ---------- the little of zip, xlsx and dBase that these files need
function unzip(buf) {
  let e = buf.length - 22;
  while (buf.readUInt32LE(e) !== 0x06054b50) e--;
  const out = new Map();
  for (let i = 0, o = buf.readUInt32LE(e + 16); i < buf.readUInt16LE(e + 10); i++) {
    const method = buf.readUInt16LE(o + 10), size = buf.readUInt32LE(o + 20), nameLen = buf.readUInt16LE(o + 28), local = buf.readUInt32LE(o + 42);
    const name = buf.toString('utf8', o + 46, o + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28), data = buf.subarray(start, start + size);
    out.set(name, () => (method === 8 ? inflateRawSync(data) : data));
    o += 46 + nameLen + buf.readUInt16LE(o + 30) + buf.readUInt16LE(o + 32);
  }
  return out;
}
const xml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
function xlsxRows(buf) {   // first sheet, as arrays of strings
  const z = unzip(buf), text = n => z.get(n)().toString('utf8');
  const shared = [...text('xl/sharedStrings.xml').matchAll(/<si>(.*?)<\/si>/gs)].map(m => xml([...m[1].matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map(t => t[1]).join('')));
  return [...text('xl/worksheets/sheet1.xml').matchAll(/<row [^>]*>(.*?)<\/row>/gs)].map(row => {
    const r = [];
    for (const c of row[1].matchAll(/<c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>(.*?)<\/c>)/gs)) {
      const col = [...c[1]].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1, v = c[3]?.match(/<v>([^<]*)<\/v>/)?.[1];
      r[col] = v === undefined ? '' : /t="s"/.test(c[2]) ? shared[+v] : xml(v);
    }
    return Array.from(r, v => (v ?? '').trim());
  });
}
function dbfRows(b) {
  const n = b.readUInt32LE(4), head = b.readUInt16LE(8), len = b.readUInt16LE(10), F = [];
  for (let o = 32; b[o] !== 13; o += 32) F.push([b.toString('latin1', o, o + 11).replace(/\0.*/, ''), b[o + 16]]);
  return Array.from({ length: n }, (_, i) => { let o = head + i * len + 1; return Object.fromEntries(F.map(([k, l]) => { const v = b.toString('utf8', o, o + l).trim(); o += l; return [k, v]; })); });
}

// ---------- zones: CENACE's control regions. Mulegé (its own small system, no published figures) is drawn without data.
const ZONES = {
  _MXBCA: ['Baja California', 'BAJA CALIFORNIA', 'baja-california'],
  _MXBCS: ['Baja California Sur', 'BAJA CALIFORNIA SUR', 'baja-california-sur'],
  _MXNOR: ['Noroeste', 'NOROESTE', 'noroeste'],
  _MXNTE: ['Norte', 'NORTE', 'norte'],
  _MXNES: ['Noreste', 'NORESTE', 'noreste'],
  _MXOCC: ['Occidental', 'OCCIDENTAL', 'occidental'],
  _MXCEN: ['Central', 'CENTRAL', 'central'],
  _MXORI: ['Oriental', 'ORIENTAL', 'oriental'],
  _MXPEN: ['Peninsular', 'PENINSULAR', 'peninsular'],
  _MXMUL: ['Mulegé', null, 'mulege'],
};
const BY_REGION = Object.fromEntries(Object.entries(ZONES).filter(z => z[1][1]).map(([z, q]) => [q[1], z]));
const MULEGE = '03002';   // INEGI state 03, municipality 002

async function catalogue() {
  const page = (await cached('nodos/page.html', `${CENACE}/Paginas/SIM/NodosP.aspx`)).toString('utf8');
  const links = [...page.matchAll(/href="([^"]*NodosP[^"]*\(v(\d{4}-\d\d-\d\d)\)\.xlsx)"/g)].map(m => [m[2], xml(m[1])]).sort();
  if (!links.length) throw new Error('no NodosP catalogue linked on CENACE\'s page');
  const [date, href] = links.at(-1);
  const rows = xlsxRows(await cached(`nodos/nodos-${date}.xlsx`, CENACE + href));
  const head = rows.findIndex(r => r[0] === 'SISTEMA');
  const col = re => { const i = rows[head].findIndex(h => re.test(h)); if (i < 0) throw new Error('catalogue column ' + re); return i; };
  const region = col(/CONTROL REGIONAL/), zona = col(/^ZONA DE CARGA/), ent = col(/CLAVE DE ENTIDAD/), mun = col(/CLAVE DE MUNICIPIO/);
  const munis = new Map(), loads = {};
  for (const r of rows.slice(head + 1)) {
    const z = BY_REGION[r[region]];
    if (!z) continue;
    const key = r[ent].padStart(2, '0') + r[mun].padStart(3, '0');
    const n = munis.get(key) || munis.set(key, {}).get(key);
    n[z] = (n[z] || 0) + 1;
    if (r[zona] && r[zona] !== 'No Aplica') (loads[z] ||= new Set()).add(r[zona]);
  }
  return { date, munis, loads: Object.fromEntries(Object.entries(loads).map(([z, s]) => [z, [...s].sort()])) };
}

// ---------- outlines: every municipality goes to the region of its nodes; one without a node takes the region of the
// neighbours it shares most vertices with. So the outlines follow municipal borders and are approximate.
async function municipalities(cat) {
  const munis = [];
  for (let e = 1; e <= 32; e++) {
    const ee = String(e).padStart(2, '0');
    const j = JSON.parse(await cached(`inegi/mgem${ee}.json`, `https://gaia.inegi.org.mx/wscatgeo/v2/geo/mgem/${ee}`));
    for (const f of j.features) {
      const key = f.properties.cve_ent + f.properties.cve_mun, g = f.geometry;
      const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates, pts = polys.flat(2);
      const count = key === MULEGE ? { _MXMUL: 1 } : cat.munis.get(key);
      munis.push({ key, ent: ee, geom: g, polys, pts, zone: count ? Object.entries(count).sort((a, b) => b[1] - a[1])[0][0] : null });
    }
  }
  const at = new Map(), pk = p => p[0].toFixed(5) + ',' + p[1].toFixed(5);
  for (const m of munis) for (const p of m.pts) { const k = pk(p); (at.get(k) || at.set(k, []).get(k)).push(m); }
  const bare = munis.filter(m => !m.zone).length;
  for (let todo = munis.filter(m => !m.zone); todo.length;) {
    const got = [];
    for (const m of todo) {
      const n = {};
      for (const p of m.pts) for (const o of at.get(pk(p))) if (o !== m && o.zone && o.zone !== '_MXMUL') n[o.zone] = (n[o.zone] || 0) + 1;
      const best = Object.entries(n).sort((a, b) => b[1] - a[1])[0];
      if (best) got.push([m, best[0]]);
    }
    if (!got.length) {   // islands: the state's commonest region
      for (const m of todo) { const n = {}; for (const o of munis) if (o.ent === m.ent && o.zone) n[o.zone] = (n[o.zone] || 0) + 1; m.zone = Object.entries(n).sort((a, b) => b[1] - a[1])[0][0]; }
      break;
    }
    for (const [m, z] of got) m.zone = z;
    todo = todo.filter(m => !m.zone);
  }
  return { munis, bare };
}

const inRing = (x, y, r) => r.reduce((o, [ax, ay], i) => { const [bx, by] = r.at(i - 1); return (ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax ? !o : o; }, false);
function zoneAt(munis, lon, lat) {
  const hit = munis.find(m => m.polys.some(p => inRing(lon, lat, p[0])));
  if (hit) return hit.zone;
  let best = null, d = Infinity;   // just off the coast: the nearest municipality
  for (const m of munis) for (const [x, y] of m.pts) { const q = (x - lon) ** 2 + (y - lat) ** 2; if (q < d) { d = q; best = m; } }
  return best.zone;
}

// ---------- stations (NACEI). Plants of 100 MW or more that are renewable are in both layers: taken once.
const NACEI = 'https://ftp.maps.canada.ca/pub/nacei_cnaie/energy_infrastructure/';
const FUEL = { 'natural gas': 'Gas', petroleum: 'Oil', 'crude oil': 'Oil', coal: 'Coal', hydroelectric: 'Hydro', nuclear: 'Nuclear', wind: 'Wind', solar: 'Solar', geothermal: 'Other', biomass: 'Biomass', other: 'Other' };
async function plants() {
  const all = new Map();
  for (const name of ['PowerPlantsAllGE100MW_NorthAmerica_201708', 'PowerPlantsRenewGE1MW_NorthAmerica_201708']) {
    const z = unzip(await cached(`nacei/raw/${name}_SHP.zip`, `${NACEI}${name}_SHP.zip`));
    for (const r of dbfRows(z.get(`${name}.dbf`)())) if (r.Country === 'Mexico') all.set(`${r.Facility}|${(+r.Latitude).toFixed(3)}|${(+r.Longitude).toFixed(3)}`, r);
  }
  return [...all.values()];
}

// ---------- installed capacity, MW. Baja California and Baja California Sur: CENACE's tables 35 and 36 (2022), used as
// they are (plus Puerto Peñasco's 300 MW of solar, table 35's 2024 addition). The interconnected system: CENACE gives
// national totals by technology (figure 17, July 2022), shared here between its regions in proportion to the NACEI
// stations of 2017, plus for wind and solar the 2022-2025 additions per region in table 37.
const BCA_CAP = { Gas: 2474, Oil: 524, Other: 557, Wind: 40, Solar: 347 };
const BCS_CAP = { Gas: 503, Oil: 429, Other: 9, Wind: 50, Solar: 109 };
const SIN_CAP = { Gas: 36990, Oil: 11548, Coal: 5081, Hydro: 12559, Nuclear: 1552, Other: 353, Wind: 6937, Solar: 5880 };
const ADDED = { Solar: { _MXCEN: 2, _MXORI: 830, _MXOCC: 980, _MXNOR: 199, _MXNTE: 152, _MXNES: 150, _MXPEN: 100 }, Wind: { _MXOCC: 169, _MXNES: 934, _MXPEN: 292 } };

// ---------- border lines: [zone, to, label, share, own end lat/lon, far end lat/lon]. Positions are approximate (the
// substations' towns, from general knowledge); shares are indicative and follow the lines' voltages.
const LINES = [
  ['_MXBCA', '_CISO', 'Tijuana – Miguel, 230 kV', 0.167, 32.53, -116.95, 32.66, -116.95],
  ['_MXBCA', '_CISO', 'La Rosita – Imperial Valley, 230 kV', 0.833, 32.60, -115.66, 32.72, -115.72],
  ['_MXNTE', '_EPE', 'Juárez – El Paso, 115 kV', 1, 31.69, -106.43, 31.78, -106.40],
  ['_MXNES', '_ERCO', 'Piedras Negras – Eagle Pass, 138 kV', 0.087, 28.69, -100.53, 28.73, -100.47],
  ['_MXNES', '_ERCO', 'Nuevo Laredo – Laredo, 230 kV', 0.232, 27.45, -99.54, 27.56, -99.47],
  ['_MXNES', '_ERCO', 'Reynosa – Frontera (McAllen), 230 kV', 0.377, 26.05, -98.30, 26.21, -98.23],
  ['_MXNES', '_ERCO', 'Matamoros – Brownsville, 138 kV', 0.304, 25.87, -97.52, 25.93, -97.48],
  ['_MXORI', 'GT', 'Tapachula – Los Brillantes, 400 kV', 1, 14.92, -92.27, 14.62, -91.70],
  ['_MXPEN', 'BZ', 'Xul-Há – Belize, 115 kV', 1, 18.55, -88.47, 18.10, -88.55],
];
// Paths between regions, [a, b, rough transfer capability GW, label]: indicative values from general knowledge of the
// national grid, only to share each region's published net exchange between neighbours.
const LINKS = [
  ['_MXNOR', '_MXNTE', 0.6, 'Noroeste – Norte'], ['_MXNOR', '_MXOCC', 1.4, 'Mazatlán – Tepic'], ['_MXNTE', '_MXNES', 2.0, 'Laguna – Saltillo'],
  ['_MXNTE', '_MXOCC', 0.5, 'Durango – Zacatecas'], ['_MXNES', '_MXOCC', 2.5, 'Noreste – Bajío'], ['_MXNES', '_MXORI', 1.5, 'Huasteca – Oriental'],
  ['_MXOCC', '_MXCEN', 3.5, 'Occidental – Central'], ['_MXORI', '_MXCEN', 5.0, 'Oriental – Central'], ['_MXORI', '_MXPEN', 1.0, 'Tabasco – Campeche'],
];

async function main() {
  const cat = await catalogue();
  const { munis, bare } = await municipalities(cat);

  const zones = {}, pts = [];
  for (const [z, [name, , slug]] of Object.entries(ZONES)) {
    const rings = geoRings(dissolve(munis.filter(m => m.zone === z).map(m => m.geom)), { tol: 2.5, minArea: 40 });
    const [cx, cy] = labelPoint(rings);
    zones[z] = { name, d: pathOf(rings), cx, cy, slug, ...(z === '_MXMUL' ? { island: true, note: 'Mulegé is a small system of its own; CENACE publishes no live figures for it.' } : {}) };
    for (const p of rings.flat()) pts.push(p);
  }
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(Math.round);

  const units = [], nacei = {};
  for (const p of await plants()) {
    const fuel = FUEL[p.PrimSource.toLowerCase()], mw = Math.round(+p.Total_MW * 10) / 10;
    if (!fuel) console.warn('unknown fuel', p.PrimSource, p.Facility);
    const lat = +p.Latitude, lon = +p.Longitude, z = zoneAt(munis, lon, lat);
    if (z === '_MXMUL' || !fuel || !(mw > 0)) continue;
    units.push([`MX-${units.length + 1}`, ...ll(lat, lon), z, fuel, p.Facility, mw]);
    (nacei[z] ||= {})[fuel] = (nacei[z][fuel] || 0) + mw;
  }

  const sin = Object.keys(ZONES).filter(z => !['_MXBCA', '_MXBCS', '_MXMUL'].includes(z));
  const cap = { _MXBCA: { ...BCA_CAP }, _MXBCS: { ...BCS_CAP } };
  for (const [fuel, total] of Object.entries(SIN_CAP)) {
    const w = z => (nacei[z]?.[fuel] || 0) + (ADDED[fuel]?.[z] || 0), sum = sin.reduce((s, z) => s + w(z), 0);
    for (const z of sin) if (w(z) > 0) (cap[z] ||= {})[fuel] = total * w(z) / sum;
  }
  // stations drawn are never more than the capacity they are part of
  for (const z in nacei) for (const [fuel, mw] of Object.entries(nacei[z])) (cap[z] ||= {})[fuel] = Math.max(cap[z][fuel] || 0, mw);
  for (const z in cap) for (const f in cap[z]) cap[z][f] = Math.round(cap[z][f]);

  const lines = LINES.map(([zone, to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone, to, label, share, x1, y1, x2, y2 }; });
  const mix = await latestMix();
  const geo = { cc: 'mx', name: 'Mexico', view, zones, links: LINKS, units, cap, lines, loadZones: cat.loads, mix };
  fs.mkdirSync(path.join(ROOT, 'data/na'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data/na/geo-mx.json'), JSON.stringify(geo));

  console.log(`Catalogue ${cat.date}; ${munis.length} municipalities, ${bare} without a node`);
  console.log(`view ${view.join(' ')} km; ${units.length} stations; generation mix ${mix.month}`);
  for (const z in ZONES) console.log(z, (cat.loads[z] || []).length, 'load zones;', JSON.stringify(cap[z] || {}));
}
main().catch(e => { console.error(e); process.exit(1); });
