// Slovakia's live figures (docs/COUNTRY.md), served at /api/sk. One zone, _SK.
// Source: ENTSO-E Transparency Platform (server/entsoe.mjs), where SEPS (the transmission system operator) and the market
// publish under EU Regulation 543/2013; reuse is allowed with the source named.
//   load (6.1.A), generation by type (16.1.B&C), physical flow on each border (12.1.G), day-ahead price (12.1.D) and
//   output per generating unit (16.1.A).
// Typical lags: load, generation and the Czech, Hungarian and Polish borders 40 to 70 minutes; the Ukrainian border is
// hourly, up to two hours. Output per unit appears the next day. Day-ahead prices for tomorrow appear in the early
// afternoon. No imbalance price: ENTSO-E sends it (17.1.G) as a zip file, which the shared client does not read.
// ENTSO-E has years of history, so past times work.
import fs from 'node:fs';
import { EIC, load, generation, flow, dayAhead, series } from './entsoe.mjs';

const QH = 900000, H = 3600000, MIN = 60000, DAY = 24 * H;
const NEIGHBOURS = { CZ: EIC._CZ, PL: EIC._PL, HU: EIC._HU, UA: EIC.UA };

const bad = msg => Object.assign(new Error(msg), { code: 502 });
const iso = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
const sum = a => a.reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);

// the value of the period (quarter-hour or hour) that contains t, or undefined
function covering(points, t) {
  let i = points.length - 1;
  while (i >= 0 && points[i][0] > t) i--;
  if (i < 0) return undefined;
  const near = points[i - 1] || points[i + 1], step = near ? Math.min(H, Math.abs(points[i][0] - near[0])) : H;
  return t - points[i][0] < step ? points[i][1] : undefined;
}

// ---------- output per generating unit (16.1.A). Read through series() rather than the client's units(), which mixes a
// pumped set's consumption into its output. A station is given only when every unit of it has a figure.
let geo = null;
async function metered(t) {
  geo ||= JSON.parse(fs.readFileSync(new URL('../data/geo-sk.json', import.meta.url), 'utf8'));
  const days = new Set([Math.floor((t - 3 * H) / DAY) * DAY, Math.floor(t / DAY) * DAY]);
  const docs = await Promise.all([...days].map(d => series(`documentType=A73&processType=A16&in_Domain=${EIC._SK}&periodStart=${stamp(d)}&periodEnd=${stamp(d + DAY)}`, d + 6 * DAY < Date.now() ? 6 * H : 30 * MIN)));
  const got = new Map();   // unit -> its latest [time, MW] in the three hours up to t
  for (const s of docs.flat()) {
    if (!s.unit || (!s.in && s.out)) continue;
    for (const [at, v] of s.points) if (at <= t && at >= t - 3 * H && !(got.get(s.unit)?.[0] > at)) got.set(s.unit, [at, v]);
  }
  if (!got.size) return { units: {}, unitsAt: null };
  const newest = Math.max(...[...got.values()].map(p => p[0])), stations = new Map(), units = {};
  // a station's units: those geo.entsoe lists for it, otherwise the one that has the station's own code
  for (const [unit, id] of Object.entries(geo.entsoe || {})) (stations.get(id) || stations.set(id, []).get(id)).push(unit);
  for (const u of geo.units) if (!stations.has(u[0])) stations.set(u[0], [u[0]]);
  for (const [id, list] of stations) if (list.every(u => got.get(u)?.[0] > newest - H)) units[id] = Math.round(sum(list.map(u => got.get(u)[1])) * 10) / 10;
  return Object.keys(units).length ? { units, unitsAt: newest } : { units: {}, unitsAt: null };
}

async function build(asked) {
  const base = Math.floor(asked / QH) * QH, from = base - 4 * H, to = base + QH;
  const names = Object.keys(NEIGHBOURS);
  const [loads, made, ...flows] = await Promise.all([
    load(EIC._SK, from, to), generation(EIC._SK, from, to),
    ...names.flatMap(n => [flow(NEIGHBOURS[n], EIC._SK, from, to), flow(EIC._SK, NEIGHBOURS[n], from, to)]),
  ]);
  const flowsAt = k => names.map((n, i) => { const into = covering(flows[2 * i], k), out = covering(flows[2 * i + 1], k); return into === undefined || out === undefined ? null : [n, Math.round(into - out)]; });
  // a quarter-hour whose generation lacks some of the fuels the others have is still being published
  const fuels = Math.max(0, ...[...made.values()].map(g => Object.keys(g.gen).length));
  const whole = k => made.has(k) && Object.keys(made.get(k).gen).length === fuels;
  // the latest quarter-hour with load and all four borders; one that has generation too is preferred
  const usable = [];
  for (let k = base; k >= base - 3 * H; k -= QH) if (covering(loads, k) !== undefined && flowsAt(k).every(Boolean)) usable.push(k);
  const t = usable.find(whole) ?? usable[0];
  if (t === undefined) throw bad('no ENTSO-E load and border flows for Slovakia in the three hours before ' + iso(asked));

  const demand = Math.round(covering(loads, t));
  let gen = null, charge = 0;
  if (whole(t)) {
    const g = made.get(t);
    gen = Object.fromEntries(Object.entries(g.gen).map(([f, v]) => [f, Math.max(0, Math.round(v))]));
    charge = Math.round(g.charge);
  }
  const borders = flowsAt(t).map(([to_, mw]) => ({ zone: '_SK', to: to_, mw, kind: 'metered' }));
  const netImport = sum(borders.map(b => b.mw));

  const failed = [];
  const optional = (p, empty) => p.catch(e => { failed.push(e.message); return empty; });
  const [price, station] = await Promise.all([optional(dayAhead(EIC._SK, t - 50 * H, t + 26 * H).then(r => r.filter(p => p[0] >= t - 50 * H && p[0] <= t + 26 * H)), []), optional(metered(t), { units: {}, unitsAt: null })]);

  const notes = [];
  if (gen) {
    const gap = sum(Object.values(gen)) - charge - demand + netImport;
    if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: generation less pumping plus imports, less load, is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of load). Recent figures may still be revised.`);
  } else notes.push('No complete generation by type on ENTSO-E for this time.');
  notes.push('No imbalance price is shown for Slovakia.');

  const reply = {
    t, source: 'SEPS via ENTSO-E Transparency Platform',
    zones: { _SK: { demand, gen, charge } },
    national: { demand, gen, netImport, co2: null },
    borders,
    prices: price.length ? { _SK: price } : {},
    imbalances: {},
    ...station,
    notes,
  };
  return { reply, partial: failed };
}

// Past times are kept 6 hours, live and recent ones 4 minutes. A reply with any failed request in it is not kept.
const cache = new Map();
let lastLive = null;
export function respond(t) {
  const now = Date.now(), live = t == null, key = live ? 'live' : Math.floor(t / QH) * QH;
  for (const [k, e] of cache) if (e.done && now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (!e) {
    e = { at: now, ttl: !live && key < now - 6 * H ? 6 * H : 4 * 60000, done: false };
    const entry = e, drop = () => { if (cache.get(key) === entry) cache.delete(key); };
    e.p = build(live ? now : t).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('sk:', [...new Set(partial)].join('; ')); drop(); }
      if (live) lastLive = reply;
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
