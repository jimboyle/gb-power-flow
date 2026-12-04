// node server.mjs   -> http://localhost:5190     (no dependencies; Node 18+)
// Serves the page and relays EirGrid's dashboard feed, which sends no CORS headers, so a browser can't read it directly.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url)), PORT = Number(process.env.PORT) || 5190;
const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/data/pop.json': ['data/pop.json', 'application/json'], '/preview.png': ['preview.png', 'image/png'],
  '/LICENSE': ['LICENSE', 'text/plain; charset=utf-8'] };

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
  else if (Date.now() - day.at > ttl) { const p = refresh(date); await Promise.race([p, sleep(4000)]); }   // otherwise last good figures, refreshed behind
  const v = days.get(date);
  return { date, fetchedAt: v.at || null, ...v.data };
}

// --- France: RTE (ODRÉ open data) + Nord Pool day-ahead prices ---
const REGIONS12 = ['11', '24', '27', '28', '32', '44', '52', '53', '75', '76', '84', '93'];
const REG_FIELDS = { consommation: 'demand', nucleaire: 'nuclear', thermique: 'thermal', eolien: 'wind', solaire: 'solar', hydraulique: 'hydro', bioenergies: 'bio', pompage: 'pumping', stockage_batterie: 'battCharge', destockage_batterie: 'battDischarge', ech_physiques: 'exchange' };
const NAT_FIELDS = { consommation: 'demand', nucleaire: 'nuclear', gaz: 'gas', fioul: 'oil', charbon: 'coal', eolien: 'wind', eolien_offshore: 'windOffshore', solaire: 'solar', hydraulique: 'hydro', pompage: 'pumping', bioenergies: 'bio', stockage_batterie: 'battCharge', destockage_batterie: 'battDischarge', ech_physiques: 'exchange', taux_co2: 'co2' };
const NAT_BORDERS = { GB: 'ech_comm_angleterre', ES: 'ech_comm_espagne', IT: 'ech_comm_italie', CH: 'ech_comm_suisse', DE_BE: 'ech_comm_allemagne_belgique' };
const ODR = 'https://odre.opendatasoft.com/api/explore/v2.1/catalog/datasets/';
const NP_URL = d => `https://dataportal-api.nordpoolgroup.com/api/DayAheadPrices?date=${d}&market=DayAhead&deliveryArea=FR&currency=EUR`;
const num = v => (typeof v == 'number' && Number.isFinite(v)) ? v : null;
const iso = t => new Date(t).toISOString().slice(0, 19) + 'Z';
const parisDay = ms => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });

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

  // prices: Paris dates from 2 days before to 1 day after the chosen quarter-hour
  const startMs = chosenMs - 50 * 36e5, endMs = chosenMs + 26 * 36e5;
  const priceDates = []; for (let d = -2; d <= 1; d++) priceDates.push(parisDay(chosenMs + d * 864e5));
  const priceEntries = await Promise.all(priceDates.map(d => npDate(d).then(x => x || [])));
  const prices = priceEntries.flat().filter(([ms]) => ms >= startMs && ms <= endMs).sort((a, b) => a[0] - b[0]);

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
  return { t: chosenMs, regions, national, prices };
}

function npDate(date) {   // cache a Paris date: forever if older than yesterday, else 30 min; 10 min if empty/failed
  const e = npDates.get(date);
  if (e && (e.forever || Date.now() - e.at < e.ttl)) return e.p;
  const p = npFetch(date).catch(() => null);
  npDates.set(date, { at: Date.now(), forever: false, ttl: 10 * 60000, p });
  p.then(rows => { if (rows) npDates.set(date, { at: Date.now(), forever: date < parisDay(Date.now() - 864e5), ttl: 30 * 60000, p }); });
  return p;
}
async function npFetch(date) {
  const r = await fetch(NP_URL(date), { headers: { 'User-Agent': 'Mozilla/5.0 (power-flow map)' }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) return null;
  const entries = (await r.json())?.multiAreaEntries || [];
  const out = [];
  for (const e of entries) { const v = e.entryPerArea?.FR; if (v != null) out.push([Date.parse(e.deliveryStart), v]); }
  return out.length ? out : null;
}

const frCache = new Map(), npDates = new Map();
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

http.createServer(async (req, res) => {
  const send = (code, body, type) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/eirgrid') {
      const date = url.searchParams.get('date') || '', t = Date.parse(date);
      if (!/^\d{4}-\d\d-\d\d$/.test(date) || Number.isNaN(t) || t > Date.now() + 864e5 || t < Date.now() - 8 * 864e5) return send(400, '{"error":"date out of range"}', 'application/json');
      return send(200, JSON.stringify(await eirgrid(date)), 'application/json');
    }
    if (url.pathname === '/api/fr') {
      const s = url.searchParams.get('t'), t = s == null || s === '' ? null : +s;
      if (t !== null && (!Number.isFinite(t) || t > Date.now() + 36e5 || t < Date.now() - 8 * 864e5)) return send(400, '{"error":"t out of range"}', 'application/json');
      try { return send(200, JSON.stringify(await franceResponse(t)), 'application/json'); }
      catch (e) { const code = e.code === 502 ? 502 : 500; return send(code, JSON.stringify({ error: e.message }), 'application/json'); }
    }
    const f = FILES[url.pathname];
    if (!f) return send(404, 'Not found', 'text/plain');
    send(200, await readFile(path.join(ROOT, f[0])), f[1]);
  } catch (e) { console.error(e); if (!res.headersSent) send(500, '{"error":"server error"}', 'application/json'); }
}).listen(PORT, '127.0.0.1', () => { console.log(`Map on http://localhost:${PORT}`); refresh(today()); franceResponse(null).catch(e => console.warn('France:', e.message)); });
