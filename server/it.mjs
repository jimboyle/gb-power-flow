// Italy's seven market zones, for /api/it (docs/COUNTRY.md).
// Source: ENTSO-E Transparency Platform (https://transparency.entsoe.eu), where Terna, the Italian transmission system
// operator, publishes under EU Regulation 543/2013; reuse is allowed with the source named. Read through server/entsoe.mjs:
//   6.1.A  A65  load by zone, quarter-hours
//   16.1.B&C A75  generation by type and zone, quarter-hours, with pumping and battery charging
//   12.1.G A11  physical flows between zones and across the borders, quarter-hours (Greece and Montenegro: hours)
//   16.1.A A73  output of each generating unit, for Italy's control area; published one to two days later
//   12.1.D A44  day-ahead price by zone
// No imbalance prices: ENTSO-E sends them as zip files, which the client does not read.
import fs from 'node:fs';
import { series, EIC, FUEL, load, flow, dayAhead, latest, hasToken } from './entsoe.mjs';

const QH = 900000, H = 3600000, DAY = 24 * H;
const ZONES = ['_ITNORD', '_ITCNOR', '_ITCSUD', '_ITSUD', '_ITCALA', '_ITSICI', '_ITSARD'];
// Pairs of zones with a measured flow
const INTERNAL = [['_ITNORD', '_ITCNOR'], ['_ITCNOR', '_ITCSUD'], ['_ITSUD', '_ITCSUD'], ['_ITSUD', '_ITCALA'], ['_ITCALA', '_ITSICI'],
  ['_ITSARD', '_ITCSUD'], ['_ITSICI', '_ITCSUD']];   // the last is the Tyrrhenian Link, listed in case Terna publishes it as its own pair
// Codes the shared client lacks. Corsica's links are published as two virtual areas on the SACOI (direct current) and
// SARCO (alternating current) cables; both count as France.
const MALTA = '10Y1001A1001A93C', SACOAC = '10Y1001A1001A885', SACODC = '10Y1001A1001A893';
// [own zone, neighbour as the map knows it, neighbour's EIC]
const BORDERS = [
  ['_ITNORD', 'FR', EIC._FR], ['_ITNORD', 'CH', EIC._CH], ['_ITNORD', 'AT', EIC._AT], ['_ITNORD', 'SI', EIC._SI],
  ['_ITSUD', 'GR', EIC._GR], ['_ITCSUD', 'ME', EIC.ME], ['_ITSICI', '_MT', MALTA],
  ['_ITSARD', 'FR', SACOAC], ['_ITSARD', 'FR', SACODC], ['_ITCNOR', 'FR', SACODC],
];

const bad = msg => Object.assign(new Error(msg), { code: 502 });
const iso = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
const sum = a => a.reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);
const span = (from, to) => `periodStart=${stamp(from)}&periodEnd=${stamp(to)}`;
const ttlFor = to => (to < Date.now() - 6 * H ? 6 * H : 5 * 60000);

let geo = null;   // stations and the unit -> station table, from data/geo-it.json
const stations = () => (geo ||= (g => ({ unit: g.entsoe, name: new Map(g.units.map(u => [u[0], u[5]])) }))(JSON.parse(fs.readFileSync(new URL('../data/geo-it.json', import.meta.url), 'utf8'))));

// Generation by type for one zone. Not the client's generation(): that counts every consumption series as charge, and Terna
// also reports what coal and other stations draw. Here only pumps (B10) and batteries (B25) are charge; other consumption
// is taken off that fuel's output.
async function generation(zone, from, to) {
  const all = await series(`documentType=A75&processType=A16&in_Domain=${EIC[zone]}&${span(from, to)}`, ttlFor(to));
  const rows = new Map(), count = new Map();   // time -> { gen, charge, seen }; production type -> points published
  const at = t => rows.get(t) || rows.set(t, { gen: {}, charge: 0, seen: new Set() }).get(t);
  for (const s of all) {
    const fuel = FUEL[s.psr] || 'Other', taking = !s.in && !!s.out;
    for (const [t, v] of s.points) {
      const r = at(t);
      if (!taking) { r.gen[fuel] = (r.gen[fuel] || 0) + v; r.seen.add(s.psr); count.set(s.psr, (count.get(s.psr) || 0) + 1); }
      else if (s.psr === 'B10' || s.psr === 'B25') r.charge += v;
      else r.gen[fuel] = (r.gen[fuel] || 0) - v;
    }
  }
  // a quarter-hour is complete when it has every type that is reported nearly all the time (pumps and batteries are not)
  const most = Math.max(0, ...count.values()), core = [...count].filter(([, n]) => n >= 0.8 * most).map(([p]) => p);
  for (const r of rows.values()) r.complete = core.every(p => r.seen.has(p));
  return rows;
}

// Output of each unit for the UTC days touching [from, to]: unit EIC -> Map(t -> MW). Not the client's units(): that mixes a
// pumped-storage or battery unit's consumption series into its output.
async function unitOutput(from, to) {
  const days = [];
  for (let d = Math.floor(from / DAY) * DAY; d <= to; d += DAY) days.push(d);
  const all = (await Promise.all(days.map(d => series(`documentType=A73&processType=A16&in_Domain=${EIC.IT}&${span(d, d + DAY)}`, ttlFor(d + 3 * DAY))))).flat();
  const m = new Map();
  for (const s of all) {
    if (!s.unit || (!s.in && s.out)) continue;
    const u = m.get(s.unit) || m.set(s.unit, new Map()).get(s.unit);
    for (const [t, v] of s.points) u.set(t, v);
  }
  return m;
}

// Day-ahead prices change once a day, so they are asked for in whole days and kept half an hour. A failure is not kept.
const priceCache = new Map();
function prices(zone, t) {
  const from = Math.floor((t - 50 * H) / DAY) * DAY, to = Math.ceil((t + 26 * H) / DAY) * DAY, key = `${zone}|${from}|${to}`;
  for (const [k, e] of priceCache) if (Date.now() - e.at >= 30 * 60000) priceCache.delete(k);
  let e = priceCache.get(key);
  if (!e) { e = { at: Date.now(), p: dayAhead(EIC[zone], from, to) }; priceCache.set(key, e); e.p.catch(() => priceCache.delete(key)); }
  return e.p;
}

// An extra that must not hold up the reply. A client deliberately slowed down (ENTSOE_PER_MIN, for tests) is waited for.
const PATIENCE = (+process.env.ENTSOE_PER_MIN || 150) < 100 ? 180000 : 18000;
function optional(p, failed, fallback) {
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(no, PATIENCE, new Error('an ENTSO-E request took too long')); });
  return Promise.race([p, late]).catch(e => { failed.push(e.message); return fallback; }).finally(() => clearTimeout(timer));
}

// net flow a -> b over the pair at each published moment
async function net(a, b, from, to) {
  const [ab, ba] = await Promise.all([flow(a, b, from, to), flow(b, a, from, to)]);
  const m = new Map(ab);
  for (const [t, v] of ba) m.set(t, (m.get(t) || 0) - v);
  return [...m].sort((x, y) => x[0] - y[0]);
}

async function build(asked) {
  if (!hasToken()) throw bad('no ENTSO-E token on this server');
  const failed = [], base = Math.floor(asked / QH) * QH, oldest = base - 3 * H;
  const from = Math.floor(oldest / H) * H - H, to = Math.floor(base / H) * H + H;
  const [loads, gens, internalFlows, borderFlows] = await Promise.all([
    Promise.all(ZONES.map(z => load(EIC[z], from, to))),
    Promise.all(ZONES.map(z => generation(z, from, to))),
    Promise.all(INTERNAL.map(([a, b]) => net(EIC[a], EIC[b], from, to))),
    Promise.all(BORDERS.map(([z, , eic]) => net(eic, EIC[z], from, to))),   // + = into Italy
  ]);
  const demandAt = loads.map(l => new Map(l));

  // ---------- the moment: the latest quarter-hour with every zone complete and the quarter-hourly flows in
  const has = (i, t) => demandAt[i].has(t) && gens[i].get(t)?.complete;
  const fine = [...internalFlows, ...borderFlows].filter(f => f.length);
  const flowsBy = t => fine.every(f => { const p = latest(f, t); return p && t - p[0] < H + QH; });
  let t = null;
  for (let q = base; q >= oldest; q -= QH) if (ZONES.every((_, i) => has(i, q)) && flowsBy(q)) { t = q; break; }
  // failing that, the latest moment any zone has, each other zone with its own latest
  if (t === null) for (let q = base; q >= oldest; q -= QH) if (ZONES.some((_, i) => has(i, q))) { t = q; break; }
  if (t === null) throw bad('no ENTSO-E figures for Italy in the three hours before ' + iso(asked));

  const zones = {}, missing = [];
  ZONES.forEach((z, i) => {
    let q = t;
    while (q >= t - 3 * H && !has(i, q)) q -= QH;
    if (!has(i, q)) { missing.push(z); return; }
    const r = gens[i].get(q), gen = {};
    for (const [f, v] of Object.entries(r.gen)) gen[f] = Math.max(0, Math.round(v));
    zones[z] = { demand: Math.round(demandAt[i].get(q)), gen, charge: Math.round(r.charge), ...(q < t ? { t: q } : {}) };
  });

  // ---------- flows at that moment (hourly ones: the hour containing it, or the latest before)
  const value = f => { const p = latest(f, t); return p && t - p[0] <= 3 * H ? p : null; };
  const internal = [], bordersBy = new Map(), noFlow = [], old = new Set();
  INTERNAL.forEach(([a, b], i) => {
    const p = value(internalFlows[i]);
    if (p) internal.push([a, b, Math.round(p[1])]);
    else if (internalFlows[i].length || i < 6) noFlow.push(`${a.slice(3)}–${b.slice(3)}`);
  });
  BORDERS.forEach(([zone, nb], i) => {
    const p = value(borderFlows[i]);
    if (!p) { noFlow.push(`${zone.slice(3)}–${nb.replace('_', '')}`); return; }
    if (t - p[0] >= H) old.add(`${nb.replace('_', '')} (${iso(p[0]).slice(11)})`);
    const key = zone + '|' + nb;
    bordersBy.set(key, (bordersBy.get(key) || 0) + p[1]);
  });
  const borders = [...bordersBy].map(([k, mw]) => { const [zone, nb] = k.split('|'); return { zone, to: nb, mw: Math.round(mw), kind: 'metered' }; });

  // ---------- extras: station output and prices
  const [output, ...priceLists] = await Promise.all([
    optional(unitOutput(t - 3 * H, t), failed, new Map()),
    ...ZONES.map(z => optional(prices(z, t), failed, [])),
  ]);
  const dayAheadPrices = {};
  ZONES.forEach((z, i) => {
    const rows = priceLists[i].filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H);
    if (rows.length) dayAheadPrices[z] = rows;
  });

  // the latest quarter-hour with (nearly) every unit in, no more than three hours before the figures
  const { unit, name } = stations(), counts = new Map();
  for (const u of output.values()) for (const q of u.keys()) if (q <= t && q >= t - 3 * H) counts.set(q, (counts.get(q) || 0) + 1);
  const full = Math.max(0, ...counts.values());
  const unitsAt = [...counts].filter(([, n]) => n >= 0.9 * full).map(([q]) => q).sort((a, b) => b - a)[0] ?? null;
  const units = {}; let unplaced = 0;
  if (unitsAt !== null) for (const [eic, u] of output) {
    const v = u.get(unitsAt);
    if (v == null) continue;
    const id = unit[eic];
    if (id && name.has(id)) units[id] = (units[id] || 0) + Math.max(0, v);
    else unplaced += Math.max(0, v);
  }
  for (const id in units) units[id] = Math.round(units[id]);

  // ---------- notes
  const notes = [];
  const gaps = [];
  for (const [z, q] of Object.entries(zones)) {
    const into = sum(borders.filter(b => b.zone === z).map(b => b.mw)) + sum(internal.map(([a, b, mw]) => (b === z ? mw : a === z ? -mw : 0)));
    const gap = Math.round(sum(Object.values(q.gen)) - q.charge - q.demand + into);
    if (Math.abs(gap) > 0.05 * q.demand) gaps.push(`${z.slice(3)} ${gap > 0 ? '+' : ''}${gap} MW`);
  }
  if (gaps.length) notes.push(`These figures do not balance (supply less demand, as Terna publishes them): ${gaps.join(', ')}.`);
  if (missing.length) notes.push(`No figures for ${missing.map(z => z.slice(3)).join(', ')} in the three hours before this time.`);
  if (noFlow.length) notes.push(`No published flow for ${noFlow.join(', ')}.`);
  if (old.size) notes.push(`Some flows are hourly or later than the rest: ${[...old].join(', ')}.`);
  notes.push("France includes Corsica's two links (SACOI from Sardinia and Tuscany, SARCO from Sardinia); power passing through Corsica from Sardinia to Tuscany shows as an export and an import.");
  if (unitsAt === null) notes.push('Terna publishes output by unit one to two days later, so stations are estimated from the zone totals here.');
  else if (unplaced > 0.5) notes.push(`${Math.round(unplaced)} MW from metered units the map has no station for is shared among other stations.`);

  const whole = !missing.length;
  const gen = {};
  for (const q of Object.values(zones)) for (const [f, v] of Object.entries(q.gen)) gen[f] = (gen[f] || 0) + v;
  const national = whole ? {
    demand: sum(Object.values(zones).map(q => q.demand)), gen,
    netImport: noFlow.length ? null : sum(borders.map(b => b.mw)), co2: null,
  } : null;

  return {
    reply: { t, source: 'Terna, via ENTSO-E Transparency Platform', zones, national, borders, internal, prices: dayAheadPrices, imbalances: {}, units, unitsAt, notes },
    partial: failed,
  };
}

// Past times are kept 6 hours, live and recent ones 4 minutes. A reply with any failed request in it is not kept.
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
      // kept from when it arrived: ENTSO-E can be slow enough that a first reply outlasts the page's wait, and the
      // next request should still find it
      entry.done = true; entry.at = Date.now();
      if (partial.length) { console.warn('it:', [...new Set(partial)].join('; ')); drop(); }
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
