// Builds data/sea.json: the sea depth bands under the map (0-60 m and 0-1000 m; deeper is the page background).
//   node scripts/build_sea.mjs
// Source: EMODnet Bathymetry DTM "mean depth" (EMODnet Bathymetry Consortium, CC BY 4.0), read from its WCS as
// uncompressed float32 GeoTIFF, scaled by the server from 1/16 to 1 arc-minute. No packages.
// The server refuses large boxes, so the area comes in 3° x 2° tiles, cached in inputs/sea/.
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { ll, simplify, area, pathOf, clipRing } from './eu_proj.mjs';

const root = new URL('../', import.meta.url);
const cache = new URL('inputs/sea/', root);
// Covers the land layer's rectangle (GEO.extent), to which rings are clipped, as far as EMODnet has data: 36°W to about 43°E
// (west of 36°W it returns no values, which would read as shallow).
const LON0 = -36, LON1 = 42, LAT0 = 28, LAT1 = 76, TLON = 3, TLAT = 2, PER = 60;   // PER = grid cells per degree
const W = (LON1 - LON0) * PER, H = (LAT1 - LAT0) * PER;
const OUTSIDE = -9999;

// ---------- download
async function tile(lon, lat) {
  const file = new URL(`emodnet_${lat}_${lon}.tif`, cache);
  try { return await readFile(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const url = 'https://ows.emodnet-bathymetry.eu/wcs?service=WCS&version=2.0.1&request=GetCoverage&coverageid=emodnet__mean'
    + `&format=image/tiff&scalefactor=0.0625&subset=Lat(${lat},${lat + TLAT})&subset=Long(${lon},${lon + TLON})`;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
      if (!res.ok || !String(res.headers.get('content-type')).startsWith('image/tiff')) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer()), part = new URL(file.href + '.part');
      await writeFile(part, buf); await rename(part, file);
      return buf;
    } catch (e) {
      if (attempt === 5) throw new Error(`${url}: ${e.message}`);
      await new Promise(r => setTimeout(r, 3000 * attempt));
    }
  }
}

// ---------- the little of TIFF that is needed: one band, float32, uncompressed, tiles or strips
function readTiff(b) {
  const le = b[0] === 0x49;
  const u16 = o => (le ? b.readUInt16LE(o) : b.readUInt16BE(o)), u32 = o => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
  const tags = new Map(), ifd = u32(4);
  for (let i = 0, n = u16(ifd); i < n; i++) {
    const e = ifd + 2 + 12 * i, type = u16(e + 2), count = u32(e + 4);
    if (type !== 3 && type !== 4) continue;
    const size = type === 3 ? 2 : 4, at = count * size > 4 ? u32(e + 8) : e + 8;
    tags.set(u16(e), Array.from({ length: count }, (_, k) => (type === 3 ? u16(at + 2 * k) : u32(at + 4 * k))));
  }
  const one = t => tags.get(t)?.[0];
  const w = one(256), h = one(257);
  if (one(258) !== 32 || one(259) !== 1 || one(339) !== 3) throw new Error('expected uncompressed float32 GeoTIFF');
  const tiled = tags.has(324), bw = tiled ? one(322) : w, bh = tiled ? one(323) : (one(278) ?? h), offsets = tags.get(tiled ? 324 : 273);
  const data = new Float32Array(w * h), across = Math.ceil(w / bw);
  offsets.forEach((off, n) => {
    const x0 = (n % across) * bw, y0 = Math.floor(n / across) * bh;
    for (let y = 0; y < bh && y0 + y < h; y++) for (let x = 0; x < bw && x0 + x < w; x++) {
      const o = off + 4 * (y * bw + x);
      data[(y0 + y) * w + x0 + x] = le ? b.readFloatLE(o) : b.readFloatBE(o);
    }
  });
  return { w, h, data };
}

// ---------- the grid: row 0 is the north edge; elevation in metres (negative = below sea level)
async function loadGrid() {
  await mkdir(cache, { recursive: true });
  const grid = new Float32Array(W * H), jobs = [];
  for (let lat = LAT0; lat < LAT1; lat += TLAT) for (let lon = LON0; lon < LON1; lon += TLON) jobs.push([lon, lat]);
  let done = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let job; (job = jobs.pop());) {
      const [lon, lat] = job, t = readTiff(await tile(lon, lat));
      if (t.w !== TLON * PER || t.h !== TLAT * PER) throw new Error(`tile ${lat},${lon} is ${t.w}x${t.h}`);
      const x0 = (lon - LON0) * PER, y0 = (LAT1 - lat - TLAT) * PER;
      for (let y = 0; y < t.h; y++) grid.set(t.data.subarray(y * t.w, (y + 1) * t.w), (y0 + y) * W + x0);
      if (++done % 100 === 0) console.log(`${done} tiles`);
    }
  }));
  // No value means land (or no survey): count it as sea level, since the land layer is drawn on top.
  for (let i = 0; i < grid.length; i++) if (Number.isNaN(grid[i])) grid[i] = 0;
  return grid;
}

// ---------- marching squares: closed outlines of the cells at or above `level`, in grid coordinates
function contours(grid, level) {
  const w = W + 2, h = H + 2;   // a border of deep water closes every ring
  const at = (i, j) => (i === 0 || j === 0 || i === w - 1 || j === h - 1 ? OUTSIDE : grid[(j - 1) * W + i - 1]) - level;
  const next = new Map();   // edge id -> [next edge id, point on this edge]; inside is always on the same side
  for (let j = 0; j < h - 1; j++) for (let i = 0; i < w - 1; i++) {
    const a = at(i, j), b = at(i + 1, j), c = at(i + 1, j + 1), d = at(i, j + 1);   // clockwise from top left
    const n = (a >= 0) + (b >= 0) + (c >= 0) + (d >= 0);
    if (n === 0 || n === 4) continue;
    const sides = [   // [from value, to value, edge id, point]
      [a, b, 2 * (j * w + i), () => [i + a / (a - b), j]],
      [b, c, 2 * (j * w + i + 1) + 1, () => [i + 1, j + b / (b - c)]],
      [c, d, 2 * ((j + 1) * w + i), () => [i + d / (d - c), j + 1]],
      [d, a, 2 * (j * w + i) + 1, () => [i, j + a / (a - d)]],
    ];
    const crossed = sides.filter(([p, q]) => (p >= 0) !== (q >= 0));
    // Going clockwise, a segment starts where the walk leaves the inside and ends where it re-enters.
    const joined = n === 2 && crossed.length === 4 && a + b + c + d >= 0;   // saddle: is the middle inside?
    crossed.forEach((s, k) => {
      if (s[0] < 0) return;
      const step = crossed.length === 2 || joined ? 1 : crossed.length - 1;
      next.set(s[2], [crossed[(k + step) % crossed.length][2], s[3]()]);
    });
  }
  const rings = [];
  for (const start of next.keys()) {
    const ring = [];
    for (let id = start, seg; (seg = next.get(id)); id = seg[0]) { next.delete(id); ring.push(seg[1]); }
    if (ring.length >= 4) rings.push(ring);
  }
  return rings;
}

// grid coordinates (with the 1-cell border) -> map km; values sit at cell centres
const project = ([i, j]) => ll(LAT1 - (j - 0.5) / PER, LON0 + (i - 0.5) / PER);

const TOL = 1.2, MIN_AREA = 10;   // km, km²
const { extent } = JSON.parse(await readFile(new URL('data/geo.json', root)));   // the land layer is clipped to this
const grid = await loadGrid();
const bands = [60, 1000].map(max => {
  const rings = [];
  for (const raw of contours(grid, -max)) {
    const pts = clipRing(raw.map(project), extent);
    if (pts.length < 3) continue;
    pts.push(pts[0]);
    const r = simplify(pts, TOL).slice(0, -1);
    if (r.length >= 3 && area(r) >= MIN_AREA) rings.push(r);
  }
  console.log(`${max} m: ${rings.length} rings, ${rings.reduce((s, r) => s + r.length, 0)} points`);
  return { max, d: pathOf(rings) };
});

const out = JSON.stringify({
  source: 'EMODnet Bathymetry Consortium: EMODnet Digital Bathymetry (DTM), mean depth, resampled to 1 arc-minute and simplified. https://emodnet.ec.europa.eu/en/bathymetry',
  licence: 'CC BY 4.0',
  bands,
});
await writeFile(new URL('data/sea.json', root), out);
console.log(`${fileURLToPath(new URL('data/sea.json', root))}: ${(out.length / 1024).toFixed(0)} KB`);
