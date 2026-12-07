// Slovakia's live figures (docs/COUNTRY.md), served at /api/sk. One zone, _SK.
// Source: ENTSO-E Transparency Platform (server/entsoe.mjs), where SEPS (the transmission system operator) and the market
// publish under EU Regulation 543/2013; reuse is allowed with the source named.
//   load (6.1.A), generation by type (16.1.B&C), physical flow on each border (12.1.G), day-ahead price (12.1.D) and
//   output per generating unit (16.1.A).
// Typical lags: load, generation and the Czech, Hungarian and Polish borders 40 to 70 minutes; the Ukrainian border is
// hourly, up to two hours. Output per unit appears the next day. Day-ahead prices for tomorrow appear in the early
// afternoon. No imbalance price: ENTSO-E sends it (17.1.G) as a zip file, which the shared client does not read.
// ENTSO-E has years of history, so past times work.
import { EIC, load, generation, flow, dayAhead, stationsMetered } from './entsoe.mjs';
import { bad, sum, isoMin as iso, covering } from './util.mjs';

const QH = 900000, H = 3600000, MIN = 60000, DAY = 24 * H;
const NEIGHBOURS = { CZ: EIC._CZ, PL: EIC._PL, HU: EIC._HU, UA: EIC.UA };

// ---------- output per generating unit (ENTSO-E 16.1.A), by station: entsoe.stationsMetered()
const metered = t => stationsMetered('sk', EIC._SK, t);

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
