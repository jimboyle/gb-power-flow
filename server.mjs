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

http.createServer(async (req, res) => {
  const send = (code, body, type) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/eirgrid') {
      const date = url.searchParams.get('date') || '', t = Date.parse(date);
      if (!/^\d{4}-\d\d-\d\d$/.test(date) || Number.isNaN(t) || t > Date.now() + 864e5 || t < Date.now() - 8 * 864e5) return send(400, '{"error":"date out of range"}', 'application/json');
      return send(200, JSON.stringify(await eirgrid(date)), 'application/json');
    }
    const f = FILES[url.pathname];
    if (!f) return send(404, 'Not found', 'text/plain');
    send(200, await readFile(path.join(ROOT, f[0])), f[1]);
  } catch (e) { console.error(e); if (!res.headersSent) send(500, '{"error":"server error"}', 'application/json'); }
}).listen(PORT, '127.0.0.1', () => { console.log(`Map on http://localhost:${PORT}`); refresh(today()); });
