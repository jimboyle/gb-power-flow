// Region borders inside each country drawn as one zone: data/regions.json { cc: path }, thin lines on the flows map.
// They are only lines, never coloured: no publisher gives a live balance by region for these countries.
//   Source  Eurostat GISCO, NUTS 2024 level 2 (inputs/eu/nuts2_2024.geojson; (c) EuroGeographics). Spain's level 2
//           is its autonomous communities, Poland's its voivodeships (Mazowieckie in two).
// A border is an edge two regions of the same country share: GISCO's 1:1M file is topologically clean, so both
// regions carry the same points. Edges on the coast or a national border belong to one region and are dropped.
// Run: node scripts/build_regions.mjs, then python3 scripts/assemble.py
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, simplify } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NUTS_CC = { gr: 'EL' };   // GISCO's code where it is not the ISO one
// countries on the map as one mainland zone (island zones apart); those split into zones already show their own borders
const single = fs.readdirSync(path.join(ROOT, 'data')).filter(f => /^geo-[a-z]{2}\.json$/.test(f))
  .map(f => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', f), 'utf8')))
  .filter(g => Object.values(g.zones).filter(z => !z.island).length === 1).map(g => g.cc);
const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts2_2024.geojson'), 'utf8')).features;

const out = {};
for (const cc of single.sort()) {
  const code = NUTS_CC[cc] || cc.toUpperCase(), seen = new Map(), next = new Map();
  const key = p => p.join(',');
  for (const f of nuts.filter(f => f.properties.CNTR_CODE === code)) {
    const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
    for (const ring of polys.flat()) for (let i = 1; i < ring.length; i++) {
      const a = key(ring[i - 1]), b = key(ring[i]), e = a < b ? a + '|' + b : b + '|' + a;
      seen.set(e, (seen.get(e) || 0) + 1);
    }
  }
  // shared edges, chained into lines: start at each end (a point not on exactly two shared edges), then any loops left
  for (const [e, n] of seen) if (n > 1) { const [a, b] = e.split('|'); for (const [p, q] of [[a, b], [b, a]]) (next.get(p) || next.set(p, []).get(p)).push(q); }
  const used = new Set(), lines = [];
  const walk = s => { const pts = [s]; let p = s;
    for (;;) { const q = next.get(p).find(q => !used.has(p < q ? p + q : q + p)); if (!q) break; used.add(p < q ? p + q : q + p); pts.push(q); p = q; if (next.get(p).length !== 2) break; }
    if (pts.length > 1) lines.push(pts); };
  for (const [p, qs] of next) if (qs.length !== 2) for (let i = 0; i < qs.length; i++) walk(p);
  for (const p of next.keys()) walk(p);
  const d = lines.map(l => simplify(l.map(p => { const [lon, lat] = p.split(',').map(Number); return ll(lat, lon); }), 1))
    .filter(l => l.length > 1).map(l => 'M' + l.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L')).join('');
  if (d) out[cc] = d;
  console.log(cc, lines.length, 'lines', d.length, 'chars');
}
fs.writeFileSync(path.join(ROOT, 'data', 'regions.json'), JSON.stringify(out) + '\n');
console.log('wrote data/regions.json', Object.keys(out).join(' '));
