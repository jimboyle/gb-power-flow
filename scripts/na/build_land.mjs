// Background for the North America page (/na): land, lakes, the borders between countries and the state and province
// lines, in scripts/na_proj.mjs's frame (km, LAEA centred 45°N 98°W). Writes data/na/land.json. No packages.
//   node scripts/na/build_land.mjs
//
// Source: Natural Earth 1:50m (public domain, https://www.naturalearthdata.com/about/terms-of-use/), as GeoJSON from
// Natural Earth's own repository (https://github.com/nvkelso/natural-earth-vector, geojson/):
//   ne_50m_admin_0_countries               land, one shape per country (US, Canada, Mexico drawn under the zones; the rest
//                                          grey, as land abroad; Alaska, Hawaii-less: Hawaii lies outside the frame)
//   ne_50m_lakes                           the Great Lakes and the other large lakes, drawn over the zones in sea colour
//   ne_50m_admin_0_boundary_lines_land     the land borders between countries (US–Canada, US–Mexico, Mexico–Guatemala ...)
//   ne_50m_admin_1_states_provinces_lines  US state and Canadian province lines, faint; Natural Earth's 50m file has no
//                                          Mexican states (they are only in 1:10m)
// The files are downloaded once into inputs/na/land/ne/ (git-ignored).
//
// Everything is clipped to a rectangle in the frame that holds the lower 48 states, southern Canada up to about 62°N,
// Mexico, Cuba and the Bahamas (roughly 15°N–62°N, 135°W–50°W at its corners). Land outside it is not drawn.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { geoRings, pathOf, area, simplify, clipRing, ll } from '../na_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NE = path.join(ROOT, 'inputs/na/land/ne'), OUT = path.join(ROOT, 'data/na/land.json');
const BASE = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/';
const FILES = ['ne_50m_admin_0_countries', 'ne_50m_lakes', 'ne_50m_admin_0_boundary_lines_land', 'ne_50m_admin_1_states_provinces_lines'];

// [x0, y0, x1, y1] km: west of Vancouver Island to east of Newfoundland, Great Slave Lake to Guatemala
const CLIP = [-3100, -2800, 3700, 3500];
// The home view: the lower 48, southern Canada and Mexico. The page fits it to the map area.
const VIEW = [-2350, -1750, 3150, 3150];
const HOME = { USA: ['US', 'United States'], CAN: ['CA', 'Canada'], MEX: ['MX', 'Mexico'] };

async function input(name) {
  const f = path.join(NE, name + '.geojson');
  if (!fs.existsSync(f)) {
    fs.mkdirSync(NE, { recursive: true });
    const r = await fetch(BASE + name + '.geojson', { signal: AbortSignal.timeout(120000) });
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${name}`);
    fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
    console.log('downloaded', name);
  }
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

// an open polyline, in lon/lat, -> projected pieces inside CLIP (a piece ends where the line leaves the rectangle)
const inside = ([x, y]) => x >= CLIP[0] && x <= CLIP[2] && y >= CLIP[1] && y <= CLIP[3];
function clipLine(coords, tol) {
  const out = []; let cur = [];
  for (const [lon, lat] of coords) { const p = ll(lat, lon); if (inside(p)) cur.push(p); else { if (cur.length > 1) out.push(cur); cur = []; } }
  if (cur.length > 1) out.push(cur);
  return out.map(l => (l.length > 2 ? simplifyOpen(l, tol) : l));
}
function simplifyOpen(pts, tol) { // Douglas-Peucker on an open line (as scripts/na_proj.mjs's geoLines)
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]];
  while (st.length) { const [a, b] = st.pop(); let md = 0, mi = -1; const [x1, y1] = pts[a], [x2, y2] = pts[b], L = Math.hypot(x2 - x1, y2 - y1);
    for (let i = a + 1; i < b; i++) { const [x, y] = pts[i]; const d = L ? Math.abs((x2 - x1) * (y1 - y) - (x1 - x) * (y2 - y1)) / L : Math.hypot(x - x1, y - y1); if (d > md) { md = d; mi = i; } }
    if (md > tol) { keep[mi] = 1; st.push([a, mi], [mi, b]); } }
  return pts.filter((_, i) => keep[i]);
}
const lineD = lines => lines.map(l => 'M' + l.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L')).join('');
const linesOf = g => (g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : []);

const [countries, lakes, borders, states] = await Promise.all(FILES.map(input));

// land: one path per country that has anything inside the rectangle
const land = [];
for (const f of countries.features) {
  const p = f.properties, a3 = p.ADM0_A3, home = HOME[a3];
  const rings = geoRings(f.geometry, { tol: home ? 1.5 : 2.5, minArea: home ? 20 : 60, clip: CLIP });
  if (!rings.length) continue;
  land.push({ id: home ? home[0] : (p.ISO_A2 && p.ISO_A2 !== '-99' ? p.ISO_A2 : a3), name: home ? home[1] : p.NAME, ...(home ? { home: true } : {}), d: pathOf(rings) });
}
land.sort((a, b) => (a.home ? 1 : 0) - (b.home ? 1 : 0) || a.name.localeCompare(b.name));   // land abroad first, then the three countries

// lakes: the large ones only (300 km² and more once projected), with their names
const lk = [];
for (const f of lakes.features) {
  const rings = geoRings(f.geometry, { tol: 1.5, minArea: 300, clip: CLIP });
  if (rings.length) lk.push({ name: f.properties.name || '', d: pathOf(rings) });
}

// borders between countries, and state and province lines (US and Canada only; see above)
const bd = [], st = [];
for (const f of borders.features) for (const l of linesOf(f.geometry)) bd.push(...clipLine(l, 1.5));
for (const f of states.features) { if (!['USA', 'CAN'].includes(f.properties.ADM0_A3)) continue; for (const l of linesOf(f.geometry)) st.push(...clipLine(l, 2)); }

const out = {
  source: 'Natural Earth 1:50m (public domain): admin 0 countries, lakes, admin 0 land boundaries, admin 1 state and province lines',
  url: 'https://www.naturalearthdata.com/',
  clip: CLIP, view: VIEW, extent: CLIP,
  land, lakes: lk, borders: lineD(bd), states: lineD(st),
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out));
console.log(`wrote ${path.relative(ROOT, OUT)}: ${land.length} land shapes (${land.filter(l => l.home).map(l => l.id).join(', ')} at home), ${lk.length} lakes (${lk.slice(0, 8).map(l => l.name).join(', ')} ...), ${bd.length} border pieces, ${st.length} state/province pieces, ${(fs.statSync(OUT).size / 1024).toFixed(0)} KB`);
