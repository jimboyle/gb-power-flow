// Builds data/pop.json: towns of every country on the map as [x, y, people], in the map's km frame (scripts/eu_proj.mjs).
// The Landscape view uses it to spread each zone's demand towards where people live. No packages.
//   node scripts/build_pop.mjs
// Source: GeoNames cities1000 (places of 1,000+ people), https://download.geonames.org/export/dump/, CC BY 4.0.
// To keep the file small, a town within MERGE km of a larger one in the same country is added to the larger one;
// that is well inside the view's 35 km smoothing. The download is kept in inputs/pop/.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { ll } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IN = path.join(ROOT, 'inputs', 'pop');
const URL_ = 'https://download.geonames.org/export/dump/cities1000.zip';
const MERGE = 5.5;

// one named file out of a zip archive
function unzip(buf, name) {
  let e = buf.length - 22; while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not a zip file');
  for (let i = 0, p = buf.readUInt32LE(e + 16); i < buf.readUInt16LE(e + 10); i++) {
    const n = buf.readUInt16LE(p + 28), method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), local = buf.readUInt32LE(p + 42);
    if (buf.toString('utf8', p + 46, p + 46 + n) === name) {
      const at = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28), data = buf.subarray(at, at + size);
      return method === 8 ? zlib.inflateRawSync(data) : data;
    }
    p += 46 + n + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  throw new Error(name + ' is not in the zip');
}

const zip = path.join(IN, 'cities1000.zip');
if (!fs.existsSync(zip)) {
  fs.mkdirSync(IN, { recursive: true });
  const r = await fetch(URL_); if (!r.ok) throw new Error(`${r.status} ${URL_}`);
  fs.writeFileSync(zip, Buffer.from(await r.arrayBuffer()));
}

const countries = new Set(['GB', 'IE', 'FR', ...fs.readdirSync(path.join(ROOT, 'data')).filter(f => /^geo-.*\.json$/.test(f))
  .map(f => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', f), 'utf8')).cc.toUpperCase())]);

// Columns: 4 latitude, 5 longitude, 7 feature code, 8 country, 14 population.
// PPLX is a section of a town (counted already in the town); PPLH, PPLQ and PPLW are places that no longer exist.
const towns = [];
for (const line of unzip(fs.readFileSync(zip), 'cities1000.txt').toString('utf8').split('\n')) {
  const c = line.split('\t'), n = +c[14];
  if (!countries.has(c[8]) || !(n > 0) || ['PPLX', 'PPLH', 'PPLQ', 'PPLW'].includes(c[7])) continue;
  const [x, y] = ll(+c[4], +c[5]);
  towns.push({ cc: c[8], x, y, n });
}

towns.sort((a, b) => b.n - a.n || a.x - b.x || a.y - b.y);
const bins = new Map(), out = [];
for (const t of towns) {
  const i = Math.floor(t.x / MERGE), j = Math.floor(t.y / MERGE);
  let into = null, best = MERGE;
  for (let a = i - 1; a <= i + 1; a++) for (let b = j - 1; b <= j + 1; b++)
    for (const o of bins.get(a + ',' + b) || []) { const d = Math.hypot(o.x - t.x, o.y - t.y); if (o.cc === t.cc && d < best) { best = d; into = o; } }
  if (into) { into.n += t.n; continue; }
  const o = { ...t }, k = i + ',' + j;
  (bins.get(k) || bins.set(k, []).get(k)).push(o); out.push(o);
}

const json = JSON.stringify(out.map(t => [t.x, t.y, t.n]));
fs.writeFileSync(path.join(ROOT, 'data', 'pop.json'), json);
const by = {}; for (const t of out) by[t.cc] = (by[t.cc] || 0) + t.n;
console.log(`${towns.length} towns, ${out.length} after merging, ${(json.length / 1024).toFixed(0)} KB`);
console.log(Object.entries(by).sort().map(([c, n]) => `${c} ${(n / 1e6).toFixed(1)}M`).join(', '));
const missing = [...countries].filter(c => !by[c]); if (missing.length) console.log('no towns for', missing.join(' '));
