// ENTSO-E Transparency Platform client, shared by every country module that needs it. Not a country module itself
// (server.mjs only routes two-letter file names).
//
// Source: ENTSO-E Transparency Platform REST API, https://web-api.tp.entsoe.eu/api (guide:
//   https://transparencyplatform.zendesk.com/hc/en-us/articles/15692855254548). Free security token per registered user.
//   Data are published by the TSOs under EU Regulation 543/2013; ENTSO-E's terms allow reuse with the source named.
//   The limit is 400 requests a minute per token; going over blocks the token for ten minutes, so this client stays
//   well under it for every module in the process together.
//
// The token is never in the repository. It is read from, in order:
//   1. the ENTSOE_TOKEN environment variable;
//   2. systemd's credential directory (deploy/setup.sh passes /etc/power-flow/entsoe.key as credential "entsoe");
//   3. a file `entsoe.key` at the repository root (git-ignored), for running locally.
// Without a token every call throws a 502 that says so, and modules should fall back or answer 502.
//
// Exports:
//   hasToken()                                  true when a token was found
//   EIC                                         bidding-zone and country EIC codes, keyed like the map's zones
//   FUEL                                        ENTSO-E production types (B01…) -> the map's fuel names
//   series(params, ttl)                         one document as normalised time series (see below)
//   dayAhead(eic, from, to)                     [[t, €/MWh]]                         (12.1.D, A44)
//   load(eic, from, to)                         [[t, MW]]                            (6.1.A, A65 realised)
//   generation(eic, from, to)                   Map t -> { gen: {fuel: MW}, charge }  (16.1.B&C, A75)
//   flow(fromEic, toEic, from, to)              [[t, MW from -> to]]                 (12.1.G, A11 physical)
//   imbalance(eic, from, to)                    [[t, € long, € short]]               (17.1.G, A85, zipped)
//   units(eic, from, to, ttl?)                  Map unit EIC -> { name, fuel, points: [[t, MW]] }  (16.1.A, A73)
//   latest(points, t)                           the last [t, v] at or before t, or null
//   stationsPast, stationsListed, stationsMetered   output per station on the map, from units (16.1.A; see below)
// Times are milliseconds since the epoch; every point is the start of its period. A series ENTSO-E sends as curve type
// A03 (a value holds until the next position) is filled out to one point per period.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { bad, nap, sum } from './util.mjs';

const API = 'https://web-api.tp.entsoe.eu/api';
const MIN = 60000;

let token;
function getToken() {
  if (token !== undefined) return token;
  const tryRead = f => { try { return fs.readFileSync(f, 'utf8').trim() || null; } catch { return null; } };
  token = process.env.ENTSOE_TOKEN?.trim()
    || (process.env.CREDENTIALS_DIRECTORY && tryRead(path.join(process.env.CREDENTIALS_DIRECTORY, 'entsoe')))
    || tryRead(new URL('../entsoe.key', import.meta.url))
    || null;
  return token;
}
export const hasToken = () => !!getToken();

// Bidding zones (and a few countries' control areas) by the map's zone key. Codes from ENTSO-E's area list
// (https://transparencyplatform.zendesk.com/hc/en-us/articles/15885757676308). Germany and Luxembourg share one zone.
export const EIC = {
  _AT: '10YAT-APG------L', _BE: '10YBE----------2', _BG: '10YCA-BULGARIA-R', _CH: '10YCH-SWISSGRIDZ', _CY: '10YCY-1001A0003J',
  _CZ: '10YCZ-CEPS-----N', _DE: '10Y1001A1001A82H', _DK1: '10YDK-1--------W', _DK2: '10YDK-2--------M', _EE: '10Y1001A1001A39I',
  _ES: '10YES-REE------0', _FI: '10YFI-1--------U', _FR: '10YFR-RTE------C', _GR: '10YGR-HTSO-----Y', _HR: '10YHR-HEP------M',
  _HU: '10YHU-MAVIR----U', _IE: '10Y1001A1001A59C', _LT: '10YLT-1001A0008Q', _LV: '10YLV-1001A00074', _NL: '10YNL----------L',
  _NO1: '10YNO-1--------2', _NO2: '10YNO-2--------T', _NO3: '10YNO-3--------J', _NO4: '10YNO-4--------9', _NO5: '10Y1001A1001A48H',
  _PL: '10YPL-AREA-----S', _PT: '10YPT-REN------W', _RO: '10YRO-TEL------P', _SE1: '10Y1001A1001A44P', _SE2: '10Y1001A1001A45N',
  _SE3: '10Y1001A1001A46L', _SE4: '10Y1001A1001A47J', _SI: '10YSI-ELES-----O', _SK: '10YSK-SEPS-----K',
  // Italy's market zones, and Italy as a whole (control area, for per-unit output)
  _ITNORD: '10Y1001A1001A73I', _ITCNOR: '10Y1001A1001A70O', _ITCSUD: '10Y1001A1001A71M', _ITSUD: '10Y1001A1001A788',
  _ITCALA: '10Y1001C--00096J', _ITSICI: '10Y1001A1001A75E', _ITSARD: '10Y1001A1001A74G', IT: '10YIT-GRTN-----B',
  // neighbours not on the map
  AL: '10YAL-KESH-----5', BA: '10YBA-JPCC-----D', ME: '10YCS-CG-TSO---S', MK: '10YMK-MEPSO----8', RS: '10YCS-SERBIATSO8',
  _MT: '10Y1001A1001A93C', SACOAC: '10Y1001A1001A885', SACODC: '10Y1001A1001A893',   // Malta; Corsica's links
  TR: '10YTR-TEIAS----W', UA: '10Y1001C--000182', MD: '10Y1001A1001A990', GB: '10YGB----------A',
};

// ENTSO-E production types -> the map's fuels. Waste counts as Biomass and peat as Coal, as elsewhere on the map;
// pumped storage (B10) is Hydro, with its consumption reported as charge.
export const FUEL = {
  B01: 'Biomass', B02: 'Coal', B03: 'Coal', B04: 'Gas', B05: 'Coal', B06: 'Oil', B07: 'Oil', B08: 'Coal', B09: 'Other',
  B10: 'Hydro', B11: 'Hydro', B12: 'Hydro', B13: 'Other', B14: 'Nuclear', B15: 'Other', B16: 'Solar', B17: 'Biomass',
  B18: 'Wind', B19: 'Wind', B20: 'Other', B25: 'Storage',
};

// ---- requests: at most 16 at once (ENTSO-E answers in 10–20 s however few are sent, so waiting in line is what costs) and PER_MIN a minute for the whole process (ENTSOE_PER_MIN overrides it, e.g. when
// several test processes share one token); the same request shares one fetch
const PER_MIN = +process.env.ENTSOE_PER_MIN || 300, PARALLEL = +process.env.ENTSOE_PARALLEL || 16;
let active = 0, sent = [];
const queue = [];
async function slot() {
  for (;;) {
    const now = Date.now();
    sent = sent.filter(s => now - s < MIN);
    if (active < PARALLEL && sent.length < PER_MIN) { active++; sent.push(now); return; }
    // wake when a request finishes, or after a second to check the per-minute count again (a live timer, so a script
    // waiting here does not exit)
    await new Promise(r => { const tm = setTimeout(r, 1000); queue.push(() => { clearTimeout(tm); r(); }); });
  }
}
function release() { active--; queue.shift()?.(); }

const stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);   // yyyyMMddHHmm, UTC

async function fetchXml(params) {
  const tok = getToken();
  if (!tok) throw bad('no ENTSO-E token on this server (see server/entsoe.mjs)');
  const url = `${API}?securityToken=${encodeURIComponent(tok)}&${params}`;
  for (let i = 0; ; i++) {
    await slot();
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(30000) });
      const buf = Buffer.from(await r.arrayBuffer());
      const text = buf[0] === 0x50 && buf[1] === 0x4b ? unzipAll(buf) : buf.toString('utf8');   // some items come zipped
      if (r.status === 429) throw Object.assign(new Error('ENTSO-E rate limit'), { wait: true });
      if (/Acknowledgement_MarketDocument/.test(text)) {
        const why = /<text>([^<]*)/.exec(text)?.[1] || 'no reason given';
        if (/No matching data/i.test(why)) return '';                    // a valid answer: nothing published
        throw Object.assign(new Error('ENTSO-E: ' + why.slice(0, 160)), { final: true });   // a bad request: no retry
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return text;
    } catch (e) {
      if (i >= 1 || e.final) throw bad(`${e.message} from ENTSO-E (${params.split('&')[0]})`);   // never echo the token
      await nap(e.wait ? 30000 : 2000);
    } finally { release(); }
  }
}

// A zip (imbalance prices and a few other items come as one): every entry's text, joined. Reads the central directory,
// as server/hu.mjs does for spreadsheets.
function unzipAll(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('ENTSO-E sent a broken zip');
  const out = [];
  for (let n = buf.readUInt16LE(e + 10), p = buf.readUInt32LE(e + 16); n; n--) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), nl = buf.readUInt16LE(p + 28), local = buf.readUInt32LE(p + 42);
    const at = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28), data = buf.subarray(at, at + size);
    out.push((method ? zlib.inflateRawSync(data) : data).toString('utf8'));
    p += 46 + nl + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return out.join(' ');
}

// ---- parsing (no packages: the documents are regular enough for a tag reader)
const tag = (xml, name) => { const m = new RegExp(`<${name}[^>]*>([^<]*)</${name}>`).exec(xml); return m ? m[1] : null; };
const RES = { PT15M: 15 * MIN, PT30M: 30 * MIN, PT60M: 60 * MIN, P1D: 1440 * MIN };

// One document -> [{ in, out, psr, unit, unitName, business, curve, step, points: [[t, v]] }]
function parse(xml) {
  const out = [];
  for (const ts of xml.match(/<TimeSeries>[\s\S]*?<\/TimeSeries>/g) || []) {
    const psrBlock = /<MktPSRType>[\s\S]*?<\/MktPSRType>/.exec(ts)?.[0] || '';
    const s = {
      in: tag(ts, 'in_Domain.mRID') || tag(ts, 'inBiddingZone_Domain.mRID'),
      out: tag(ts, 'out_Domain.mRID') || tag(ts, 'outBiddingZone_Domain.mRID'),
      psr: tag(psrBlock, 'psrType'),
      unit: tag(/<PowerSystemResources>[\s\S]*?<\/PowerSystemResources>/.exec(psrBlock)?.[0] || '', 'mRID')
        || tag(ts, 'registeredResource.mRID'),
      unitName: tag(/<PowerSystemResources>[\s\S]*?<\/PowerSystemResources>/.exec(psrBlock)?.[0] || '', 'name'),
      business: tag(ts, 'businessType'), curve: tag(ts, 'curveType') || 'A01', step: null, points: [],
    };
    for (const p of ts.match(/<Period>[\s\S]*?<\/Period>/g) || []) {
      const start = Date.parse(tag(p, 'start')), end = Date.parse(tag(p, 'end')), res = tag(p, 'resolution');
      const step = RES[res] || (res === 'P1Y' ? end - start : null);   // yearly data (installed capacity, A68): one point
      if (!step || !Number.isFinite(start)) continue;
      s.step = step;
      s.category ||= tag(p, 'imbalance_Price.category');   // A04 excess (long), A05 deficit (short)
      const pts = [...p.matchAll(/<Point>[\s\S]*?<\/Point>/g)].map(([x]) =>
        [+tag(x, 'position'), +(tag(x, 'quantity') ?? tag(x, 'price.amount') ?? tag(x, 'imbalance_Price.amount'))]).filter(([i, v]) => i > 0 && Number.isFinite(v));
      pts.sort((a, b) => a[0] - b[0]);
      const n = Math.round((end - start) / step);
      if (s.curve === 'A03') {   // each value holds until the next position
        for (let k = 0; k < pts.length; k++) {
          const last = k + 1 < pts.length ? pts[k + 1][0] - 1 : n;
          for (let i = pts[k][0]; i <= last; i++) s.points.push([start + (i - 1) * step, pts[k][1]]);
        }
      } else for (const [i, v] of pts) s.points.push([start + (i - 1) * step, v]);
    }
    out.push(s);
  }
  return out;
}

// ---- cache: a document is kept for `ttl` ms; a failure is never kept; concurrent callers share one fetch
const cache = new Map();
export async function series(params, ttl = 5 * MIN) {
  const hit = cache.get(params);
  if (hit && (hit.pending || Date.now() - hit.at < ttl)) return hit.pending || hit.value;
  const pending = fetchXml(params).then(parse);
  cache.set(params, { pending });
  try {
    const value = await pending;
    cache.set(params, { value, at: Date.now() });
    if (cache.size > 2000) for (const [k, v] of cache) if (Date.now() - v.at > 6 * 60 * MIN) cache.delete(k);
    return value;
  } catch (e) { cache.delete(params); throw e; }
}

// Live windows change; past ones do not. Round the window to the hour so repeated calls share a cache entry.
const HOUR = 60 * MIN, DAY = 24 * HOUR;
const span = (from, to) => `periodStart=${stamp(Math.floor(from / HOUR) * HOUR)}&periodEnd=${stamp(Math.ceil(to / HOUR) * HOUR)}`;
const ttlFor = to => (to < Date.now() - 6 * HOUR ? 6 * 60 * MIN : 5 * MIN);

// Merge series into one [[t, v]] list. Where two series give the same moment the finer resolution wins.
function merge(list) {
  const m = new Map();
  for (const s of [...list].sort((a, b) => (b.step || 0) - (a.step || 0))) for (const [t, v] of s.points) m.set(t, v);
  return [...m].sort((a, b) => a[0] - b[0]);
}

export const latest = (points, t) => { let best = null; for (const p of points) if (p[0] <= t) best = p; return best; };

export async function dayAhead(eic, from, to) {
  return merge(await series(`documentType=A44&in_Domain=${eic}&out_Domain=${eic}&${span(from, to)}`, ttlFor(to)));
}

export async function load(eic, from, to) {
  return merge(await series(`documentType=A65&processType=A16&outBiddingZone_Domain=${eic}&${span(from, to)}`, ttlFor(to)));
}

// Imbalance prices (17.1.G, A85; sent zipped), by control area: [[t, € long, € short]]. "Long" is the price for a
// party with excess (category A04), "short" for one in deficit (A05); single-price areas give both the same.
export async function imbalance(eic, from, to) {
  const all = await series(`documentType=A85&controlArea_Domain=${eic}&${span(from, to)}`, ttlFor(to));
  const m = new Map(), at = t => m.get(t) || (m.set(t, [t, null, null]), m.get(t));
  for (const s of all) for (const [t, v] of s.points) {
    if (s.category === 'A04') at(t)[1] = v; else if (s.category === 'A05') at(t)[2] = v;
    else { at(t)[1] ??= v; at(t)[2] ??= v; }
  }
  const rows = [...m.values()].sort((a, b) => a[0] - b[0]);
  while (rows.length && !rows.at(-1)[1] && !rows.at(-1)[2]) rows.pop();   // the quarter in progress comes as 0, 0
  return rows;
}

export async function flow(fromEic, toEic, from, to) {
  return merge(await series(`documentType=A11&in_Domain=${toEic}&out_Domain=${fromEic}&${span(from, to)}`, ttlFor(to)));
}
// Total scheduled commercial exchanges (12.1.F, A09 with contract type A05): the fallback where a border's metered flow is missing
export async function schedule(fromEic, toEic, from, to) {
  return merge(await series(`documentType=A09&contract_MarketAgreement.Type=A05&in_Domain=${toEic}&out_Domain=${fromEic}&${span(from, to)}`, ttlFor(to)));
}

// Generation by type. Series with an out_Domain are consumption. Only pumped storage (B10) and storage (B25) consumption
// becomes `charge`; other consumption (a coal station's own use, for example) is left out.
export async function generation(eic, from, to) {
  const all = await series(`documentType=A75&processType=A16&in_Domain=${eic}&${span(from, to)}`, ttlFor(to));
  const m = new Map(), at = t => m.get(t) || (m.set(t, { gen: {}, charge: 0 }), m.get(t));
  for (const s of all) {
    const fuel = FUEL[s.psr] || 'Other', taking = !s.in && !!s.out;
    if (taking && s.psr !== 'B10' && s.psr !== 'B25') continue;
    for (const [t, v] of s.points) {
      const r = at(t);
      if (taking) r.charge += v; else r.gen[fuel] = (r.gen[fuel] || 0) + v;
    }
  }
  return new Map([...m].sort((a, b) => a[0] - b[0]));
}

// Actual output per generating unit (units of 100 MW or more). Published about an hour after real time; some TSOs
// publish only the day after.
// ENTSO-E answers at most one day per request here, so longer windows are fetched as whole UTC days; ttl(day start) may
// set how long each is kept.
export async function units(eic, from, to, ttl = d => ttlFor(Math.min(d + DAY, to))) {
  const days = [];
  for (let d = Math.floor(from / DAY) * DAY; d < to; d += DAY) days.push(d);
  const all = (await Promise.all(days.map(d => series(`documentType=A73&processType=A16&in_Domain=${eic}&${span(d, d + DAY)}`, ttl(d))))).flat();
  const m = new Map();
  for (const s of all) {
    if (!s.unit || (!s.in && s.out)) continue;   // consumption series (pumping, charging) are not output
    const u = m.get(s.unit) || { name: s.unitName, fuel: FUEL[s.psr] || 'Other', points: [] };
    u.points.push(...s.points);
    m.set(s.unit, u);
  }
  for (const u of m.values()) u.points.sort((a, b) => a[0] - b[0]);
  return m;
}

// ---- output per station on the map, from 16.1.A: { units: { station id: MW }, unitsAt }, or { units: {}, unitsAt: null }.
// The stations are data/geo-<cc>.json's (cc: the module's country code). Three readings, by how a country is published.
const geo = {}, geoOf = cc => (geo[cc] ||= JSON.parse(fs.readFileSync(new URL(`../data/geo-${cc}.json`, import.meta.url), 'utf8')));
const NONE = () => ({ units: {}, unitsAt: null });

// Published a day or more late (be, dk, es, gr, nl, pt), so only for moments 6 hours past. One day's document, each series
// read on its own: its figure must cover t at the series' own resolution, and a negative one counts as 0. geo.a73 names the
// station for a unit whose EIC code is not itself a station's id. The document gets 15 s; a slower one is left to finish
// into the cache for the next request.
export async function stationsPast(cc, eic, t, failed) {
  if (!hasToken() || Date.now() - t < 6 * HOUR) return NONE();
  const g = geoOf(cc), ids = g.ids ||= new Set(g.units.map(u => u[0])), a73 = g.a73 || {}, day = Math.floor(t / DAY) * DAY;
  const got = series(`documentType=A73&processType=A16&in_Domain=${eic}&${span(day, day + DAY)}`, Date.now() - t > 6 * DAY ? 6 * HOUR : HOUR);
  let timer, all;
  try {
    all = await Promise.race([got, new Promise((_, no) => { timer = setTimeout(no, 15000, new Error('ENTSO-E unit output is slow')); })]);
  } catch (e) { failed.push(e.message); got.catch(() => {}); return NONE(); } finally { clearTimeout(timer); }
  const units = {};
  let unitsAt = null;
  for (const s of all) {
    const id = a73[s.unit] || s.unit, p = s.in && ids.has(id) ? latest(s.points, t) : null;   // no "in" side: consumption
    if (!p || t - p[0] >= s.step) continue;
    units[id] = (units[id] || 0) + Math.max(0, p[1]);
    unitsAt = unitsAt === null ? p[0] : Math.min(unitsAt, p[0]);
  }
  for (const id in units) units[id] = Math.round(units[id]);
  return { units, unitsAt };
}

// A short list of stations by their name in geo (ee, lt, lv, fi, se, no): list maps each name to its units' EICs. A station
// counts only when every one of its units has a figure in the two hours up to t; unitsAt is the newest. Nothing for a t
// within `lag` ms of now, for countries that publish late.
export async function stationsListed(cc, eic, list, t, lag = 0) {
  const out = NONE();
  if (lag && t > Date.now() - lag) return out;
  const got = await units(eic, t - 2 * HOUR, t + 1, d => (d + DAY < Date.now() - 6 * HOUR ? 6 * HOUR : 5 * MIN));
  const g = geoOf(cc), idOf = g.byName ||= Object.fromEntries(g.units.map(u => [u[5], u[0]]));
  for (const [name, eics] of Object.entries(list)) {
    const ps = eics.map(e => got.has(e) && latest(got.get(e).points, t));
    if (!idOf[name] || !ps.every(p => p && t - p[0] < 2 * HOUR)) continue;
    out.units[idOf[name]] = Math.round(sum(ps.map(p => p[1])));
    out.unitsAt = Math.max(out.unitsAt ?? 0, ...ps.map(p => p[0]));
  }
  return out;
}

// Every station in geo (at, cz, hu, ro, si, sk): its units are those geo.entsoe lists for it, otherwise the one that has the
// station's own code. Each unit's latest figure in the three hours up to t; a station counts only when all of its units'
// are within an hour of the newest, which is unitsAt. MW to one decimal.
export async function stationsMetered(cc, eic, t) {
  const g = geoOf(cc), got = new Map();
  for (const [u, { points }] of await units(eic, t - 3 * HOUR, t + 1, d => (d + 6 * DAY < Date.now() ? 6 * HOUR : 30 * MIN))) {
    const p = latest(points, t);
    if (p && p[0] >= t - 3 * HOUR) got.set(u, p);
  }
  if (!got.size) return NONE();
  const newest = Math.max(...[...got.values()].map(p => p[0])), stations = new Map(), out = {};
  for (const [unit, id] of Object.entries(g.entsoe || {})) (stations.get(id) || stations.set(id, []).get(id)).push(unit);
  for (const u of g.units) if (!stations.has(u[0])) stations.set(u[0], [u[0]]);
  for (const [id, list] of stations) if (list.every(u => got.get(u)?.[0] > newest - HOUR)) out[id] = Math.round(sum(list.map(u => got.get(u)[1])) * 10) / 10;
  return Object.keys(out).length ? { units: out, unitsAt: newest } : NONE();
}
