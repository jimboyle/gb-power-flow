// The North America map's frame, and conversions into it. No packages.
//   Frame: Lambert azimuthal equal-area on the GRS80 ellipsoid, centred on 45°N 98°W (South Dakota), so the lower 48
//   states, southern Canada and Mexico all stand nearly upright. Units are km, y grows downwards (SVG). (0,0) is the centre.
//   Same formulas as scripts/eu_proj.mjs (Snyder, Map Projections: A Working Manual, pp. 187-190); only the centre differs.
//   The path helpers are Europe's own and work on any frame in km: import them from here so a build reads one module.
import { simplify, clipRing, area } from './eu_proj.mjs';
export { parsePath, pathOf, area, simplify, clipRing, dissolve, labelPoint } from './eu_proj.mjs';

import { ll } from '../server/na/projection.mjs';
export { ll };

// GeoJSON (lon/lat) polygon or multipolygon -> projected, simplified, clipped rings (as eu_proj's geoRings, in this frame)
export function geoRings(geom, { tol = 2, minArea = 10, clip = null } = {}) {
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : [];
  const out = [];
  for (const poly of polys) for (const ring of poly) {
    let r = ring.map(([lon, lat]) => ll(lat, lon));
    if (clip) r = clipRing(r, clip);
    if (r.length < 4) continue;
    r = simplify(r, tol);
    if (r.length >= 4 && area(r) >= minArea) out.push(r);
  }
  return out;
}
// GeoJSON (lon/lat) line or multiline -> projected, simplified polylines
export function geoLines(geom, { tol = 2 } = {}) {
  const lines = geom.type === 'LineString' ? [geom.coordinates] : geom.type === 'MultiLineString' ? geom.coordinates : [];
  return lines.map(l => l.map(([lon, lat]) => ll(lat, lon))).map(l => (l.length > 2 ? simplifyOpen(l, tol) : l)).filter(l => l.length >= 2);
}
function simplifyOpen(pts, tol) { // Douglas-Peucker on an open line
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]];
  while (st.length) { const [a, b] = st.pop(); let md = 0, mi = -1; const [x1, y1] = pts[a], [x2, y2] = pts[b], L = Math.hypot(x2 - x1, y2 - y1);
    for (let i = a + 1; i < b; i++) { const [x, y] = pts[i]; const d = L ? Math.abs((x2 - x1) * (y1 - y) - (x1 - x) * (y2 - y1)) / L : Math.hypot(x - x1, y - y1); if (d > md) { md = d; mi = i; } }
    if (md > tol) { keep[mi] = 1; st.push([a, mi], [mi, b]); } }
  return pts.filter((_, i) => keep[i]);
}
export const linePath = lines => lines.map(l => 'M' + l.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L')).join('');
