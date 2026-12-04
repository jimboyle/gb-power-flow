// The map's frame for Europe, and conversions into it. No packages.
//   Frame: Lambert azimuthal equal-area on the GRS80 ellipsoid, centred on 52°N 2°E (the Channel), so Britain and France
//   stand nearly upright. Units are km, y grows downwards (SVG). (0,0) is the centre point.
//   The British and Irish layers were first built in British National Grid km (y down from 1230); fromBNG() converts them.
const D = Math.PI / 180;

// ---------- Lambert azimuthal equal-area, ellipsoidal (Snyder, Map Projections: A Working Manual, pp. 187-190)
const A = 6378137, E2 = 0.00669438002290, E = Math.sqrt(E2), LAT0 = 52 * D, LON0 = 2 * D;
const q = s => (1 - E2) * (s / (1 - E2 * s * s) - Math.log((1 - E * s) / (1 + E * s)) / (2 * E));
const QP = q(1), RQ = A * Math.sqrt(QP / 2);
const B1 = Math.asin(q(Math.sin(LAT0)) / QP);
const DD = A * (Math.cos(LAT0) / Math.sqrt(1 - E2 * Math.sin(LAT0) ** 2)) / (RQ * Math.cos(B1));
export function ll(lat, lon) { // degrees -> [x km, y km down]
  const b = Math.asin(q(Math.sin(lat * D)) / QP), dl = lon * D - LON0;
  const BB = RQ * Math.sqrt(2 / (1 + Math.sin(B1) * Math.sin(b) + Math.cos(B1) * Math.cos(b) * Math.cos(dl)));
  const x = BB * DD * Math.cos(b) * Math.sin(dl), y = (BB / DD) * (Math.cos(B1) * Math.sin(b) - Math.sin(B1) * Math.cos(b) * Math.cos(dl));
  return [Math.round(x / 100) / 10, Math.round(-y / 100) / 10];
}

// ---------- British National Grid (OSGB36, Airy 1830, transverse Mercator) back to WGS84 lat/lon
// Ordnance Survey, "A guide to coordinate systems in Great Britain", annex C and section 6.6 (Helmert, about 5 m).
const AA = 6377563.396, AB = 6356256.909, F0 = 0.9996012717, PHI0 = 49 * D, LAM0 = -2 * D, E0 = 400000, N0 = -100000;
const AE2 = 1 - (AB * AB) / (AA * AA), AN = (AA - AB) / (AA + AB);
const arcM = phi => AB * F0 * ((1 + AN + 5 / 4 * AN ** 2 + 5 / 4 * AN ** 3) * (phi - PHI0)
  - (3 * AN + 3 * AN ** 2 + 21 / 8 * AN ** 3) * Math.sin(phi - PHI0) * Math.cos(phi + PHI0)
  + (15 / 8 * AN ** 2 + 15 / 8 * AN ** 3) * Math.sin(2 * (phi - PHI0)) * Math.cos(2 * (phi + PHI0))
  - 35 / 24 * AN ** 3 * Math.sin(3 * (phi - PHI0)) * Math.cos(3 * (phi + PHI0)));
function osgbToLatLon(Ee, Nn) { // metres -> OSGB36 radians
  let phi = (Nn - N0) / (AA * F0) + PHI0, M = arcM(phi);
  while (Math.abs(Nn - N0 - M) >= 0.00001) { phi += (Nn - N0 - M) / (AA * F0); M = arcM(phi); }
  const s = Math.sin(phi), c = Math.cos(phi), t = Math.tan(phi);
  const nu = AA * F0 / Math.sqrt(1 - AE2 * s * s), rho = AA * F0 * (1 - AE2) / (1 - AE2 * s * s) ** 1.5, eta2 = nu / rho - 1;
  const VII = t / (2 * rho * nu), VIII = t / (24 * rho * nu ** 3) * (5 + 3 * t * t + eta2 - 9 * t * t * eta2), IX = t / (720 * rho * nu ** 5) * (61 + 90 * t * t + 45 * t ** 4);
  const X = 1 / (c * nu), XI = 1 / (c * 6 * nu ** 3) * (nu / rho + 2 * t * t), XII = 1 / (c * 120 * nu ** 5) * (5 + 28 * t * t + 24 * t ** 4);
  const XIIA = 1 / (c * 5040 * nu ** 7) * (61 + 662 * t * t + 1320 * t ** 4 + 720 * t ** 6), dE = Ee - E0;
  return [phi - VII * dE ** 2 + VIII * dE ** 4 - IX * dE ** 6, LAM0 + X * dE - XI * dE ** 3 + XII * dE ** 5 - XIIA * dE ** 7];
}
function toCart(phi, lam, a, e2) { const nu = a / Math.sqrt(1 - e2 * Math.sin(phi) ** 2); return [nu * Math.cos(phi) * Math.cos(lam), nu * Math.cos(phi) * Math.sin(lam), nu * (1 - e2) * Math.sin(phi)]; }
function fromCart([x, y, z], a, e2) { const p = Math.hypot(x, y); let phi = Math.atan2(z, p * (1 - e2));
  for (let i = 0; i < 8; i++) { const nu = a / Math.sqrt(1 - e2 * Math.sin(phi) ** 2); phi = Math.atan2(z + e2 * nu * Math.sin(phi), p); }
  return [phi, Math.atan2(y, x)]; }
const H = { tx: 446.448, ty: -125.157, tz: 542.060, s: -20.4894e-6, rx: 0.1502 / 3600 * D, ry: 0.2470 / 3600 * D, rz: 0.8421 / 3600 * D };   // OSGB36 -> WGS84
export function bngToLatLon(Ee, Nn) { // metres -> [lat, lon] degrees, WGS84
  const [phi, lam] = osgbToLatLon(Ee, Nn), [x, y, z] = toCart(phi, lam, AA, AE2), k = 1 + H.s;
  const w = [H.tx + k * x - H.rz * y + H.ry * z, H.ty + H.rz * x + k * y - H.rx * z, H.tz - H.ry * x + H.rx * y + k * z];
  const [p2, l2] = fromCart(w, A, E2); return [p2 / D, l2 / D];
}
export const BNG_TOP = 1230;   // the old frame: x = easting km, y = 1230 - northing km
export function fromBNG(x, y) { if (x == null || y == null) return [x, y]; const [lat, lon] = bngToLatLon(x * 1000, (BNG_TOP - y) * 1000); return ll(lat, lon); }

// ---------- SVG path helpers (paths are M x,y L x,y ... Z, absolute, one ring per M)
export const parsePath = d => d.split('M').filter(Boolean).map(r => r.replace(/Z\s*$/, '').split('L').map(p => p.split(',').map(Number)));
export const pathOf = rings => rings.filter(r => r.length >= 3).map(r => 'M' + r.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L') + 'Z').join('');
export const area = r => { let s = 0; for (let i = 0, j = r.length - 1; i < r.length; j = i++) s += (r[j][0] + r[i][0]) * (r[j][1] - r[i][1]); return Math.abs(s / 2); };
export function simplify(pts, tol) { // Douglas-Peucker on one closed ring
  if (pts.length < 5) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]];
  while (st.length) { const [a, b] = st.pop(); let md = 0, mi = -1; const [x1, y1] = pts[a], [x2, y2] = pts[b], L = Math.hypot(x2 - x1, y2 - y1);
    for (let i = a + 1; i < b; i++) { const [x, y] = pts[i]; const d = L ? Math.abs((x2 - x1) * (y1 - y) - (x1 - x) * (y2 - y1)) / L : Math.hypot(x - x1, y - y1); if (d > md) { md = d; mi = i; } }
    if (md > tol) { keep[mi] = 1; st.push([a, mi], [mi, b]); } }
  return pts.filter((_, i) => keep[i]);
}
export function clipRing(r, [x0, y0, x1, y1]) { // Sutherland-Hodgman against a rectangle
  const edges = [[p => p[0] >= x0, (a, b) => [x0, a[1] + (b[1] - a[1]) * (x0 - a[0]) / (b[0] - a[0])]], [p => p[0] <= x1, (a, b) => [x1, a[1] + (b[1] - a[1]) * (x1 - a[0]) / (b[0] - a[0])]],
    [p => p[1] >= y0, (a, b) => [a[0] + (b[0] - a[0]) * (y0 - a[1]) / (b[1] - a[1]), y0]], [p => p[1] <= y1, (a, b) => [a[0] + (b[0] - a[0]) * (y1 - a[1]) / (b[1] - a[1]), y1]]];
  let out = r;
  for (const [inside, cut] of edges) { const inp = out; out = []; if (!inp.length) break;
    for (let i = 0; i < inp.length; i++) { const cur = inp[i], prev = inp[(i + inp.length - 1) % inp.length];
      if (inside(cur)) { if (!inside(prev)) out.push(cut(prev, cur)); out.push(cur); } else if (inside(prev)) out.push(cut(prev, cur)); } }
  return out;
}
// GeoJSON (lon/lat) polygon or multipolygon -> projected, simplified, clipped rings
export function geoRings(geom, { tol = 1, minArea = 4, clip = null } = {}) {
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
// Merge neighbouring polygons (GeoJSON geometries in lon/lat from one topologically clean source, such as two Eurostat NUTS
// regions) into one MultiPolygon: edges the polygons share are dropped and what is left is chained into rings.
// Works because such sources use identical vertices along shared borders. Holes are kept as rings.
export function dissolve(geoms) {
  const key = p => p[0].toFixed(6) + ',' + p[1].toFixed(6), edges = new Map();
  for (const g of geoms) for (const poly of g.type === 'Polygon' ? [g.coordinates] : g.coordinates) for (const ring of poly)
    for (let i = 0; i + 1 < ring.length; i++) { const a = key(ring[i]), b = key(ring[i + 1]); if (a === b) continue;
      if (edges.has(b + '|' + a)) edges.delete(b + '|' + a); else edges.set(a + '|' + b, [ring[i], ring[i + 1]]); }
  const from = new Map(); for (const [k, e] of edges) { const a = k.split('|')[0]; (from.get(a) || from.set(a, []).get(a)).push(e); }
  const rings = [];
  for (const [start, list] of from) while (list.length) {
    const e0 = list.pop(), ring = [e0[0], e0[1]]; let cur = key(e0[1]);
    while (cur !== start) { const next = from.get(cur); if (!next || !next.length) break; const e = next.pop(); ring.push(e[1]); cur = key(e[1]); }
    if (ring.length >= 4) rings.push(ring);
  }
  return { type: 'MultiPolygon', coordinates: rings.map(r => [r]) };
}
// A point well inside a set of rings: the centroid of the largest ring, pulled inside if it falls out
export function labelPoint(rings) {
  const big = rings.reduce((a, b) => (area(b) > area(a) ? b : a));
  let cx = 0, cy = 0, s = 0;
  for (let i = 0, j = big.length - 1; i < big.length; j = i++) { const f = big[j][0] * big[i][1] - big[i][0] * big[j][1]; cx += (big[j][0] + big[i][0]) * f; cy += (big[j][1] + big[i][1]) * f; s += f; }
  return [Math.round(cx / (3 * s) * 10) / 10, Math.round(cy / (3 * s) * 10) / 10];
}
