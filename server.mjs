// node server.mjs   -> http://localhost:5190     (no dependencies; Node 18+)
// Serves the page and relays EirGrid's dashboard feed, which sends no CORS headers, so a browser can't read it directly,
// and SEMO's files, which come uncompressed. Live replies are kept (on disk too) and served at once while they are renewed.
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readdirSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { memo, fetchRetry } from './server/util.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url)), PORT = Number(process.env.PORT) || 5190;
const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/data/pop.json': ['data/pop.json', 'application/json'], '/preview.png': ['preview.png', 'image/png'],
  '/LICENSE': ['LICENSE', 'text/plain; charset=utf-8'],
  // North America (docs/NA.md): its own page, built by scripts/assemble_na.py from src/na.html
  '/na': ['na.html', 'text/html; charset=utf-8'], '/na/': ['na.html', 'text/html; charset=utf-8'], '/na.html': ['na.html', 'text/html; charset=utf-8'] };
try { for (const f of readdirSync(path.join(ROOT, 'static'))) FILES['/static/' + f] = ['static/' + f, 'application/json']; } catch {}
const IE = createRequire(import.meta.url)('./src/ireland.js');

// Files are read and compressed once, at start (restart after a rebuild). Brotli 11 takes a second or two, off the main
// thread; until it is done a file goes out as it is.
const files = new Map();
for (const [url, [file, type]] of Object.entries(FILES)) {
  if (file === 'na.html' && files.has('/na')) { files.set(url, files.get('/na')); continue; }
  let raw; try { raw = readFileSync(path.join(ROOT, file)); } catch { continue; }
  const f = { type, raw, tag: createHash('sha256').update(raw).digest('hex').slice(0, 16), cache: url.startsWith('/static/') ? 'public, max-age=31536000, immutable' : 'no-cache' };
  files.set(url, f);
  if (type.startsWith('image/')) continue;
  zlib.brotliCompress(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }, (e, b) => { if (!e) f.br = b; });
  zlib.gzip(raw, { level: 9 }, (e, b) => { if (!e) f.gzip = b; });
}
function sendFile(req, res, f) {
  const head = { 'Content-Type': f.type, 'Cache-Control': f.cache, ETag: `W/"${f.tag}"`, Vary: 'Accept-Encoding' };
  if ((req.headers['if-none-match'] || '').includes(f.tag)) { res.writeHead(304, head); return res.end(); }
  const accepts = (req.headers['accept-encoding'] || '').split(/[ ,]+/), enc = ['br', 'gzip'].find(e => f[e] && accepts.includes(e));
  if (enc) head['Content-Encoding'] = enc;
  res.writeHead(200, head); res.end(enc ? f[enc] : f.raw);
}

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Dublin', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const offset = t => { const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map(x => [x.type, x.value])); return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(t / 60000) * 60000; };
const fromDublin = wall => wall - offset(wall - offset(wall));
const parseTime = s => { const m = /^(\d\d)-(\w{3})-(\d{4}) (\d\d):(\d\d)/.exec(s); return fromDublin(Date.UTC(+m[3], MON.indexOf(m[2]), +m[1], +m[4], +m[5])); };
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Dublin' });

const SERIES = [...['ROI', 'NI'].flatMap(r => ['demandactual', 'generationactual', 'windactual', 'solaractual'].map(a => [r, a])), ['ALL', 'SnspAll'], ['ALL', 'co2intensity']];
const days = new Map();   // date -> { data, at, busy }
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchSeries(region, area, date) { // the feed often answers 200 with no rows, then works moments later
  const d = `${date.slice(8)}-${MON[+date.slice(5, 7) - 1]}-${date.slice(0, 4)}`;
  const url = `https://www.smartgriddashboard.com/api/chart/?region=${region}&chartType=default&dateRange=day&dateFrom=${d}%2000:00&dateTo=${d}%2023:59&areas=${area}`;
  let why = 'no rows';
  for (let i = 0; i < 8; i++) {
    if (i) await sleep(1200 + 300 * i);
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (power-flow map)' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) { why = 'HTTP ' + r.status; continue; }
      const rows = ((await r.json()).Rows || []).filter(x => x.Value != null);
      if (!rows.length) continue;
      const out = {};
      for (const x of rows) (out[x.FieldName] ||= []).push([parseTime(x.EffectiveTime), x.Value]);
      for (const k in out) out[k].sort((a, b) => a[0] - b[0]);
      return out;
    } catch (e) { why = e.message; }
  }
  throw new Error(why);
}
function refresh(date) {
  const day = days.get(date) || { data: { ROI: {}, NI: {}, ALL: {} }, at: 0, busy: null };
  days.set(date, day);
  return day.busy ||= (async () => {
    const queue = [...SERIES]; let failed = 0;
    await Promise.all([1, 2, 3].map(async () => {
      for (let s; (s = queue.shift());) {
        try { Object.assign(day.data[s[0]], await fetchSeries(s[0], s[1], date)); }
        catch (e) { failed++; console.warn(`EirGrid ${s.join(' ')} ${date}: ${e.message}`); }   // the last good series is kept
      }
    }));
    day.at = failed ? Date.now() - 3 * 60000 : Date.now(); day.failed = failed; day.busy = null;
  })();
}
async function eirgrid(date) {
  const day = days.get(date), complete = day && day.at && !day.failed;
  const ttl = complete && date < today() ? Infinity : 4 * 60000;
  if (!day || !day.at) await Promise.race([refresh(date), sleep(22000)]);
  else if (Date.now() - day.at > ttl) { const p = refresh(date); if (Date.now() - day.at > 15 * 60000) await Promise.race([p, sleep(4000)]); }   // otherwise last good figures, refreshed behind
  const v = days.get(date);
  return { date, fetchedAt: v.at || null, ...v.data };
}

// --- France: everything from RTE. Regional and national figures from its open-data portal (ODRÉ); day-ahead prices from its
// éCO2mix market feed; imbalance prices and hourly output per unit from its services portal.
const REGIONS12 = ['11', '24', '27', '28', '32', '44', '52', '53', '75', '76', '84', '93'];
const REG_FIELDS = { consommation: 'demand', nucleaire: 'nuclear', thermique: 'thermal', eolien: 'wind', solaire: 'solar', hydraulique: 'hydro', bioenergies: 'bio', pompage: 'pumping', stockage_batterie: 'battCharge', destockage_batterie: 'battDischarge', ech_physiques: 'exchange' };
const NAT_FIELDS = { consommation: 'demand', nucleaire: 'nuclear', gaz: 'gas', fioul: 'oil', charbon: 'coal', eolien: 'wind', eolien_offshore: 'windOffshore', solaire: 'solar', hydraulique: 'hydro', pompage: 'pumping', bioenergies: 'bio', stockage_batterie: 'battCharge', destockage_batterie: 'battDischarge', ech_physiques: 'exchange', taux_co2: 'co2' };
const NAT_BORDERS = { GB: 'ech_comm_angleterre', ES: 'ech_comm_espagne', IT: 'ech_comm_italie', CH: 'ech_comm_suisse', DE_BE: 'ech_comm_allemagne_belgique' };
const ODR = 'https://odre.opendatasoft.com/api/explore/v2.1/catalog/datasets/';
const RTE_MARKET = 'https://eco2mix.rte-france.com/curves/getDonneesMarche', RTE_OPEN = 'https://www.services-rte.com/cms/open_data/v1';
const RTE_UNITS_PAGE = 'https://www.services-rte.com/en/view-data-published-by-rte/generation-achieved-by-unit.html';
const num = v => (typeof v == 'number' && Number.isFinite(v)) ? v : null;
const iso = t => new Date(t).toISOString().slice(0, 19) + 'Z';
const parisDay = ms => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
const frDate = day => `${day.slice(8)}/${day.slice(5, 7)}/${day.slice(0, 4)}`;   // 2026-12-04 -> 04/12/2026, as RTE's feeds want
const parisFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const parisOffset = t => { const p = Object.fromEntries(parisFmt.formatToParts(new Date(t)).map(x => [x.type, x.value])); return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(t / 60000) * 60000; };
const parisMidnight = day => { const w = Date.parse(day + 'T00:00:00Z'); return w - parisOffset(w - parisOffset(w)); };
// Plain https, not fetch: RTE's services portal answers 500 to the browser-style headers fetch adds (sec-fetch-mode and others)
function rteGet(url, kind = 'json') {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (power-flow map)', Accept: kind === 'json' ? 'application/json' : '*/*' }, timeout: 20000 }, res => {
      let body = ''; res.setEncoding('utf8'); res.on('data', d => body += d);
      res.on('end', () => { if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
        try { resolve(kind === 'json' ? JSON.parse(body) : body); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => req.destroy(new Error('timed out'))); req.on('error', reject);
  });
}
// One cache for every per-day RTE request: kept for good once the day is two days past, 20 minutes otherwise, 5 minutes if it failed
const rteDays = new Map();
function perDay(key, day, fn) {
  const e = rteDays.get(key);
  if (e && (e.forever || Date.now() - e.at < e.ttl)) return e.p;
  const p = fn().catch(() => null);
  rteDays.set(key, { at: Date.now(), ttl: 5 * 60000, p, ...(e && e.last ? { last: e.last } : {}) });
  p.then(v => { if (v) rteDays.set(key, { at: Date.now(), forever: day < parisDay(Date.now() - 2 * 864e5), ttl: 20 * 60000, p, last: v }); });
  return p;
}
// Day-ahead prices: 15-minute periods from Paris midnight (96 a day; 92 or 100 when the clocks change)
const dayAhead = day => perDay('da|' + day, day, async () => {
  const x = await rteGet(`${RTE_MARKET}?dateDeb=${frDate(day)}&dateFin=${frDate(day)}&mode=NORM`, 'text');
  const m = new RegExp(`<donneesMarche date='${day}'>[\\s\\S]*?perimetre='FR'[^>]*>([\\s\\S]*?)</type>`).exec(x); if (!m) return null;
  const t0 = parisMidnight(day), out = [];
  for (const v of m[1].matchAll(/periode='(\d+)'>([^<]*)</g)) if (v[2].trim() !== '') out.push([t0 + 900000 * +v[1], Number(v[2])]);
  return out.length ? out : null;
});
// Imbalance prices (prix de règlement des écarts): for being long (positive) and short (negative), 15 minutes
const imbalance = day => perDay('imb|' + day, day, async () => {
  const next = parisDay(parisMidnight(day) + 30 * 36e5);
  const j = await rteGet(`${RTE_OPEN}/imbalances/table?startDate=${frDate(day)}&endDate=${frDate(next)}`);
  const out = (j.values || []).map(r => [Date.parse(r.date), num(Number(r.positiveImbalance)), num(Number(r.negativeImbalance))]).filter(r => parisDay(r[0]) === day && (r[1] != null || r[2] != null));
  return out.length ? out : null;
});
// Hourly output per unit: the list of units comes from RTE's own page, one request per unit per day
let rteList = null, rteListAt = 0;
async function unitList() {
  if (rteList && Date.now() - rteListAt < 864e5) return rteList;
  try { const h = (await rteGet(RTE_UNITS_PAGE, 'text')).replace(/&#034;/g, '"');
    const l = [...new Set([...h.matchAll(/"unit_eic_code":"([^"]+)"/g)].map(m => m[1]))]; if (l.length) { rteList = l; rteListAt = Date.now(); } } catch (e) { console.warn('RTE unit list:', e.message); }
  return rteList || [];
}
const unitDay = (eic, day) => perDay(`u|${eic}|${day}`, day, async () => {
  const j = await rteGet(`${RTE_OPEN}/actual_generation_by_group?date=${frDate(day)}&unit_eic_code=${eic}`);
  return (j.values || []).map(r => [Date.parse(r.date), Number(r.group)]).filter(r => Number.isFinite(r[1]));
});
async function pool(items, n, fn) { const q = [...items]; await Promise.all(Array.from({ length: n }, async () => { for (let x; (x = q.shift()) !== undefined;) await fn(x); })); }
// Each unit's output for the hour containing t (the latest hour at most two hours before it). The first request for a day waits
// for the fetch (about 7 s for 171 units); later ones use what is cached and refresh it behind.
async function unitsAt(t) {
  const list = await unitList(), days = [...new Set([parisDay(t), parisDay(t - 3 * 36e5)])];
  const keys = list.flatMap(e => days.map(d => [e, d]));
  const fresh = keys.every(([e, d]) => rteDays.has(`u|${e}|${d}`));
  const run = pool(keys, 6, ([e, d]) => unitDay(e, d));
  if (!fresh) await Promise.race([run, sleep(15000)]);
  const units = {}; let at = 0;
  for (const e of list) {
    let best = null;
    for (const d of days) { const c = rteDays.get(`u|${e}|${d}`), rows = c && c.last; if (!rows) continue;
      for (const r of rows) if (r[0] <= t && t - r[0] < 2 * 36e5 && (!best || r[0] > best[0])) best = r; }
    if (best) { units[e] = best[1]; at = Math.max(at, best[0]); }
  }
  return { units, unitsAt: at || null };
}

async function odrFetch(url) {   // retry a failed ODRÉ request twice, 1.5s apart
  let why = 'no rows';
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(1500);
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (power-flow map)', 'Accept': 'application/json' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) { why = 'HTTP ' + r.status; continue; }
      return ((await r.json()).results) || [];
    } catch (e) { why = e.message; }
  }
  throw new Error(why);
}

async function france(t) {
  const now = Date.now();
  const base = Math.floor((t ?? now) / 900000) * 900000;   // quarter-hour floor (cache key)
  const hiIso = iso(t ?? now), lowIso = iso(base - 3 * 36e5);
  const regUrl = `${ODR}eco2mix-regional-tr/records?limit=100&order_by=${encodeURIComponent('date_heure desc')}&where=${encodeURIComponent(`consommation is not null and date_heure <= date'${hiIso}' and date_heure >= date'${lowIso}'`)}`;
  const rows = await odrFetch(regUrl);   // regional search over 3 hours, newest first
  const byHour = new Map();
  for (const r of rows) { const key = iso(Date.parse(r.date_heure)); (byHour.get(key) || byHour.set(key, []).get(key)).push(r); }
  // RTE's regions do not all report on time: use the newest quarter-hour that most regions have reached (at least 9 of 12),
  // and for a region that is late, its own latest figures from the three hours before, marked with their time
  const keys = [...byHour.keys()].sort((a, b) => Date.parse(b) - Date.parse(a));
  const count = k => new Set(byHour.get(k).map(x => String(x.code_insee_region))).size;
  const chosen = keys.find(k => count(k) >= 9);
  if (!chosen) throw Object.assign(new Error('no French data near that time'), { code: 502 });
  const chosenMs = Date.parse(chosen), chosenRows = [];
  for (const c of REGIONS12) {
    const k = keys.find(k => Date.parse(k) <= chosenMs && byHour.get(k).some(x => String(x.code_insee_region) === c));
    if (k) chosenRows.push({ ...byHour.get(k).find(x => String(x.code_insee_region) === c), _late: k !== chosen ? Date.parse(k) : null });
  }

  // national figures for the same quarter-hour
  const natUrl = `${ODR}eco2mix-national-tr/records?limit=1&where=${encodeURIComponent(`date_heure = date'${chosen}'`)}`;
  const natRows = await odrFetch(natUrl);
  const nat = natRows[0] || null;

  // prices: Paris dates from 2 days before to 1 day after the chosen quarter-hour; units: the hour containing it
  const startMs = chosenMs - 50 * 36e5, endMs = chosenMs + 26 * 36e5;
  const priceDates = []; for (let d = -2; d <= 1; d++) priceDates.push(parisDay(chosenMs + d * 864e5));
  const [daRows, imbRows, u] = await Promise.all([
    Promise.all(priceDates.map(d => dayAhead(d).then(x => x || []))),
    Promise.all(priceDates.slice(0, 3).map(d => imbalance(d).then(x => x || []))),
    unitsAt(chosenMs).catch(e => { console.warn('RTE units:', e.message); return { units: {}, unitsAt: null }; })]);
  const inWin = r => r[0] >= startMs && r[0] <= endMs, byT = (a, b) => a[0] - b[0];
  const prices = daRows.flat().filter(inWin).sort(byT), imbalances = imbRows.flat().filter(inWin).sort(byT);

  const regions = {};
  for (const row of chosenRows) {
    const code = String(row.code_insee_region);
    if (!REGIONS12.includes(code)) continue;
    const obj = {};
    for (const [src, dst] of Object.entries(REG_FIELDS)) obj[dst] = num(row[src]);
    if (row._late) obj.t = row._late;   // this region's figures are from an earlier quarter-hour
    regions[code] = obj;
  }
  let national = null;
  if (nat) {
    national = {};
    for (const [src, dst] of Object.entries(NAT_FIELDS)) national[dst] = num(nat[src]);
    national.borders = {};
    for (const [dst, src] of Object.entries(NAT_BORDERS)) national.borders[dst] = num(nat[src]);
  }
  return { t: chosenMs, regions, national, prices, imbalances, units: u.units, unitsAt: u.unitsAt };
}

const frCache = new Map();
async function franceResponse(t) {
  const key = t == null ? 'live' : String(Math.floor(t / 900000) * 900000);
  const e = frCache.get(key);
  if (e && Date.now() - e.at < e.ttl) return e.p;
  const p = france(t).catch(err => { frCache.delete(key); throw Object.assign(new Error(err.message), { code: err.code === 502 ? 502 : 500 }); });   // a failure is not kept
  frCache.set(key, { at: Date.now(), ttl: key !== 'live' && Number(key) < Date.now() - 3 * 36e5 ? 6 * 36e5 : 4 * 60000, p });
  if (key !== 'live') return p;
  p.then(v => { frLast = v; }, () => {});
  // ODRÉ is sometimes slow: after 4 s, answer with the last good live figures and let the refresh finish behind
  return frLast ? Promise.race([p, sleep(4000).then(() => frLast)]).catch(() => frLast) : p;
}
let frLast = null;

// --- Exchange rates, at /api/fx: the European Central Bank's euro foreign exchange reference rates, units of each currency
// for one euro, working days, published about 16:00 CET (free to reuse with the source named). Only the currencies of the
// map's countries are passed on: { 'YYYY-MM-DD': { GBP, PLN, CZK, HUF, RON, DKK, SEK, NOK, USD, CAD, MXN }, ... }. The 90-day file is kept
// 6 hours. Not a country: there is no server/fx.mjs.
const ECB = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml';
const FX_CURRENCIES = ['GBP', 'PLN', 'CZK', 'HUF', 'RON', 'DKK', 'SEK', 'NOK', 'USD', 'CAD', 'MXN'];
const fxRates = () => memo('fx|ecb', 6 * 36e5, async () => {
  const x = await fetchRetry(ECB, { as: 'text', timeout: 20000 }), out = {};
  for (const day of x.split(/<Cube\s+time=/).slice(1)) {
    const d = /^['"](\d{4}-\d\d-\d\d)['"]/.exec(day)?.[1], r = {};
    for (const m of day.matchAll(/currency=['"]([A-Z]{3})['"]\s+rate=['"]([\d.]+)['"]/g)) if (FX_CURRENCIES.includes(m[1]) && +m[2] > 0) r[m[1]] = +m[2];
    if (d && Object.keys(r).length) out[d] = r;
  }
  if (!Object.keys(out).length) throw Object.assign(new Error('no rates in the ECB file'), { code: 502 });
  return Object.fromEntries(Object.entries(out).sort());
});

// Countries added under docs/COUNTRY.md: one module each in server/, loaded on first use
const COUNTRIES = (() => { try { return readdirSync(path.join(ROOT, 'server')).map(f => /^([a-z]{2})\.mjs$/.exec(f)?.[1]).filter(Boolean); } catch { return []; } })();
const modules = new Map();
// North America (docs/NA.md): server/na/<cc>.mjs per country and server/na/gas.mjs, each exporting respond(t, params),
// served at /api/na/<name>. Longer names in server/na/ are helpers (eia.mjs ...), not served.
const NA = (() => { try { return readdirSync(path.join(ROOT, 'server/na')).map(f => /^([a-z]{2}|gas)\.mjs$/.exec(f)?.[1]).filter(Boolean); } catch { return []; } })();
const naModule = n => { const k = 'na/' + n; if (!modules.has(k)) modules.set(k, import(pathToFileURL(path.join(ROOT, 'server/na', n + '.mjs')).href)); return modules.get(k); };
const gasModule = () => country('gas');   // not two letters, so not in COUNTRIES
const country = cc => { if (!modules.has(cc)) modules.set(cc, import(pathToFileURL(path.join(ROOT, 'server', cc + '.mjs')).href)); return modules.get(cc); };

// ---------- the last good live reply for each feed: served at once, renewed behind, kept on disk over restarts
const STATE = process.env.STATE_DIRECTORY?.split(path.delimiter)[0] || path.join(ROOT, 'cache');   // systemd sets it (StateDirectory=)
try { mkdirSync(STATE, { recursive: true }); } catch (e) { console.warn('cache:', e.message); }
const KEEP = 3 * 36e5, RENEW = 4 * 60000, KEEP_FX = 7 * 864e5;   // a rate table stays good over a long weekend
const feeds = new Map(Object.entries({
  fr: () => franceResponse(null),
  'ie-prices': () => IE.priceRows(),
  fx: fxRates,
  // gas (server/gas.mjs): the latest measured day, today's scheduled flows, the official prices; kept like the rest
  gas: async () => (await gasModule()).respond(null, 'measured'),
  'gas-scheduled': async () => (await gasModule()).respond(null, 'scheduled'),
  'gas-prices': async () => (await gasModule()).prices(),
  'gas-storage': async () => (await country('gie')).respond(),   // server/gie.mjs: storage and LNG sites, GIE AGSI+ / ALSI
  ...Object.fromEntries(COUNTRIES.map(cc => [cc, async () => (await country(cc)).respond(null)])),
  ...Object.fromEntries(NA.map(n => ['na-' + n, async () => (await naModule(n)).respond(null, {})])),
}).map(([name, build]) => {
  const feed = { name, build, keep: name === 'fx' ? KEEP_FX : KEEP, file: path.join(STATE, name + '.json'), body: null, at: 0, tried: 0, busy: null };
  try { const s = JSON.parse(readFileSync(feed.file, 'utf8')); if (Date.now() - s.at < feed.keep) Object.assign(feed, { body: s.body, at: s.at }); } catch {}
  return [name, feed];
}));
// `at` is when this reply first appeared: a publisher (or module) that keeps repeating one does not keep it young
function renew(feed) {
  feed.tried = Date.now();
  return feed.busy ||= (async () => {
    const body = JSON.stringify(await feed.build());
    if (body !== feed.body) {
      feed.body = body; feed.at = Date.now();
      try { writeFileSync(feed.file + '.tmp', JSON.stringify({ at: feed.at, body })); renameSync(feed.file + '.tmp', feed.file); } catch (e) { console.warn('cache:', e.message); }
    }
    return body;
  })().finally(() => { feed.busy = null; });
}
const renewBehind = feed => renew(feed).catch(e => console.warn(`${feed.name}:`, e.message));
async function lastGood(feed) {
  if (!feed.body || Date.now() - feed.at >= feed.keep) return renew(feed);
  if (Date.now() - feed.tried > RENEW) renewBehind(feed);
  return feed.body;
}
// Ireland's unit schedule and load forecast, by quarter-hour
const ieSteps = new Map();
function ieStep(t) {
  const q = Math.floor(t / 900000) * 900000, e = ieSteps.get(q);
  if (e && Date.now() - e.at < (q < Date.now() - KEEP ? 36e5 : RENEW)) return e.p;
  const p = IE.step(q).catch(err => { ieSteps.delete(q); throw Object.assign(new Error(err.message), { code: 502 }); });
  ieSteps.set(q, { at: Date.now(), p });
  if (ieSteps.size > 200) ieSteps.delete(ieSteps.keys().next().value);
  return p;
}
// Keep everything warm. The second pass picks up modules that answered with older figures while still fetching.
const warm = () => feeds.forEach(renewBehind);
function tick() {
  refresh(today());
  for (const t of [Date.now(), Date.now() - 900000]) ieStep(t).catch(e => console.warn('SEMO schedule:', e.message));
  warm(); setTimeout(warm, 45000);
}

http.createServer(async (req, res) => {
  const send = (code, body, type, cache = 'no-store') => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': cache }); res.end(body); };
  const json = (body, old) => send(200, body, 'application/json', `public, max-age=${old ? 3600 : 60}`);
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/eirgrid') {
      const date = url.searchParams.get('date') || '', t = Date.parse(date);
      if (!/^\d{4}-\d\d-\d\d$/.test(date) || Number.isNaN(t) || t > Date.now() + 864e5 || t < Date.now() - 8 * 864e5) return send(400, '{"error":"date out of range"}', 'application/json');
      return json(JSON.stringify(await eirgrid(date)), date < today());
    }
    // /api/fr and /api/<cc> for each server/<cc>.mjs (docs/COUNTRY.md); Ireland's SEMO relay at /api/ie and /api/ie-prices;
    // the ECB's exchange rates at /api/fx, which take no time
    const name = /^\/api\/([a-z]{2}|ie-prices)$/.exec(url.pathname)?.[1];
    if (name && (name === 'ie' || feeds.has(name))) {
      const s = url.searchParams.get('t'), t = s == null || s === '' || name === 'ie-prices' || name === 'fx' ? null : +s;
      if (t !== null && (!Number.isFinite(t) || t > Date.now() + 36e5 || t < Date.now() - 8 * 864e5)) return send(400, '{"error":"t out of range"}', 'application/json');
      try {
        const body = name === 'ie' ? JSON.stringify(await ieStep(t ?? Date.now())) : t === null ? await lastGood(feeds.get(name))
          : JSON.stringify(name === 'fr' ? await franceResponse(t) : await (await country(name)).respond(t));
        return json(body, name === 'fx' || (t !== null && t < Date.now() - KEEP));
      } catch (e) { const code = e.code === 502 ? 502 : 500; return send(code, JSON.stringify({ error: e.message }), 'application/json'); }
    }
    // /api/gas-storage: the latest gas day's storage and LNG sites (server/gie.mjs)
    if (url.pathname === '/api/gas-storage') {
      try { return json(await lastGood(feeds.get('gas-storage')), false); }
      catch (e) { return send(e.code === 502 ? 502 : 500, JSON.stringify({ error: e.message }), 'application/json'); }
    }
    // /api/gas?view=measured|scheduled&day=YYYY-MM-DD (no day: the latest) and /api/gas-prices
    if (url.pathname === '/api/gas' || url.pathname === '/api/gas-prices') {
      const view = url.searchParams.get('view') || 'measured', day = url.searchParams.get('day') || null;
      if (!['measured', 'scheduled'].includes(view) || (day && !/^\d{4}-\d\d-\d\d$/.test(day))) return send(400, '{"error":"bad view or day"}', 'application/json');
      try {
        const prices = url.pathname === '/api/gas-prices';
        const body = day && !prices ? JSON.stringify(await (await gasModule()).respond(day, view)) : await lastGood(feeds.get(prices ? 'gas-prices' : view === 'scheduled' ? 'gas-scheduled' : 'gas'));
        return json(body, !!day && day < today());
      } catch (e) { return send(e.code === 502 ? 502 : 500, JSON.stringify({ error: e.message }), 'application/json'); }
    }
    // /api/na/<name>[?t=ms][&other=...]: North America (docs/NA.md). Live, with no parameters, from the kept feed
    const na = /^\/api\/na\/([a-z]{2}|gas)$/.exec(url.pathname)?.[1];
    if (na && NA.includes(na)) {
      const params = Object.fromEntries(url.searchParams), s = params.t; delete params.t;
      const t = s == null || s === '' ? null : +s;
      if (t !== null && (!Number.isFinite(t) || t > Date.now() + 36e5 || t < Date.now() - 8 * 864e5)) return send(400, '{"error":"t out of range"}', 'application/json');
      try {
        const live = t === null && !Object.keys(params).length;
        const body = live ? await lastGood(feeds.get('na-' + na)) : JSON.stringify(await (await naModule(na)).respond(t, params));
        return json(body, t !== null && t < Date.now() - KEEP);
      } catch (e) { const code = e.code === 502 ? 502 : 500; return send(code, JSON.stringify({ error: e.message }), 'application/json'); }
    }
    const f = files.get(url.pathname);
    if (!f) return send(404, 'Not found', 'text/plain');
    sendFile(req, res, f);
  } catch (e) { console.error(e); if (!res.headersSent) send(500, '{"error":"server error"}', 'application/json'); }
}).listen(PORT, '127.0.0.1', () => { console.log(`Map on http://localhost:${PORT}`); tick(); setInterval(tick, 4.5 * 60000); });
