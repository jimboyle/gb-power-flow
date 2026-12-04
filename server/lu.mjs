// Luxembourg's live figures (docs/COUNTRY.md), served at /api/lu. One zone, _LU.
// Source: SMARD, the German Federal Network Agency's market data portal, which also carries Luxembourg (the Creos grid).
// Licence CC BY 4.0, credit "Bundesnetzagentur | SMARD.de" (https://www.smard.de/home/datennutzung). SMARD says the
// licensing of its wholesale prices is under legal review.
//   Luxembourg, 15 minutes   physical flows to Germany and Belgium (~20 min behind), generation by fuel (~1.5 h),
//                            load (~2 h)
//   DE-LU, 15 minutes        day-ahead price, the bidding zone Luxembourg belongs to
//   Germany, 15 minutes      imbalance price reBAP: Creos' terms for balance responsible parties (January 2026, published
//                            by the regulator ILR, art. 9) apply it in Luxembourg
//   Vianden, per unit        output per quarter-hour, published two to five days late
// SMARD's whole history is there, so past times work.
// Not in these figures (Creos, Scenario Report 2040): the Vianden pumped-storage plant, which is connected to the German
// grid, and the industrial Sotel grid with its own infeeds from France and Belgium.
import fs from 'node:fs';

const SMARD = 'https://www.smard.de/app/chart_data';
const QH = 900000, H = 3600000, DAY = 864e5;

// SMARD series numbers. Energy per quarter-hour in MWh: × 4 gives average MW.
const LOAD = 410, DAY_AHEAD = 4169, REBAP = 4382;
const GEN = { 4067: 'Wind', 4068: 'Solar', 4066: 'Biomass', 1226: 'Hydro', 4071: 'Gas', 1227: 'Other' };   // 1227: other conventional
const FLOWS = { DE: [4859, 4911], _BE: [4972, 4974] };   // [export, import]; SMARD gives exports as positive, imports as negative

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const sum = a => a.reduce((s, v) => s + v, 0);
const iso = t => new Date(t).toISOString().slice(0, 16) + 'Z';
const bad = msg => Object.assign(new Error(msg), { code: 502 });
const nap = ms => new Promise(r => setTimeout(r, ms));

// ---------- SMARD's files: one per series, area and week, the week starting Monday 00:00 German time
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
// Files are kept 3.5 minutes while their week may still change, 6 hours after. A failure is not kept; concurrent callers share.
const files = new Map();
function file(id, region, week) {
  const url = `${SMARD}/${id}/${region}/${id}_${region}_quarterhour_${week}.json`, now = Date.now();
  let e = files.get(url);
  if (!e || now - e.at >= e.ttl) {
    e = { at: now, ttl: week + 10 * DAY < now ? 6 * H : 3.5 * 60000 };
    const entry = e;
    e.p = download(url).catch(err => { if (files.get(url) === entry) files.delete(url); throw err; });
    files.set(url, e);
    if (files.size > 400) for (const [k, v] of files) if (now - v.at >= v.ttl) files.delete(k);
  }
  return e.p;
}
// one series between two moments: Map of quarter-hour start -> value
async function series(id, region, from, to) {
  const parts = await Promise.all(weeks(from, to).map(w => file(id, region, w)));
  const out = new Map();
  for (const m of parts) for (const [t, v] of m) if (t >= from && t <= to) out.set(t, v);
  return out;
}

// ---------- output per Vianden unit, MW (SMARD publishes it days late, so only older moments have it)
let feeds = null;
async function metered(t, failed) {
  feeds ||= JSON.parse(fs.readFileSync(new URL('../data/geo-lu.json', import.meta.url), 'utf8')).feeds || {};
  const units = {};
  await Promise.all(Object.entries(feeds).map(async ([id, [feed, region]]) => {
    try { const v = (await series(feed, region, t, t)).get(t); if (v !== undefined) units[id] = Math.round(v * 40) / 10; }
    catch (e) { failed.push(e.message); }
  }));
  return units;
}

async function build(asked) {
  const failed = [], base = Math.floor(asked / QH) * QH, from = base - 3 * H;
  const lu = id => series(id, 'LU', from, base);
  const optional = p => p.catch(e => { failed.push(e.message); return new Map(); });
  // a failed load or flow series stops the reply; a failed generation series only leaves generation out
  const [load, flows, gens] = await Promise.all([
    lu(LOAD),
    Promise.all(Object.entries(FLOWS).map(async ([to, ids]) => [to, await Promise.all(ids.map(lu))])),
    Promise.all(Object.entries(GEN).map(async ([id, fuel]) => [fuel, await optional(lu(+id))])),
  ]);
  const times = []; for (let q = base; q >= from; q -= QH) times.push(q);
  const core = [load, ...flows.flatMap(f => f[1])], all = [...core, ...gens.map(g => g[1])];
  // the newest quarter-hour with everything; failing that, the newest with load and border flows
  const t = times.find(q => all.every(m => m.has(q))) ?? times.find(q => core.every(m => m.has(q)));
  if (t === undefined) throw bad(`SMARD has no load and border flows for Luxembourg in the three hours before ${iso(asked)}`);

  const demand = Math.round(load.get(t) * 4);
  const borders = flows.map(([to, [out, in_]]) => ({ zone: '_LU', to, mw: Math.round(-(out.get(t) + in_.get(t)) * 4) || 0, kind: 'metered' }));
  const netImport = sum(borders.map(b => b.mw));
  const missing = gens.filter(g => !g[1].has(t)).map(g => g[0]);
  const gen = missing.length ? null : Object.fromEntries(gens.map(([fuel, m]) => [fuel, Math.round(Math.max(0, m.get(t)) * 4)]));

  const [da, imb, units] = await Promise.all([
    optional(series(DAY_AHEAD, 'DE-LU', t - 50 * H, t + 26 * H)),
    optional(series(REBAP, 'DE', t - 50 * H, t)),
    t < Date.now() - 2 * DAY ? metered(t, failed) : {},
  ]);
  const rows = (m, f) => [...m].sort((a, b) => a[0] - b[0]).map(f);
  const prices = rows(da, ([s, p]) => [s, p]), imbalances = rows(imb, ([s, p]) => [s, p, p]);   // one imbalance price, long or short

  const notes = [
    "Figures are for the Creos public grid. The industrial Sotel grid, with its own infeeds from France and Belgium, is not in them, and no flow between France and Luxembourg is published.",
    "The Vianden pumped-storage plant stands in Luxembourg but is connected to the German grid: its output and pumping are in Germany's figures (Amprion), not here.",
  ];
  if (!gen) notes.push(`SMARD has not published generation by fuel (${missing.join(', ')} missing) for this time.`);
  else {
    const gap = sum(Object.values(gen)) - demand + netImport;
    if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: generation − demand + net import is ${gap >= 0 ? '+' : '−'}${Math.abs(gap)} MW (${(100 * gap / demand).toFixed(1)}% of demand).`);
    notes.push("Output per station is an estimate: the national total by fuel shared by installed capacity (Creos' Leneda register); stations are placed at the centre of their commune.");
  }
  const n = Object.keys(units).length;
  if (n) notes.push(`SMARD's metered output of ${n} Vianden units for this time totals ${Math.round(sum(Object.values(units)))} MW (counted in Germany).`);
  notes.push("Day-ahead price: the Germany–Luxembourg bidding zone. Imbalance price: the German reBAP, which Creos applies in Luxembourg, as SMARD shows it now.");

  const reply = {
    t, source: 'Bundesnetzagentur | SMARD.de (CC BY 4.0)',
    zones: { _LU: { demand, gen, charge: 0 } },
    national: { demand, gen, netImport, co2: null },
    borders,
    prices: prices.length ? { _LU: prices } : {},
    imbalances: imbalances.length ? { _LU: imbalances } : {},
    units, unitsAt: n ? t : null, notes,
  };
  return { reply, partial: failed };
}

// ---------- the reply cache. Past times are kept 6 hours, live and recent ones 4 minutes; a reply with any failed request
// in it is not kept. A live refresh that takes more than 4 s, or fails, is answered with the last good live reply.
const cache = new Map();
let lastLive = null;
export function respond(t) {
  const now = Date.now(), live = t == null, key = live ? 'live' : Math.floor(t / QH) * QH;
  for (const [k, e] of cache) if (e.done && now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (!e) {
    e = { at: now, ttl: !live && key < now - 3 * H ? 6 * H : 4 * 60000, done: false };
    const entry = e, drop = () => { if (cache.get(key) === entry) cache.delete(key); };
    e.p = build(live ? now : t).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('lu:', partial.length, 'failed request(s), e.g.', partial[0]); drop(); }
      if (live) lastLive = reply;
      return reply;
    }, err => { drop(); console.warn('lu:', err.message); throw bad(err.message); });
    cache.set(key, e);
  }
  if (!live || e.done || !lastLive || now - lastLive.t > 3 * H) return e.p;
  const last = lastLive;
  let timer;
  return Promise.race([e.p, new Promise(r => { timer = setTimeout(r, 4000, last); })]).catch(() => last).finally(() => clearTimeout(timer));
}
