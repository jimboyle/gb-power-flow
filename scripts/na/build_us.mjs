// Writes data/na/geo-us.json: the lower-48 balancing authorities (BAs) as zones, power stations, installed capacity and
// the border crossings with Canada and Mexico. Format: docs/COUNTRY.md's geo file; frame: scripts/na_proj.mjs.
//   node scripts/na/build_us.mjs         (downloads are cached in inputs/na/us/; delete a file there to fetch it again)
// Sources, all U.S. federal public-domain layers, read from public copies on ArcGIS Online with their attributes intact:
//   Outlines   HIFLD "Control Areas" (Homeland Infrastructure Foundation-Level Data, from FERC 714 and EIA-861; 2021
//              edition). HIFLD Open closed in 2025.
//   Stations   "Power Plants in the U.S." (U.S. Energy Information Administration: EIA-860, 860M and 923), the layer of
//              EIA's Energy Atlas as re-hosted by Esri's Federal User Community.
//   Crossings  "Border Crossings - Electricity" (EIA, from the U.S. Department of Energy, 2017).
//   BA of each plant (only when eia.key is present): EIA API, electricity/operating-generator-capacity (EIA-860M).
// Public domain; credit "U.S. Energy Information Administration" and "HIFLD". Details: docs/na/us.md.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, area, parsePath } from '../na_proj.mjs';
import { eiaRows, demo } from '../../server/na/eia.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const IN = path.join(ROOT, 'inputs/na/us');
const AGOL = 'https://services.arcgis.com/jDGuO8tYggdCCnUJ/arcgis/rest/services/HIFLD_control_areas_geojson/FeatureServer/0';
const PLANTS = 'https://services2.arcgis.com/FiaPA4ga0iQKduv3/arcgis/rest/services/Power_Plants_in_the_US/FeatureServer/0';
const CROSSINGS = 'https://services1.arcgis.com/ajkPMiuiqxF9xEgP/arcgis/rest/services/BorderCrossing_Electric_EIA/FeatureServer/0';

async function cached(name, make) {
  const f = path.join(IN, name);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const j = await make();
  fs.mkdirSync(IN, { recursive: true });
  fs.writeFileSync(f, JSON.stringify(j));
  return j;
}
// every feature of an ArcGIS layer as GeoJSON, page by page
async function features(layer, extra = {}) {
  const out = [];
  for (;;) {
    const q = new URLSearchParams({ where: '1=1', outFields: '*', f: 'geojson', outSR: '4326', resultOffset: String(out.length), ...extra });
    const r = await fetch(`${layer}/query?${q}`, { signal: AbortSignal.timeout(180000) });
    if (!r.ok) throw new Error(`${r.status} ${layer}`);
    const j = await r.json();
    if (!j.features) throw new Error(`${layer}: ${JSON.stringify(j).slice(0, 200)}`);
    out.push(...j.features);
    if (!j.features.length || !(j.exceededTransferLimit || j.properties?.exceededTransferLimit)) return { features: out };
  }
}

// ---------- HIFLD's ID -> [EIA balancing-authority code, name shown]
const BA = {
  189: ['AEC', 'PowerSouth'], 317: ['YAD', 'Alcoa Yadkin'], 803: ['AZPS', 'Arizona Public Service'], 924: ['AECI', 'Associated Electric'],
  1738: ['BPAT', 'Bonneville'], 2775: ['CISO', 'California ISO'], 3046: ['CPLE', 'Duke Progress East'], 3413: ['CHPD', 'Chelan PUD'],
  5326: ['DOPD', 'Douglas PUD'], 5416: ['DUK', 'Duke Carolinas'], 5701: ['EPE', 'El Paso Electric'], 5723: ['ERCO', 'ERCOT'],
  5748: ['EEI', 'Electric Energy Inc'], 6452: ['FPL', 'Florida Power & Light'], 6455: ['FPC', 'Duke Florida'], 6909: ['GVL', 'Gainesville'],
  8795: ['HST', 'Homestead'], 9191: ['IPCO', 'Idaho Power'], 9216: ['IID', 'Imperial Irrigation'], 9617: ['JEA', 'JEA Jacksonville'],
  11208: ['LDWP', 'Los Angeles DWP'], 11249: ['LGEE', 'LG&E and KU'], 12825: ['NWMT', 'NorthWestern Montana'], 13407: ['NEVP', 'Nevada Power'],
  13434: ['ISNE', 'ISO New England'], 13485: ['NSB', 'New Smyrna Beach'], 13501: ['NYIS', 'New York ISO'], 14015: ['OVEC', 'Ohio Valley Electric'],
  14378: ['PACW', 'PacifiCorp West'], 14379: ['PACE', 'PacifiCorp East'], 14412: ['GRMA', 'Gila River'], 14610: ['FMPP', 'Florida Municipal Pool'],
  14624: ['GCPD', 'Grant PUD'], 14725: ['PJM', 'PJM'], 15248: ['PGE', 'Portland General'], 15399: ['AVRN', 'Avangrid'],
  15466: ['PSCO', 'PS Colorado (Xcel)'], 15473: ['PNM', 'PS New Mexico'], 15500: ['PSEI', 'Puget Sound Energy'], 16534: ['BANC', 'BANC (Sacramento)'],
  16572: ['SRP', 'Salt River Project'], 16868: ['SCL', 'Seattle City Light'], 17539: ['SCEG', 'Dominion South Carolina'], 17543: ['SC', 'Santee Cooper'],
  17716: ['SPA', 'Southwestern Power Admin'], 18195: ['SOCO', 'Southern Company'], 18429: ['TPWR', 'Tacoma Power'], 18445: ['TAL', 'Tallahassee'],
  18454: ['TEC', 'Tampa Electric'], 18642: ['TVA', 'Tennessee Valley Authority'], 19281: ['TIDC', 'Turlock'], 19610: ['SWPW', 'SPP West and Black Hills (approx.)'],
  20169: ['AVA', 'Avista'], 21554: ['SEC', 'Seminole'], 24211: ['TEPC', 'Tucson Electric'], 25471: ['WALC', 'WAPA Desert Southwest'],
  28503: ['SWPW', 'SPP West and Black Hills (approx.)'], 29304: ['SEPA', 'Southeastern Power Admin'], 55372: ['HGMA', 'New Harquahala'], 56090: ['GRIF', 'Griffith'],
  56365: ['GWA', 'NaturEner Power Watch'], 56545: ['GRIS', 'Gridforce South'], 56669: ['MISO', 'MISO'], 56812: ['DEAA', 'Arlington Valley'],
  58786: ['CPLW', 'Duke Progress West'], 58790: ['GRID', 'Gridforce'], 58791: ['WWA', 'NaturEner Wind Watch'], 59504: ['SWPP', 'Southwest Power Pool'],
};
const OUTSIDE = new Set([1, 599, 3522, 19547]);   // New Brunswick, Anchorage, Chugach, Hawaii
// Generation-only BAs have no load of their own: each folds into the BA it sits in, which the server adds its output to.
// NSB and AEC are retired BAs still in the 2021 layer (to be confirmed against the API: docs/na/us.md).
const FOLD = new Set(['AVRN', 'DEAA', 'EEI', 'GRID', 'GRIS', 'GRIF', 'GRMA', 'GWA', 'HGMA', 'SEPA', 'WWA', 'YAD', 'NSB', 'AEC']);
// Where the outline's middle would pick the wrong host: these plants connect to the BA named here.
const HOST = { AVRN: 'BPAT', GRID: 'BPAT', GRIF: 'WALC', GWA: 'NWMT', WWA: 'NWMT' };

// HIFLD runs El Paso Electric's outline far down the Rio Grande and across West Texas's wind country. The company serves
// from Hatch, New Mexico to Van Horn, Texas, so everything east of Van Horn is moved to ERCOT.
const EPE_EAST = -104.8;

// Without EIA's BA code a plant is placed by location, which goes wrong where territories overlap. A utility's own plants
// go to its own BA (if that is near), and the federal dams of the Columbia system go to Bonneville.
const OWNER = [
  [/^Florida Power & Light/i, 'FPL'], [/^Duke Energy Florida/i, 'FPC'], [/Seattle City of|^City of Seattle/i, 'SCL'], [/Tacoma City of|^City of Tacoma/i, 'TPWR'],
  [/PUD No 1 of Chelan|Chelan County/i, 'CHPD'], [/PUD No 1 of Douglas|Douglas County/i, 'DOPD'], [/PUD No 2 of Grant|Grant County/i, 'GCPD'],
  [/^Portland General/i, 'PGE'], [/^Puget Sound Energy/i, 'PSEI'], [/^Avista/i, 'AVA'], [/^Idaho Power/i, 'IPCO'], [/Los Angeles Department|Los Angeles City/i, 'LDWP'],
  [/^Imperial Irrigation/i, 'IID'], [/^Turlock Irrigation/i, 'TIDC'], [/Sacramento Municipal/i, 'BANC'], [/^Arizona Public Service/i, 'AZPS'],
  [/^Salt River/i, 'SRP'], [/^Tucson Electric/i, 'TEPC'], [/^Tampa Electric/i, 'TEC'], [/^JEA$/i, 'JEA'], [/Gainesville Regional/i, 'GVL'],
  [/Tallahassee/i, 'TAL'], [/^NorthWestern (Energy|Corp)/i, 'NWMT'], [/^Nevada Power|^Sierra Pacific Power/i, 'NEVP'], [/Louisville Gas|^Kentucky Utilities/i, 'LGEE'],
  [/^Tennessee Valley Authority/i, 'TVA'], [/^Ohio Valley Electric|^Indiana-Kentucky Electric/i, 'OVEC'],
];
const COLUMBIA = /USACE Northwestern|Bureau of Reclamation/i;   // in WA, OR, ID and western MT
function ownerBa(p) {
  if (COLUMBIA.test(p.Utility_Na) && (['Washington', 'Oregon', 'Idaho'].includes(p.State) || (p.State === 'Montana' && p.Longitude < -113))) return 'BPAT';
  return OWNER.find(([re]) => re.test(p.Utility_Na))?.[1];
}

// Sutherland-Hodgman on one meridian: the part of a lon/lat polygon or multipolygon west (or east) of `lon`
function cut(geom, lon, west) {
  const keep = x => (west ? x <= lon : x > lon);
  const ring = r => r.reduce((out, b, i) => {
    const a = r.at(i - 1);
    if (keep(a[0]) !== keep(b[0])) out.push([lon, a[1] + (b[1] - a[1]) * (lon - a[0]) / (b[0] - a[0])]);
    if (keep(b[0])) out.push(b);
    return out;
  }, []);
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
  return { type: 'MultiPolygon', coordinates: polys.map(p => p.map(ring).filter(r => r.length > 3)).filter(p => p.length) };
}

// ---------- geometry
const inRings = (rings, x, y) => rings.reduce((v, r) => r.reduce((o, [ax, ay], i) => { const [bx, by] = r.at(i - 1); return (ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax ? !o : o; }, v), false);
const distance = (rings, x, y) => (inRings(rings, x, y) ? 0 : Math.min(...rings.flatMap(r => r.map(([a, b]) => Math.hypot(a - x, b - y)))));

// Many territories overlap (a small utility inside a large market). The smaller is drawn on top, so each zone's label
// goes at the deepest point of the part of it that stays visible: rasterise on a 6 km grid, top zone per cell, then
// distance from the edge of the visible patch.
function labels(order, rings, view) {
  const S = 6, [x0, y0, x1, y1] = view, W = Math.ceil((x1 - x0) / S) + 2, H = Math.ceil((y1 - y0) / S) + 2;
  const top = new Int16Array(W * H).fill(-1);
  order.forEach((z, k) => {
    for (let j = 0; j < H; j++) {
      const y = y0 + (j - 0.5) * S, xs = [];
      for (const r of rings[z]) for (let i = 0; i < r.length; i++) { const [ax, ay] = r[i], [bx, by] = r.at(i - 1); if ((ay > y) !== (by > y)) xs.push(ax + (bx - ax) * (y - ay) / (by - ay)); }
      xs.sort((a, b) => a - b);
      for (let i = 0; i + 1 < xs.length; i += 2) for (let c = Math.max(0, Math.ceil((xs[i] - x0) / S + 0.5)); c < W && x0 + (c - 0.5) * S <= xs[i + 1]; c++) top[j * W + c] = k;
    }
  });
  const depth = new Int32Array(W * H).fill(-1), queue = [];
  for (let j = 0; j < H; j++) for (let c = 0; c < W; c++) {
    const i = j * W + c, k = top[i];
    if (k >= 0 && (!c || !j || c === W - 1 || j === H - 1 || [i - 1, i + 1, i - W, i + W].some(n => top[n] !== k))) { depth[i] = 0; queue.push(i); }
  }
  for (let q = 0; q < queue.length; q++) for (const n of [queue[q] - 1, queue[q] + 1, queue[q] - W, queue[q] + W]) if (depth[n] < 0 && top[n] === top[queue[q]] && top[n] >= 0) { depth[n] = depth[queue[q]] + 1; queue.push(n); }
  const best = new Map();
  for (let i = 0; i < W * H; i++) if (top[i] >= 0 && (!best.has(top[i]) || depth[i] > depth[best.get(top[i])])) best.set(top[i], i);
  const out = {};
  order.forEach((z, k) => {
    const i = best.get(k);
    if (i !== undefined) out[z] = [Math.round(x0 + (i % W - 0.5) * S), Math.round(y0 + (Math.floor(i / W) - 0.5) * S)];
  });
  return out;
}

// ---------- plants -> the map's ten fuels (summer capacity columns of EIA's layer, MW)
const FUEL_COLS = { Wind: ['Wind_MW'], Hydro: ['Hydro_MW'], Gas: ['NG_MW'], Nuclear: ['Nuclear_MW'], Solar: ['Solar_MW'],
  Biomass: ['Bio_MW'], Oil: ['Crude_MW'], Coal: ['Coal_MW'], Storage: ['HydroPS_MW', 'Bat_MW'], Other: ['Geo_MW', 'Other_MW'] };
const MAX_STATIONS = 3000;

// plant code -> BA code, from EIA's latest monthly generator inventory (needs a real key; DEMO_KEY is far too small)
async function plantBas() {
  const f = path.join(IN, 'eia_plant_ba.json');
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  if (demo) return null;
  const route = 'electricity/operating-generator-capacity';
  const [newest] = await eiaRows(route, { frequency: 'monthly', data: ['nameplate-capacity-mw'], sort: [['period', 'desc']], length: 1 }, { maxRows: 1 });
  const rows = await eiaRows(route, { frequency: 'monthly', data: ['nameplate-capacity-mw'], start: newest.period, end: newest.period,
    sort: [['plantid', 'asc'], ['generatorid', 'asc']] }, { maxRows: 100000 });
  const map = {};
  for (const r of rows) if (r.balancing_authority_code) map[r.plantid] = r.balancing_authority_code;
  return cached('eia_plant_ba.json', async () => map);
}

async function main() {
  const areas = await cached('hifld_control_areas.geojson', () => features(AGOL, { outFields: 'ID,NAME,STATE,PEAK_LOAD,SOURCE,SOURCEDATE,VAL_DATE', maxAllowableOffset: '0.01', geometryPrecision: '4' }));
  const plants = await cached('eia_power_plants.geojson', () => features(PLANTS));
  const crossings = await cached('eia_border_crossings.geojson', () => features(CROSSINGS));

  // ---------- zones
  const rings = {}, names = {}, foldRings = {};
  const epe = areas.features.find(f => +f.properties.ID === 5701).geometry, extra = { ERCO: cut(epe, EPE_EAST, false) };
  for (const f of areas.features) {
    const id = +f.properties.ID;
    if (OUTSIDE.has(id)) continue;
    const row = BA[id];
    if (!row) throw new Error(`HIFLD area ${id} ${f.properties.NAME} has no EIA code`);
    const [code, name] = row, shape = code === 'EPE' ? cut(f.geometry, EPE_EAST, true) : f.geometry, opt = FOLD.has(code) ? { tol: 0.2, minArea: 0 } : { tol: 2, minArea: 15 };
    const r = [...geoRings(shape, opt), ...(extra[code] ? geoRings(extra[code], opt) : [])];
    if (!r.length) throw new Error(`${code} has no outline left`);
    if (FOLD.has(code)) foldRings[code] = r;
    else { (rings['_' + code] ||= []).push(...r); names['_' + code] = name; }
  }
  const size = Object.fromEntries(Object.entries(rings).map(([z, r]) => [z, r.reduce((s, x) => s + area(x), 0)]));
  const order = Object.keys(rings).sort((a, b) => size[b] - size[a]);   // largest first: later (smaller) zones draw on top
  // the zone a point belongs to: the smallest containing it, else the nearest
  const zoneAt = (x, y, among = order, limit = 150) => {
    for (let i = among.length - 1; i >= 0; i--) if (inRings(rings[among[i]], x, y)) return among[i];
    const [d, z] = among.map(z => [distance(rings[z], x, y), z]).sort((a, b) => a[0] - b[0])[0];
    return d <= limit ? z : null;
  };
  const fold = {};
  for (const [code, r] of Object.entries(foldRings)) {
    const big = r.slice().sort((a, b) => area(b) - area(a))[0];
    const x = big.reduce((s, p) => s + p[0], 0) / big.length, y = big.reduce((s, p) => s + p[1], 0) / big.length;
    fold[code] = HOST[code] ? '_' + HOST[code] : zoneAt(x, y);
  }

  const all = order.flatMap(z => rings[z].flat());
  const xs = all.map(p => p[0]), ys = all.map(p => p[1]);
  const view = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(v => Math.round(v));
  const at = labels(order, rings, view);
  // The legacy WAPA outlines are an approximation of the newer SPP West footprint.
  fold.BHBA = '_SWPW';
  fold.SIKE = '_MISO';
  const zones = {};
  for (const z of order) {
    const d = pathOf(rings[z]);
    let p = at[z];
    if (!p || !inRings(parsePath(d), p[0], p[1])) {   // wholly covered, or thinner than the grid: a point inside the largest ring
      const big = rings[z].slice().sort((a, b) => area(b) - area(a))[0];
      const bx = big.map(q => q[0]), by = big.map(q => q[1]), mx = (Math.min(...bx) + Math.max(...bx)) / 2, my = (Math.min(...by) + Math.max(...by)) / 2;
      let best = null;
      for (let i = 1; i < 24; i++) for (let j = 1; j < 24; j++) {
        const x = Math.min(...bx) + (Math.max(...bx) - Math.min(...bx)) * i / 24, y = Math.min(...by) + (Math.max(...by) - Math.min(...by)) * j / 24;
        if (inRings(parsePath(d), x, y) && (!best || Math.hypot(x - mx, y - my) < best[0])) best = [Math.hypot(x - mx, y - my), Math.round(x * 10) / 10, Math.round(y * 10) / 10];
      }
      p = best ? best.slice(1) : big[0];
    }
    zones[z] = { name: names[z], d, cx: p[0], cy: p[1], slug: names[z].toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') };
  }

  // ---------- stations and installed capacity
  const bas = await plantBas();
  const zoneOfBa = code => (rings['_' + code] ? '_' + code : fold[code] || null);
  const cap = {}, rows = [];
  let byCode = 0, byOwner = 0, byPoint = 0, dropped = 0;
  for (const f of plants.features) {
    const p = f.properties;
    if (['Alaska', 'Hawaii', 'Puerto Rico'].includes(p.State)) continue;
    const [x, y] = ll(p.Latitude, p.Longitude);
    let z = bas && zoneOfBa(bas[p.Plant_Code]);
    if (z) byCode++;
    else {
      const own = '_' + ownerBa(p);   // no distance limit for Seattle: its Boundary dam is far from the city
      if (rings[own] && (own === '_SCL' || distance(rings[own], x, y) < 150)) { z = own; byOwner++; }
      else { z = zoneAt(x, y); if (z) byPoint++; }
    }
    if (!z) { dropped++; continue; }
    for (const [fuel, cols] of Object.entries(FUEL_COLS)) {
      const mw = cols.reduce((s, c) => s + (+p[c] > 0 ? +p[c] : 0), 0);
      if (!mw) continue;
      (cap[z] ||= {})[fuel] = (cap[z][fuel] || 0) + mw;
      rows.push([`US-${p.Plant_Code}-${fuel}`, x, y, z, fuel, p.Plant_Name, Math.round(mw * 10) / 10]);
    }
  }
  const units = rows.sort((a, b) => b[6] - a[6] || a[0].localeCompare(b[0])).slice(0, MAX_STATIONS).filter(u => u[6] > 0);
  for (const z in cap) for (const f in cap[z]) cap[z][f] = Math.round(cap[z][f] * 10) / 10;

  // ---------- border lines. A crossing is drawn 40 km into each side, on the zone that EIA-930 reports the flow for.
  const PROVINCE = { 'British Columbia': ['_BC', ['BPAT']], Alberta: ['_AB', ['NWMT', 'SWPW']], Saskatchewan: ['_SK', ['SWPP']],
    Manitoba: ['_MB', ['MISO', 'SWPP']], Ontario: ['_ON', ['MISO', 'NYIS']], Quebec: ['_QC', ['NYIS', 'ISNE']], 'New Brunswick': ['_NB', ['ISNE']] };
  // HIFLD's outlines are too coarse at the Rio Grande to choose between ERCOT and El Paso: west of 104° W is El Paso
  const MEXICO = { California: () => ['CISO'], 'New Mexico': () => ['EPE'], Texas: lon => [lon < -104 ? 'EPE' : 'ERCO'] };
  const groups = [];
  for (const f of crossings.features) {
    const p = f.properties, mexico = p.ToCountry === 'Mexico';
    const [to, among] = mexico ? ['MX', MEXICO[p.StateProv]?.(p.Longitude)] : PROVINCE[p.ToState] || [];
    if (!among) throw new Error(`crossing to ${p.ToState} from ${p.StateProv}: no rule`);
    const [x, y] = ll(p.Latitude, p.Longitude);
    const z = zoneAt(x, y + (mexico ? -5 : 5), among.map(c => '_' + c).filter(c => rings[c]).sort((a, b) => size[b] - size[a]), Infinity);
    // weight: circuits x voltage, from EIA's text such as "345(2)/230(1)"
    const volts = String(p.Voltage_kV), n = +p.Num_Lines || 1;
    const each = [...volts.matchAll(/(\d+)(?:\((\d+)\))?/g)];
    const weight = each.reduce((s, m) => s + +m[1] * (+m[2] || (each.length === 1 ? n : 1)), 0) || 100;
    const kv = Math.max(...each.map(m => +m[1]), 0);
    const g = groups.find(g => g.zone === z && g.to === to && Math.hypot(g.x - x, g.y - y) < 25);
    if (g) { g.weight += weight; g.kv = Math.max(g.kv, kv); }
    else groups.push({ zone: z, to, x, y, mexico, weight, kv, place: String(p.City).split(',')[0].trim() });
  }
  const total = {};
  for (const g of groups) total[g.zone + g.to] = (total[g.zone + g.to] || 0) + g.weight;
  const r1 = v => Math.round(v * 10) / 10;
  const lines = groups.map(g => {
    const out = g.mexico ? 40 : -40;   // y grows southwards
    return { zone: g.zone, to: g.to, label: `${g.place}${g.kv ? `, ${g.kv} kV` : ''}`, share: Math.round(1000 * g.weight / total[g.zone + g.to]) / 1000,
      x1: g.x, y1: r1(g.y - out), x2: g.x, y2: r1(g.y + out) };
  });

  const geo = { cc: 'us', name: 'United States', view, zones, links: [], units, cap, lines, fold };
  fs.mkdirSync(path.join(ROOT, 'data/na'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data/na/geo-us.json'), JSON.stringify(geo));

  const sum = {};
  for (const z in cap) for (const f in cap[z]) sum[f] = (sum[f] || 0) + cap[z][f];
  console.log(`zones ${order.length}; folded ${Object.entries(fold).map(([c, z]) => c + '>' + z?.slice(1)).join(' ')}`);
  console.log(`plants: ${byCode} by EIA BA code, ${byOwner} by owner, ${byPoint} by location, ${dropped} unplaced; drawn ${units.length} rows, smallest ${units.at(-1)[6]} MW`);
  console.log('installed GW:', Object.entries(sum).map(([f, v]) => `${f} ${(v / 1000).toFixed(1)}`).join(', '));
  console.log(`border lines: ${lines.map(l => `${l.zone.slice(1)}-${l.to} ${l.label} ${l.share}`).join('; ')}`);
  console.log(`geo file ${(fs.statSync(path.join(ROOT, 'data/na/geo-us.json')).size / 1024).toFixed(0)} kB`);
}
main().catch(e => { console.error(e); process.exit(1); });
