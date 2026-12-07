// Malta's figures (docs/COUNTRY.md), served at /api/mt. One zone, _MT. The cable to Sicily only: demand and gen are null.
// Source: ENTSO-E Transparency Platform, physical flow (12.1.G) between Malta and Sicily, quarter-hours, under an hour
// behind (EU Regulation 543/2013; reuse allowed with the source named), through server/entsoe.mjs.
// ENTSO-E has no Maltese load, generation, unit output or price, and no live publication of them was found from
// Enemalta, Interconnect Malta or the Regulator for Energy and Water Services (December 2026); the regulator's and the
// statistics office's figures are yearly.
import { hasToken, EIC, flow } from './entsoe.mjs';

const MALTA = '10Y1001A1001A93C';
const QH = 900000, H = 3600000;

const bad = msg => Object.assign(new Error(msg), { code: 502 });
const iso = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

async function build(asked) {
  if (!hasToken()) throw bad('Malta publishes no demand or generation, and without an ENTSO-E token there is no cable flow either');
  const base = Math.floor(asked / QH) * QH;
  const [into, out] = await Promise.all([flow(EIC._ITSICI, MALTA, base - 3 * H, base + H), flow(MALTA, EIC._ITSICI, base - 3 * H, base + H)]);
  const i = new Map(into), o = new Map(out);
  const t = [...i.keys()].filter(k => o.has(k) && k <= base && k >= base - 3 * H).sort((a, b) => b - a)[0];
  if (t === undefined) throw bad(`Malta publishes no demand or generation, and ENTSO-E has no flow on the cable to Sicily in the three hours before ${iso(asked)}`);
  return {
    t, source: 'ENTSO-E Transparency Platform',
    zones: { _MT: { demand: null, gen: null, charge: 0 } },
    national: null,
    borders: [{ zone: '_MT', to: '_ITSICI', mw: Math.round(i.get(t) - o.get(t)), kind: 'metered' }],
    prices: {}, imbalances: {},
    units: {}, unitsAt: null,
    notes: ['Malta publishes no live demand or generation, so only the metered flow on the cable to Sicily is shown.'],
  };
}

// Past times are kept 6 hours, live and recent ones 4 minutes. A failure is never kept.
const cache = new Map();
let lastLive = null;
export function respond(t) {
  const now = Date.now(), live = t == null, key = live ? 'live' : Math.floor(t / QH) * QH;
  for (const [k, e] of cache) if (e.done && now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (!e) {
    e = { at: now, ttl: !live && key < now - 36 * H ? 6 * H : 4 * 60000, done: false };
    const entry = e;
    e.p = build(live ? now : t).then(reply => { entry.done = true; if (live) lastLive = reply; return reply; },
      err => { if (cache.get(key) === entry) cache.delete(key); throw bad(err.message); });
    cache.set(key, e);
  }
  if (!live || e.done || !lastLive || now - lastLive.t > 3 * H) return e.p;
  // refreshing the live figures: after 4 s, or if it fails, answer with the last good ones
  const last = lastLive;
  let timer;
  return Promise.race([e.p, new Promise(r => { timer = setTimeout(r, 4000, last); })]).catch(() => last).finally(() => clearTimeout(timer));
}
