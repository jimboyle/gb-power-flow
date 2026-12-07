// Croatia's figures, live and past (docs/COUNTRY.md), served at /api/hr. One zone, _HR.
// Sources
//   ENTSO-E Transparency Platform, through server/entsoe.mjs (HOPS's own publication under EU Regulation 543/2013; reuse
//     allowed with the source named): load (6.1.A), generation by type (16.1.B&C), physical flows with Slovenia, Hungary and
//     Bosnia and Herzegovina (12.1.G), day-ahead price (12.1.D).
//   HOPS, the Croatian transmission system operator, the feed behind the figures on its home page
//     (hops.hr/Home/PowerExchange), for two border flows only, live only: Serbia, which ENTSO-E does not carry, and Bosnia
//     and Herzegovina, which ENTSO-E carries by the hour and about two hours late. No licence is stated for the feed, HOPS's
//     publications carry "all rights reserved" and we have no permission: ask HOPS before relying on these two figures.
//
// Observed lags (December 2026): load about 20 minutes, flows with Slovenia and Hungary about 25, generation by type about
// 50 (its newest quarter-hour arrives part filled and is skipped), Bosnia about 2 hours, HOPS's feed about 1 minute.
// No per-station output: ENTSO-E has none for Croatia (16.1.A). No imbalance prices: HROTE publishes reference prices
// monthly, weeks after the month ends.
//
// The HOPS feed is relayed by this server: it sends no CORS header, so a browser page cannot read it. HOPS's web firewall
// rejects some HTTPS requests with an HTML "Request Rejected" page, so HTTPS is tried first and plain HTTP, which has no
// protection against tampering on the way, only if that fails.

import { dayAhead, load, generation, flow, latest, EIC } from './entsoe.mjs';

const FEED = '://hops.hr/Home/PowerExchange';
const HOPS_NAMES = { BA: 'Bosna i Hercegovina', RS: 'Srbija i Crna Gora' };
const MIN = 60000, QH = 15 * MIN, H = 60 * MIN, DAY = 24 * H;

const sum = a => a.reduce((s, v) => s + v, 0);
const bad = msg => Object.assign(new Error(msg), { code: 502 });
const clock = ms => new Date(ms).toISOString().slice(11, 16) + ' UTC';
const iso = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ENTSO-E can take over 10 s: the price is not worth holding a reply past 18 s for
function soon(p) {
  let timer;
  return Promise.race([p, new Promise((_, no) => { timer = setTimeout(no, 18000, new Error('ENTSO-E took over 18 s')); })]).finally(() => clearTimeout(timer));
}

// ---------- HOPS: the two border flows, MW into Croatia
async function feed() {   // HTTPS, then HTTP
  const why = [];
  for (const scheme of ['https', 'http']) {
    try {
      const r = await fetch(scheme + FEED, { headers: { 'User-Agent': 'power-flow map', Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const text = await r.text();
      if (!text.startsWith('{')) throw new Error(/Request Rejected/.test(text) ? 'request rejected by the firewall' : 'not a data reply');
      return { scheme, data: JSON.parse(text) };
    } catch (e) { why.push(`${scheme}: ${e.message}`); }
  }
  throw new Error('HOPS feed: ' + why.join('; '));
}

// "2026-12-04 21:49:24" in Zagreb clock time -> epoch ms. In the repeated autumn hour the later reading that is not in the
// future is taken.
const zagreb = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Zagreb', dateStyle: 'short', timeStyle: 'medium' });
export function zagrebTime(s, now = Date.now()) {
  const wall = Date.parse(String(s).replace(' ', 'T') + 'Z');
  const fits = [2, 1].map(h => wall - h * H).filter(t => zagreb.format(t) === s);
  return fits.filter(t => t <= now + 5 * MIN).at(-1) ?? fits[0] ?? NaN;
}

// The feed holds only the present, and ENTSO-E's figures are up to an hour older. Readings seen in the last three hours are
// kept, and the one nearest the reply's time is used.
let readings = [];
async function hops() {
  const { scheme, data } = await feed(), now = Date.now(), at = zagrebTime(data?.updateTime, now);
  if (!Number.isFinite(at) || !Array.isArray(data.resources)) throw new Error('HOPS feed: unexpected reply');
  if (now - at > 3 * H || at - now > 10 * MIN) throw new Error(`HOPS feed is not current (its time is ${data.updateTime})`);
  const mw = {};
  for (const [to, name] of Object.entries(HOPS_NAMES)) {
    const v = data.resources.find(r => r.sourceName === name)?.value;
    if (!Number.isFinite(v)) throw new Error(`HOPS feed has no "${name}"`);
    mw[to] = Math.round(v);
  }
  const reading = { at, mw, scheme };
  readings = [...readings.filter(r => now - r.at < 3 * H && r.at !== at), reading];
  return reading;
}

// ---------- ENTSO-E. Whole UTC days are asked for, so that nearby times share the client's cached documents.
const days = asked => [Math.floor((asked - 3 * H) / DAY) * DAY, Math.floor(asked / DAY) * DAY + DAY];
// physical flow with a neighbour as [[t, MW into Croatia]]
async function into(code, from, to) {
  const [inward, outward] = await Promise.all([flow(code, EIC._HR, from, to), flow(EIC._HR, code, from, to)]);
  const m = new Map(inward);
  for (const [t, v] of outward) m.set(t, (m.get(t) || 0) - v);
  return [...m].sort((a, b) => a[0] - b[0]);
}

async function build(asked, live) {
  const [from, to] = days(asked), failed = [];
  const optional = p => p.catch(e => { failed.push(e.message); return null; });
  // started now so that it runs beside the rest; the live reply takes the HOPS reading nearest its own time further down
  const pricing = optional(soon(dayAhead(EIC._HR, asked - 53 * H, asked + 26 * H)));
  const first = live ? optional(hops()) : Promise.resolve(null);
  const [loads, gens, si, hu] = await Promise.all([load(EIC._HR, from, to), generation(EIC._HR, from, to),
    into(EIC._SI, from, to), into(EIC._HU, from, to)]);
  // ENTSO-E's Bosnian flow is only needed without HOPS's: fewer requests keep a cold start short
  const ba = (await first) ? [] : await into(EIC.BA, from, to);
  const demandAt = new Map(loads), siAt = new Map(si), huAt = new Map(hu);
  const hourly = t => { const p = latest(ba, t); return p && t - p[0] < H ? p[1] : null; };
  // The newest quarter-hours that have load, generation and the two flows. ENTSO-E's newest generation row often holds only
  // part of the plants: a row that has lost a fuel it had an hour before, or is far from balancing, is passed over.
  let t = Math.floor(asked / QH) * QH;
  const whole = q => {
    const d = demandAt.get(q), g = gens.get(q), before = gens.get(q - H);
    if (!(d > 0) || !g || !siAt.has(q) || !huAt.has(q)) return false;
    if (before && Object.keys(before.gen).some(f => !(f in g.gen))) return false;
    // (without the Bosnian and Serbian flows live, which are small beside 30% of load)
    return Math.abs(sum(Object.values(g.gen)) - g.charge - d + siAt.get(q) + huAt.get(q) + (hourly(q) ?? 0)) <= 0.3 * d;
  };
  while (t >= asked - 3 * H && !whole(t)) t -= QH;
  if (t < asked - 3 * H) throw bad('ENTSO-E has no complete Croatian figures in the three hours before ' + iso(asked));

  const row = gens.get(t), demand = Math.round(demandAt.get(t)), charge = Math.round(row.charge);
  const gen = Object.fromEntries(Object.entries(row.gen).map(([f, v]) => [f, Math.max(0, Math.round(v))]));
  const priceRows = await pricing;
  const got = await first;
  const own = got && readings.reduce((best, r) => (Math.abs(r.at - t) < Math.abs(best.at - t) ? r : best), got);

  const border = (to, mw) => ({ zone: '_HR', to, mw: Math.round(mw), kind: 'metered' });
  const borders = [border('SI', siAt.get(t)), border('HU', huAt.get(t))];
  const notes = [
    'Load, generation by type and the flows with Slovenia and Hungary are HOPS\'s publication on the ENTSO-E Transparency Platform.',
    "The Krško nuclear plant is in Slovenia: Croatia's half of its output arrives over the border and is counted as import, not as Croatian production.",
    'ENTSO-E has no per-station output for Croatia: stations share the totals by capacity.',
  ];
  if (own) {
    borders.push(border('BA', own.mw.BA), border('RS', own.mw.RS));
    notes.push(`The flows with Bosnia and Herzegovina and with Serbia are HOPS's live feed at ${clock(own.at)}: ENTSO-E has the Bosnian one about two hours late and the Serbian one not at all. HOPS labels the latter "Serbia and Montenegro"; it is shown as Serbia's.`);
    if (own.scheme === 'http') notes.push("HOPS's feed came over plain HTTP because its HTTPS request failed, so it was not protected against tampering on the way.");
  } else {
    const p = latest(ba, t);
    if (p && t - p[0] <= 3 * H) {
      borders.push(border('BA', p[1]));
      notes.push(`The flow with Bosnia and Herzegovina is ENTSO-E's hourly figure from ${clock(p[0])}.`);
    }
    notes.push('ENTSO-E has no flow for the border with Serbia, so none is shown and no net import is given.');
  }
  const netImport = borders.length === 4 ? sum(borders.map(b => b.mw)) : null;
  const gap = sum(Object.values(gen)) - charge - demand + sum(borders.map(b => b.mw));
  if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: production less storage and load plus the flows shown is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of demand).`);

  const prices = (priceRows || []).filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H);
  if (!prices.length) notes.push('No day-ahead price from ENTSO-E for this time.');
  const reply = {
    t, source: own ? 'ENTSO-E Transparency Platform (HOPS); HOPS' : 'ENTSO-E Transparency Platform (HOPS)',
    zones: { _HR: { demand, gen, charge } },
    national: { demand, gen, netImport, co2: null },
    borders, prices: prices.length ? { _HR: prices } : {}, imbalances: {}, units: {}, unitsAt: null, notes,
  };
  return { reply, partial: failed };
}

// ---------- the reply cache: past times 6 hours, live and recent ones 4 minutes; concurrent callers share one fetch. A reply
// with a failed request in it is not kept.
const cache = new Map();
let lastLive = null;
function cached(key, ttl, asked, live) {
  const now = Date.now();
  for (const [k, e] of cache) if (now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (e) return e;
  const entry = e = { at: now, ttl, done: false };
  const drop = () => { if (cache.get(key) === entry) cache.delete(key); };
  e.p = build(asked, live).then(({ reply, partial }) => {
    entry.done = true;
    if (partial.length) { console.warn('hr:', [...new Set(partial)].join('; ')); drop(); }
    if (live) lastLive = reply;
    return reply;
  }, err => { drop(); console.warn('hr:', err.message); throw bad(err.message); });
  cache.set(key, e);
  return e;
}
function live() {
  const e = cached('live', 4 * MIN, Date.now(), true);
  if (e.done || !lastLive || Date.now() - lastLive.t > 3 * H) return e.p;
  // refreshing the live figures: after 4 s, or if it fails, answer with the last good ones
  const last = lastLive;
  let timer;
  return Promise.race([e.p, new Promise(r => { timer = setTimeout(r, 4000, last); })]).catch(() => last).finally(() => clearTimeout(timer));
}

export function respond(t) {
  if (t == null) return live();
  if (!Number.isFinite(t)) return Promise.reject(bad('not a time'));
  const q = Math.floor(t / QH) * QH;
  const past = () => cached(q, q < Date.now() - 3 * H ? 6 * H : 4 * MIN, q, false).p;
  if (t < Math.floor(Date.now() / QH) * QH - QH) return past();
  // as good as now: the live reply, which has all four borders, if it is not later than the time asked
  return live().then(r => (r.t <= t && t - r.t <= 3 * H ? r : past()), past);
}
