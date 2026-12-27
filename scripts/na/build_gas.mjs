// Builds data/na/gas.json: the fixed part of the North American gas map (shape: docs/na/gas.md).
//   node scripts/na/build_gas.mjs [--refetch]
// Downloads are kept in inputs/na/gas/ (git-ignored) and reused; --refetch gets them again.
//
// Sources (all government, credited in the output's `sources`):
//   NACEI, the joint energy maps, August 2017 workbooks from NRCan.
//   US pipeline lines: EIA "Natural Gas Interstate and Intrastate Pipelines" (public domain; the copy in Esri's Federal
//   User Community, attributes intact).
//   Canadian pipeline lines: Canada Energy Regulator's own "CER Pipeline Systems" layer (federally regulated lines).
//   EIA's weekly storage regions: EIA's own "Natural_Gas_Storage_Regions" layer.
//   Mexico has no pipeline lines here: CENAGAS publishes them, but its terms keep them out of the repository
//   (server/na/gas.mjs fetches them when CENAGAS=1).
import { xlsx } from './xlsx.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, geoRings, geoLines, linePath, pathOf, labelPoint } from '../na_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const IN = path.join(ROOT, 'inputs/na/gas'), REFETCH = process.argv.includes('--refetch');
const NACEI = 'https://ftp.maps.canada.ca/pub/nacei_cnaie/energy_infrastructure/';
async function facilities(name) {
  const file = path.join(IN, name + '.xlsx');
  if (REFETCH || !fs.existsSync(file)) {
    const r = await fetch(NACEI + name + '_NorthAmerica_201708.xlsx', { signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error(name + ' HTTP ' + r.status);
    fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  }
  return xlsx(fs.readFileSync(file)).filter(a => +a.Latitude > 0 && +a.Longitude < 0);
}
const EIA_PIPES = 'https://services2.arcgis.com/FiaPA4ga0iQKduv3/arcgis/rest/services/Natural_Gas_Interstate_and_Intrastate_Pipelines_1/FeatureServer/0';
const EIA_REGIONS = 'https://services7.arcgis.com/FGr1D95XCGALKXqM/arcgis/rest/services/Natural_Gas_Storage_Regions/FeatureServer/0';
const CER_PIPES = 'https://services5.arcgis.com/vNzamREXvX2WcX6d/arcgis/rest/services/CER_Pipeline_Systems_WGS84_WM_v/FeatureServer/0';

// Every feature of one ArcGIS layer, in lon/lat (esri JSON), paged, kept in inputs/na/gas/<name>.json
async function layer(name, url, where = '1=1', extra = {}) {
  const file = path.join(IN, name + '.json');
  if (!REFETCH && fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const out = [];
  for (;;) {
    const q = new URLSearchParams({ where, outFields: '*', outSR: '4326', geometryPrecision: '4', f: 'json', resultOffset: String(out.length), ...extra });
    let j;
    for (let i = 1; ; i++) {
      try {
        const r = await fetch(`${url}/query?${q}`, { headers: { 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(90000) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        j = await r.json();
        if (j.error) throw new Error(j.error.message);
        break;
      } catch (e) {
        if (i >= 3) throw new Error(`${name}: ${e.cause?.code || e.message} from ${url}`);
        await new Promise(r => setTimeout(r, 3000));
      }
    }
    out.push(...j.features);
    if (!j.exceededTransferLimit || !j.features.length) break;
  }
  fs.mkdirSync(IN, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(out));
  console.log(`${name}: ${out.length} features downloaded`);
  return out;
}

const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const slug = s => clean(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const CC = { canada: 'CA', 'united states': 'US', 'united states of america': 'US', usa: 'US', mexico: 'MX', méxico: 'MX' };
const cc = s => CC[clean(s).toLowerCase()] || clean(s);
const n = v => (v === '' || v == null || !Number.isFinite(+v) ? null : +v);
const pos = v => (n(v) > 0 ? +v : null);   // the layers write 0 for "not known"

// ---------- pipelines
// The layers cut each line into thousands of short pieces. Pieces of one operator and type are joined end to end first,
// so that simplifying works on long lines, then each group becomes one path.
function join(lines) {
  const key = p => p[0].toFixed(3) + ',' + p[1].toFixed(3);
  const ends = new Map(), used = new Uint8Array(lines.length);
  lines.forEach((l, i) => { for (const k of [key(l[0]), key(l.at(-1))]) (ends.get(k) || ends.set(k, []).get(k)).push(i); });
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    let chain = lines[i].slice();
    for (let side = 0; side < 2; side++) {
      for (;;) {
        const k = key(chain.at(-1)), j = (ends.get(k) || []).find(j => !used[j]);
        if (j === undefined) break;
        used[j] = 1;
        const next = key(lines[j][0]) === k ? lines[j] : lines[j].slice().reverse();
        chain = chain.concat(next.slice(1));
      }
      chain.reverse();
    }
    out.push(chain);
  }
  return out;
}
function pipes(features, about, tol) {
  const groups = new Map();
  for (const f of features) {
    const a = about(f.attributes), k = `${a.cc}|${a.operator}|${a.type}|${a.name || ''}`;
    const g = groups.get(k) || groups.set(k, { a, lines: [] }).get(k);
    for (const p of f.geometry?.paths || []) if (p.length > 1) g.lines.push(p);
  }
  return [...groups.values()].map(({ a, lines }) => {
    const xy = geoLines({ type: 'MultiLineString', coordinates: join(lines) }, { tol })
      .filter(l => l.length > 2 || Math.hypot(l[1][0] - l[0][0], l[1][1] - l[0][1]) >= tol);   // drop stubs shorter than the tolerance
    return { ...a, d: linePath(xy) };
  }).filter(p => p.d);
}

// ---------- regions
function regions(features) {
  return features.map(f => {
    const name = clean(f.attributes.Region);
    // esri rings -> one GeoJSON polygon with all rings: geoRings treats each ring alike
    const rings = geoRings({ type: 'Polygon', coordinates: f.geometry.rings }, { tol: 4, minArea: 500 });
    const [x, y] = labelPoint(rings);
    return { id: slug(name).replace(/-/g, '_'), name, d: pathOf(rings), x: +x.toFixed(1), y: +y.toFixed(1), rings };
  });
}
const inRings = (rings, x, y) => rings.reduce((v, r) => r.reduce((o, [ax, ay], i) => { const [bx, by] = r.at(i - 1); return (ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax ? !o : o; }, v), false);

// ---------- points
const at = a => ll(+a.Latitude, +a.Longitude);
const STATE = { AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', CA: 'California', ID: 'Idaho', ME: 'Maine', MI: 'Michigan', MN: 'Minnesota', MT: 'Montana', NH: 'New Hampshire', ND: 'North Dakota', NY: 'New York', OH: 'Ohio', TX: 'Texas', VT: 'Vermont', WA: 'Washington', NM: 'New Mexico' };
// EIA's points of entry and exit for pipeline gas (the places in its monthly import and export tables), with where each
// one is: [lat, lon] of the named place. Used to put a flow on the map; server/na/gas.mjs matches EIA's names to the keys.
const EIA_POINTS = [
  // Canada
  ['Eastport, ID', 49.00, -116.18], ['Sumas, WA', 49.00, -122.27], ['Port of Morgan, MT', 49.00, -107.83], ['Babb, MT', 49.00, -113.37],
  ['Sweetgrass, MT', 49.00, -111.96], ['Whitlash, MT', 49.00, -111.26], ['Del Bonita, MT', 49.00, -112.79], ['Havre, MT', 49.00, -109.68],
  ['Sherwood, ND', 49.00, -101.63], ['Portal, ND', 49.00, -102.55], ['Pembina, ND', 49.00, -97.24], ['Noyes, MN', 49.00, -97.21], ['Warroad, MN', 48.99, -95.32],
  ['International Falls, MN', 48.60, -93.41], ['Sault Ste. Marie, MI', 46.50, -84.36], ['Detroit, MI', 42.31, -83.07], ['Marysville, MI', 42.91, -82.47],
  ['St. Clair, MI', 42.82, -82.49], ['Port Huron, MI', 42.99, -82.42], ['Niagara Falls, NY', 43.09, -79.05], ['Grand Island, NY', 43.02, -78.96],
  ['Buffalo, NY', 42.90, -78.91], ['Waddington, NY', 44.86, -75.20], ['Massena, NY', 44.99, -74.74], ['Champlain, NY', 45.00, -73.45],
  ['Highgate Springs, VT', 45.01, -73.09], ['North Troy, VT', 45.00, -72.41], ['Pittsburg, NH', 45.01, -71.50], ['Calais, ME', 45.19, -67.28],
  // Mexico
  ['Ogilby, CA', 32.72, -114.75], ['Otay Mesa, CA', 32.55, -116.94], ['Calexico, CA', 32.66, -115.50], ['Nogales, AZ', 31.33, -110.94],
  ['Douglas, AZ', 31.33, -109.55], ['Sasabe, AZ', 31.48, -111.55], ['Naco, AZ', 31.33, -109.95], ['El Paso, TX', 31.76, -106.45],
  ['Clint, TX', 31.54, -106.17], ['San Elizario, TX', 31.57, -106.26], ['Presidio, TX', 29.56, -104.37], ['Del Rio, TX', 29.36, -100.90],
  ['Eagle Pass, TX', 28.71, -100.50], ['Laredo, TX', 27.50, -99.51], ['Roma, TX', 26.41, -99.02], ['Rio Grande City, TX', 26.38, -98.82],
  ['McAllen, TX', 26.10, -98.26], ['Hidalgo, TX', 26.10, -98.25], ['Alamo, TX', 26.10, -98.10], ['Penitas, TX', 26.23, -98.45], ['Brownsville, TX', 25.90, -97.50],
];

async function main() {
  const [eia, cer, reg, cross, plants, lng, store] = [
    await layer('eia-pipelines', EIA_PIPES, '1=1', { resultRecordCount: '2000', maxAllowableOffset: '0.005' }),
    await layer('cer-pipelines', CER_PIPES),
    await layer('eia-regions', EIA_REGIONS, '1=1', { maxAllowableOffset: '0.01' }),
    await facilities('BorderCrossingsNaturalGas'),
    await facilities('NaturalGasProcessingPlants'),
    await facilities('LNG_ImportExportTerminals'),
    await facilities('UndergroundNaturalGasStorages'),
  ];

  const usPipes = f => pipes(eia, a => ({ cc: 'US', operator: clean(a.Operator) || 'Unknown', type: ({ interstate: 'interstate', intrastate: 'intrastate', gathering: 'gathering' })[clean(a.TYPEPIPE).toLowerCase()] || 'other' }), f);
  const caPipes = f => pipes(cer.filter(x => /gas/i.test(x.attributes.Commodity) && !/liquid/i.test(x.attributes.Commodity)),
    a => ({ cc: 'CA', operator: clean(a.Company), type: 'federal', name: clean(a.Pipeline_Name) }), f);
  // about 2 km, coarser only if the text would pass 1.5 MB
  let tol = 2, lines;
  for (;; tol += 0.5) {
    lines = [...usPipes(tol), ...caPipes(tol)];
    if (lines.reduce((s, p) => s + p.d.length, 0) <= 1.5e6 || tol >= 6) break;
  }

  const areas = regions(reg);
  const storage = store.map(f => {
    const a = f, [x, y] = at(a), country = cc(a.Country);
    const t = clean(a['Field Type']).toLowerCase();
    const type = t.includes('salt') ? 'salt' : t.includes('aquifer') ? 'aquifer' : t.includes('deplet') ? 'depleted' : 'other';
    return { cc: country, name: clean(a['Field Name']), operator: clean(a['Owner Name (Company)']), type, x, y, workMMcf: pos(a['Working Gas Capacity (MMcf)']), deliverMMcfd: pos(a['Maximum Daily Delivery (MMcf/d)']),
      region: country === 'US' ? areas.find(r => inRings(r.rings, x, y))?.id ?? null : null };
  });

  const terminals = lng.map(f => {
    const a = f, [x, y] = at(a), k = clean(a['Import / Export']).toLowerCase();
    return { id: slug(a['Terminal Name'].replace(/^terminal\s+|\s+(lng|terminal)$/gi, '')), cc: cc(a.Country), name: clean(a['Terminal Name']), operator: clean(a['Operator Name']),
      kind: k.includes('imp') && k.includes('exp') ? 'both' : k.includes('exp') ? 'export' : 'import', x, y,
      liqBcfd: pos(a['Liquefaction Capacity (Bcf/d)']), regasBcfd: pos(a['Regasification Capacity (Bcf/d)']), storageMMcf: pos(a['Storage Capacity (MMcf)']), period: String(a['Reference Period']) };
  });

  const points = EIA_POINTS.map(([name, lat, lon]) => {
    const [x, y] = ll(lat, lon), mx = /, (CA|AZ|NM|TX)$/.test(name);
    return { key: slug(name), name, border: mx ? 'MX-US' : 'CA-US', x, y, crossings: [] };
  });
  // A crossing belongs to the nearest EIA point on the same border and in the same US state, within 60 km
  const crossings = cross.map((f, index) => {
    const a = f, [x, y] = at(a);
    const from = { cc: cc(a['Country From']), state: clean(a['State or Province From']) }, to = { cc: cc(a['Country To']), state: clean(a['State or Province To']) };
    const us = from.cc === 'US' ? from.state : to.state;
    const border = [from.cc, to.cc].includes('MX') ? 'MX-US' : 'CA-US';
    const near = points.filter(p => p.border === border && STATE[p.name.slice(-2)] === us)
      .map(p => [Math.hypot(p.x - x, p.y - y), p]).sort((a, b) => a[0] - b[0])[0];
    const c = { id: 'x' + (index + 1), operator: clean(a['Owner Name (Company)']), name: clean(a['Name of Pipeline']), x, y, border, from, to, capMMcfd: pos(a['Volume (MMcf/d)']), point: near && near[0] <= 60 ? near[1].key : null };
    if (c.point) near[1].crossings.push(c.id);
    return c;
  });

  const plantRows = plants.map(f => { const a = f, [x, y] = at(a); return [x, y, pos(a['Capacity (MMcf/d)']), clean(a['Facility Name']), cc(a.Country)]; });

  // box around everything drawn
  const xs = [], ys = [];
  for (const p of lines) for (const m of p.d.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)) { xs.push(+m[1]); ys.push(+m[2]); }
  for (const p of [...storage, ...terminals, ...crossings]) { xs.push(p.x); ys.push(p.y); }
  const min = a => a.reduce((m, v) => Math.min(m, v), Infinity), max = a => a.reduce((m, v) => Math.max(m, v), -Infinity);

  const out = {
    built: new Date().toISOString().slice(0, 10),
    view: [min(xs), min(ys), max(xs), max(ys)].map(Math.round),
    sources: [
      { id: 'nacei', text: 'North American Cooperation on Energy Information (NRCan, EIA, SENER): gas border crossings, LNG terminals, underground storage, processing plants (2017)', url: NACEI, licence: 'Open Government Licence - Canada; US data public domain' },
      { id: 'eia', text: 'U.S. Energy Information Administration: US interstate and intrastate gas pipelines, storage regions', url: 'https://atlas.eia.gov/', licence: 'Public domain (credit EIA)' },
      { id: 'cer', text: 'Canada Energy Regulator: CER-regulated pipeline systems', url: 'https://www.cer-rec.gc.ca/', licence: 'Open Government Licence - Canada' },
    ],
    pipes: lines,
    regions: areas.map(({ rings, ...r }) => r),
    storage, lng: terminals, crossings, points, plants: plantRows,
  };
  fs.mkdirSync(path.join(ROOT, 'data/na'), { recursive: true });
  const text = JSON.stringify(out);
  fs.writeFileSync(path.join(ROOT, 'data/na/gas.json'), text);
  const kb = v => Math.round(JSON.stringify(v).length / 1024) + ' kB';
  console.log(`data/na/gas.json ${Math.round(text.length / 1024)} kB, tolerance ${tol} km`);
  console.log(`pipes ${lines.length} (${kb(lines)}), regions ${areas.length} (${kb(out.regions)}), storage ${storage.length}, lng ${terminals.length}, crossings ${crossings.length} (${crossings.filter(c => c.point).length} matched to an EIA point), plants ${plantRows.length} (${kb(plantRows)})`);
}
main().catch(e => { console.error(e.message); process.exit(1); });
