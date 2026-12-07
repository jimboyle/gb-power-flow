// SMARD, the Federal Network Agency's market data portal: the chart files server/de.mjs and server/lu.mjs read. Licence
// CC BY 4.0, credit "Bundesnetzagentur | SMARD.de" (https://www.smard.de/home/datennutzung). Not a country module itself.
// One file per series, area and week, the week starting Monday 00:00 German time.
import { nap, num } from './util.mjs';

const SMARD = 'https://www.smard.de/app/chart_data';
const H = 3600000, DAY = 864e5;

const berlin = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const offset = t => Date.parse(berlin.format(t).replace(' ', 'T') + 'Z') - Math.floor(t / 60000) * 60000;
function weekStart(t) {
  const local = t + offset(t), monday = Math.floor((local / DAY + 3) / 7) * 7 - 3;   // 1 January 1970 was a Thursday
  const wall = monday * DAY;
  return wall - offset(wall - offset(wall));
}
function weeks(from, to) { const out = []; for (let w = weekStart(from); w <= to; w = weekStart(w + 7 * DAY + 12 * H)) out.push(w); return out; }

async function download(url) {   // one retry; a file that does not exist (not yet written, or before the series began) is empty
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(12000) });
      if (r.status === 404) { await r.arrayBuffer(); return new Map(); }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (!Array.isArray(j.series)) throw new Error('unexpected reply');
      return new Map(j.series.filter(x => num(x[1]) !== null));
    } catch (e) { if (i) throw new Error(`SMARD: ${e.message} for ${url.slice(SMARD.length + 1)}`); await nap(800); }
  }
}

// A reader with its own files: series(id, region, from, to) gives one series between two moments, a Map of quarter-hour
// start -> value. Files are kept 3.5 minutes while their week may still change, 6 hours after; once there are more than
// `keep`, expired ones are dropped. A failure is not kept; concurrent callers share. `parallel`: at most so many requests at once.
export function reader({ keep, parallel }) {
  const files = new Map(), waiting = [];
  let running = 0;
  async function limit(fn) {
    while (running >= parallel) await new Promise(r => waiting.push(r));
    running++;
    try { return await fn(); } finally { running--; waiting.shift()?.(); }
  }
  function file(id, region, week) {
    const url = `${SMARD}/${id}/${region}/${id}_${region}_quarterhour_${week}.json`, now = Date.now();
    let e = files.get(url);
    if (!e || now - e.at >= e.ttl) {
      e = { at: now, ttl: week + 10 * DAY < now ? 6 * H : 3.5 * 60000 };
      const entry = e;
      e.p = (parallel ? limit(() => download(url)) : download(url)).catch(err => { if (files.get(url) === entry) files.delete(url); throw err; });
      files.set(url, e);
      if (files.size > keep) for (const [k, v] of files) if (now - v.at >= v.ttl) files.delete(k);
    }
    return e.p;
  }
  return async function series(id, region, from, to) {
    const parts = await Promise.all(weeks(from, to).map(w => file(id, region, w)));
    const out = new Map();
    for (const m of parts) for (const [t, v] of m) if (t >= from && t <= to) out.set(t, v);
    return out;
  };
}
