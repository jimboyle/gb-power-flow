// The Netherlands' live figures (docs/COUNTRY.md), served at /api/nl. One zone, _NL.
//
// Load and generation by fuel: ENTSO-E Transparency Platform, items 6.1.A and 16.1.B&C, which TenneT, the transmission
// system operator, publishes there (server/entsoe.mjs; ENTSO-E's terms allow reuse with the source named). By
// quarter-hour, about 45 minutes to an hour behind, with years of history. TenneT's figures there hold little of the
// solar and small wind on the local grids, on either side of the balance, so both are far below national totals.
// Day-ahead prices: RTE's eCO2mix market feed (perimeter NL); no licence stated for it.
// Output per station: ENTSO-E as well (below).
// Not given here: cross-border flows (the neighbours' meters and Elexon's BritNed figure are used by the map) and
// imbalance prices.
import fs from 'node:fs';
import { hasToken, EIC, series, latest, load, generation } from './entsoe.mjs';

const RTE_MARKET = 'https://eco2mix.rte-france.com/curves/getDonneesMarche';
const QH = 900000, H = 3600000, MIN = 60000;

const iso = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';
const num = v => (v !== '' && v != null && Number.isFinite(Number(v)) ? Number(v) : null);
const nap = ms => new Promise(r => setTimeout(r, ms));
const bad = msg => Object.assign(new Error(msg), { code: 502 });
const sum = o => Object.values(o).reduce((s, v) => s + v, 0);

async function getText(url) {   // one retry
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(12000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) { if (i) throw new Error(`${e.message} from ${url.split('?')[0]}`); await nap(1000); }
  }
}

// ---------- load and generation: the latest quarter-hour at or before `asked`, at most three hours before it, that has
// load and as many fuels as the fullest quarter-hour around it (the newest ones can still be filling up). null if none.
async function balance(asked, failed) {
  const base = Math.floor(asked / QH) * QH, from = base - 3 * H;
  try {
    const [demand, gen] = await Promise.all([load(EIC._NL, from, base + QH), generation(EIC._NL, from, base + QH)]);
    const byTime = new Map(demand);
    const times = [...gen.keys()].filter(t => t >= from && t <= base && byTime.has(t)).sort((a, b) => b - a);
    const fuels = t => Object.keys(gen.get(t).gen).length, most = Math.max(0, ...times.map(fuels));
    const t = times.find(x => fuels(x) === most);
    if (t === undefined) return null;
    const g = gen.get(t);
    return {
      t, demand: Math.round(byTime.get(t)), charge: Math.round(g.charge),
      gen: Object.fromEntries(Object.entries(g.gen).map(([f, v]) => [f, Math.max(0, Math.round(v))])),
    };
  } catch (e) { failed.push(e.message); return null; }
}

// ---------- day-ahead prices: 15-minute periods from Amsterdam midnight (the same clock as Paris)
const amsDay = ms => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/Amsterdam' });
function midnight(day) {
  const w = Date.parse(day + 'T00:00:00Z');
  const offset = t => Date.parse(new Date(t).toLocaleString('sv-SE', { timeZone: 'Europe/Amsterdam' }).replace(' ', 'T') + 'Z') - t;
  return w - offset(w - offset(w));
}
const priceDays = new Map();   // day -> { at, p }
function priceDay(day) {
  const e = priceDays.get(day);
  if (e && Date.now() < e.until) return e.p;
  const entry = { until: Infinity };
  const fr = `${day.slice(8)}/${day.slice(5, 7)}/${day.slice(0, 4)}`;
  entry.p = getText(`${RTE_MARKET}?dateDeb=${fr}&dateFin=${fr}&mode=NORM`).then(x => {
    const m = new RegExp(`<donneesMarche date='${day}'>[\\s\\S]*?perimetre='NL'[^>]*>([\\s\\S]*?)</type>`).exec(x), out = [];
    const t0 = midnight(day);
    for (const v of m ? m[1].matchAll(/periode='(\d+)'>([^<]*)</g) : []) if (num(v[2].trim()) !== null) out.push([t0 + QH * +v[1], Number(v[2])]);
    // a day two days past will not change; others, and days not yet published, are asked again after 20 minutes
    entry.until = out.length && day < amsDay(Date.now() - 48 * H) ? Infinity : Date.now() + 20 * MIN;
    return out;
  }, err => { priceDays.delete(day); throw err; });
  priceDays.set(day, entry);
  return entry.p;
}
async function dayAhead(t, failed) {
  const days = new Set(); for (let x = t - 50 * H; x < t + 26 * H; x += 12 * H) days.add(amsDay(x)); days.add(amsDay(t + 26 * H));
  const got = await Promise.all([...days].map(d => priceDay(d).catch(e => { failed.push(e.message); return []; })));
  return got.flat().filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H).sort((a, b) => a[0] - b[0]);
}

// ---------- output per station: ENTSO-E Transparency Platform, 16.1.A (TenneT's own publication; reuse allowed with the source
// named), generating units of 100 MW or more, published a day and a half or so after the event, so only past moments have it. geo.a73
// (scripts/build_nl.mjs) names the station for a unit whose EIC code is not itself a station's id. Not entsoe.units():
// that adds a pumped-storage unit's consumption series to its output.
let places = null;
async function stationOutput(t, failed) {
  const none = { units: {}, unitsAt: null };
  if (!hasToken() || Date.now() - t < 6 * H) return none;
  places ||= (g => ({ ids: new Set(g.units.map(u => u[0])), a73: g.a73 || {} }))(JSON.parse(fs.readFileSync(new URL('../data/geo-nl.json', import.meta.url), 'utf8')));
  const day = Math.floor(t / (24 * H)) * 24 * H, stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const got = series(`documentType=A73&processType=A16&in_Domain=${EIC._NL}&periodStart=${stamp(day)}&periodEnd=${stamp(day + 24 * H)}`, Date.now() - t > 6 * 24 * H ? 6 * H : H);
  let timer, all;
  try {   // a slow reply is left to finish behind: the client keeps it for the next request
    all = await Promise.race([got, new Promise((_, no) => { timer = setTimeout(no, 15000, new Error('ENTSO-E unit output is slow')); })]);
  } catch (e) { failed.push(e.message); got.catch(() => {}); return none; } finally { clearTimeout(timer); }
  const units = {};
  let unitsAt = null;
  for (const s of all) {
    const id = places.a73[s.unit] || s.unit, p = s.in && places.ids.has(id) ? latest(s.points, t) : null;   // no "in" side: consumption
    if (!p || t - p[0] >= s.step) continue;
    units[id] = (units[id] || 0) + Math.max(0, p[1]);
    unitsAt = unitsAt === null ? p[0] : Math.min(unitsAt, p[0]);
  }
  for (const id in units) units[id] = Math.round(units[id]);
  return { units, unitsAt };
}

async function build(asked) {
  stationOutput(asked, []);   // started now, so that a slow ENTSO-E is not waited for twice over
  const failed = [], b = await balance(asked, failed);
  const t = b?.t ?? Math.floor(asked / QH) * QH;
  const priceFailed = [], [prices, stations] = await Promise.all([dayAhead(t, priceFailed), stationOutput(t, failed)]);
  if (!b && !prices.some(r => r[0] <= t && t - r[0] < H)) throw bad(`no Dutch figures in the three hours before ${iso(asked)}${failed.length || priceFailed.length ? ': ' + [...failed, ...priceFailed][0] : ''}`);

  const notes = [];
  if (b) {
    const gap = sum(b.gen) - b.charge - b.demand;
    notes.push("Load and generation are TenneT's figures on the ENTSO-E Transparency Platform. They hold little of the solar and small wind on the local grids, in either, so demand and solar are far below the national totals.");
    notes.push(`These figures do not balance on their own: generation less charging and load is ${gap} MW (${(100 * gap / b.demand).toFixed(1)}% of load). That is net export together with whatever TenneT's figures leave out. The flows shown are the neighbours' meters, and Elexon's for BritNed.`);
  } else {
    notes.push(`No Dutch load or generation for this time: ${failed.length ? 'ENTSO-E could not be read.' : 'ENTSO-E has none.'} Borders and day-ahead prices are still shown.`);
  }
  if (Object.keys(stations.units).length) notes.push('Output per station is metered for units of 100 MW or more (ENTSO-E); smaller ones share what is left by capacity.');

  const demand = b?.demand ?? null, gen = b?.gen ?? null;
  const reply = {
    t, source: 'TenneT via ENTSO-E Transparency Platform, RTE',
    zones: { _NL: { demand, gen, charge: b?.charge ?? 0 } },
    national: { demand, gen, netImport: null, co2: null },
    borders: [],
    prices: prices.length ? { _NL: prices } : {},
    imbalances: {},
    ...stations,
    notes,
  };
  // a reply with a failed request in it is not kept
  return { reply, partial: [...failed, ...priceFailed] };
}

// Past times are kept 6 hours, live and recent ones 4 minutes. A reply with a failed request in it is not kept.
const cache = new Map();
let lastLive = null;
export function respond(t) {
  const now = Date.now(), live = t == null, key = live ? 'live' : Math.floor(t / QH) * QH;
  for (const [k, e] of cache) if (now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (!e) {
    e = { at: now, ttl: !live && key < now - 3 * H ? 6 * H : 4 * MIN, done: false };
    const entry = e, drop = () => { if (cache.get(key) === entry) cache.delete(key); };
    e.p = build(live ? now : t).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('nl:', [...new Set(partial)].join('; ')); drop(); }
      if (live && reply.zones._NL.gen) lastLive = reply;
      return reply;
    }, err => { drop(); throw bad(err.message); });
    cache.set(key, e);
  }
  if (!live || e.done || !lastLive || now - lastLive.t > 3 * H) return e.p;
  // refreshing the live figures: after 4 s, or if it fails, answer with the last good ones
  const last = lastLive;
  let timer;
  return Promise.race([e.p, new Promise(r => { timer = setTimeout(r, 4000, last); })]).catch(() => last).finally(() => clearTimeout(timer));
}
