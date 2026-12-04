// Moves data/geo.json and data/pop.json from British National Grid km into the European frame (scripts/eu_proj.mjs),
// and redraws the land underneath from Eurostat GISCO country boundaries, so the whole of Europe has a coastline.
//   node scripts/reproject_eu.mjs
// Run after build_geo.py and build_ie.py (which still build in British National Grid). Safe to re-run: geometry already
// in the European frame is left alone, and the land layer is rebuilt each time.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromBNG, parsePath, pathOf, geoRings, ll } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IN = path.join(ROOT, 'inputs', 'eu');
const GISCO = 'https://gisco-services.ec.europa.eu/distribution/v2';
export const CRS = 'laea-52n-2e-km';
// The area kept for the land layer: Iceland's edge to the Urals' foothills, North Cape to the Sahara's edge
export const CLIP = (() => { const pts = [[34, -25], [34, 45], [72, -25], [72, 45], [52, 45], [52, -25], [34, 10], [72, 10]].map(([a, b]) => ll(a, b));
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; })();

export async function input(name, url) {
  const f = path.join(IN, name);
  if (!fs.existsSync(f)) { fs.mkdirSync(IN, { recursive: true }); const r = await fetch(url); if (!r.ok) throw new Error(`${r.status} ${url}`); fs.writeFileSync(f, Buffer.from(await r.arrayBuffer())); }
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

async function main() {
  const gf = path.join(ROOT, 'data', 'geo.json'), pf = path.join(ROOT, 'data', 'pop.json');
  const geo = JSON.parse(fs.readFileSync(gf, 'utf8'));
  if (geo.crs !== CRS) {
    const P = (x, y) => fromBNG(x, y);
    const mapPath = d => pathOf(parsePath(d).map(r => r.map(([x, y]) => P(x, y))));
    for (const z of Object.values(geo.zones)) { z.d = mapPath(z.d); if (z.cx != null) [z.cx, z.cy] = P(z.cx, z.cy); }
    for (const p of geo.plants) { [p[1], p[2]] = P(p[1], p[2]); if (p[6] != null) [p[6], p[7]] = P(p[6], p[7]); }
    for (const u of geo.ieUnits) if (u[1] != null) [u[1], u[2]] = P(u[1], u[2]);
    for (const c of geo.ics) { [c.x1, c.y1] = P(c.x1, c.y1); [c.x2, c.y2] = P(c.x2, c.y2); }
    const pop = JSON.parse(fs.readFileSync(pf, 'utf8'));
    fs.writeFileSync(pf, JSON.stringify(pop.map(([x, y, n]) => [...P(x, y), n])));
    geo.crs = CRS;
    console.log('moved British and Irish geometry into the European frame');
  }
  // Land: every country that reaches into the clip box, clipped to it
  const cn = await input('countries.geojson', `${GISCO}/countries/geojson/CNTR_RG_10M_2020_4326.geojson`);
  geo.land = [];
  for (const f of cn.features) {
    const rings = geoRings(f.geometry, { tol: 1.2, minArea: 6, clip: CLIP });
    if (rings.length) geo.land.push({ name: f.properties.NAME_ENGL, id: f.properties.CNTR_ID, d: pathOf(rings) });
  }
  geo.extent = CLIP;
  delete geo.view; delete geo.ox;
  fs.writeFileSync(gf, JSON.stringify(geo));
  console.log(`land: ${geo.land.length} countries; extent ${CLIP.map(Math.round).join(' ')}`);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(e => { console.error(e); process.exit(1); });
