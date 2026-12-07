// Bulgaria's figures (docs/COUNTRY.md), served at /api/bg. One zone, _BG.
// Source: ENTSO-E Transparency Platform, carrying the publications of ESO, the Bulgarian transmission system operator
// (EU Regulation 543/2013; reuse allowed with the source named), through server/entsoe.mjs:
//   physical flows (12.1.G)      hourly, about 2 hours behind
//   output per unit (16.1.A)     30 units, quarter-hours, about 2 hours behind
//   load (6.1.A) and generation by type (16.1.B&C)  hourly, 8 hours behind or more (measured 7 December 2026)
//   day-ahead price (12.1.D)     quarter-hours, known the afternoon before
// ENTSO-E has no physical flow for the Serbian border in either direction.
// ESO's own live feed on eso.bg is not used: it is behind a session check meant for its own page and states no licence.
// Imbalance prices are not given: ENTSO-E sends them zipped, which the shared client does not read.
import fs from 'node:fs';
import { hasToken, EIC, load, generation, flow, units as unitOutput, dayAhead } from './entsoe.mjs';

const H = 3600000;
const NEIGHBOURS = { RO: EIC._RO, MK: EIC.MK, GR: EIC._GR, TR: EIC.TR, RS: EIC.RS };   // asked for in this order: Serbia last
const PUBLISHED = ['RO', 'MK', 'GR', 'TR'];   // a time without all of these is still being written; Serbia is added if it ever appears

const bad = msg => Object.assign(new Error(msg), { code: 502 });
const iso = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
const sum = a => a.reduce((s, v) => s + v, 0);

let stationIds = null;   // ENTSO-E unit code -> station id, from the geo file (scripts/build_bg.mjs)
const stations = () => (stationIds ||= JSON.parse(fs.readFileSync(new URL('../data/geo-bg.json', import.meta.url), 'utf8')).entsoe);

// The page gives up after 30 s and ENTSO-E can take 20 s for one document, so a request the reply can do without is
// dropped at the deadline. It carries on into the client's cache for the next reply, and this one is not kept.
const WAIT = 24000;
function optional(p, deadline, failed, empty) {
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(no, Math.max(0, deadline - Date.now()), new Error('an ENTSO-E request took too long')); });
  return Promise.race([p, late]).catch(e => { failed.push(e.message); return empty; }).finally(() => clearTimeout(timer));
}

// Net flow into Bulgaria from each neighbour: Map country -> Map(hour -> MW)
async function flows(from, to, deadline, failed) {
  const out = new Map();
  await Promise.all(Object.entries(NEIGHBOURS).map(async ([cc, eic]) => {
    // the four published borders are what the reply cannot do without; Serbia is waited for no longer than the deadline
    const get = (a, b) => (PUBLISHED.includes(cc) ? flow(a, b, from, to).catch(e => { failed.push(e.message); return []; }) : optional(flow(a, b, from, to), deadline, failed, []));
    const [i, o] = await Promise.all([get(eic, EIC._BG), get(EIC._BG, eic)]);
    const m = new Map(i);
    const back = new Map(o);
    for (const t of new Set([...m.keys(), ...back.keys()])) m.set(t, (m.get(t) || 0) - (back.get(t) || 0));
    out.set(cc, m);
  }));
  return out;
}
const bordersAt = (f, t) => Object.keys(NEIGHBOURS).filter(cc => f.get(cc).has(t)).map(to => ({ zone: '_BG', to, mw: Math.round(f.get(to).get(t)), kind: 'metered' }));

// Each station's mean output over the latest hour, up to three hours before t, that has unit figures
function stationOutput(all, t) {
  const ids = stations();
  for (let h = t; h >= t - 3 * H; h -= H) {
    const units = {};
    let seen = 0;
    for (const [eic, u] of all) {
      const v = u.points.filter(p => p[0] >= h && p[0] < h + H).map(p => p[1]);
      if (!v.length) continue;
      seen++;
      if (ids[eic]) units[ids[eic]] = (units[ids[eic]] || 0) + sum(v) / v.length;
    }
    if (seen < 0.9 * all.size || !seen) continue;
    for (const id in units) units[id] = Math.max(0, Math.round(units[id]));
    return { units, unitsAt: h };
  }
  return { units: {}, unitsAt: null };
}

async function build(asked) {
  if (!hasToken()) throw bad('no ENTSO-E token on this server, so no Bulgarian figures');
  const failed = [], base = Math.floor(asked / H) * H, deadline = Date.now() + WAIT;
  // the client sends four requests at a time, in the order asked: the flows, which the reply needs, go first
  const [f, loadRows, genRows, unitRows, priceRows] = await Promise.all([
    flows(base - 40 * H, base + H, deadline, failed),
    optional(load(EIC._BG, base - 40 * H, base + H), deadline, failed, []),
    optional(generation(EIC._BG, base - 40 * H, base + H), deadline, failed, new Map()),
    optional(unitOutput(EIC._BG, base - 6 * H, base + H), deadline, failed, new Map()),
    optional(dayAhead(EIC._BG, base - 53 * H, base + 27 * H), deadline, failed, []),
  ]);

  let t;
  for (let h = base; h >= base - 3 * H; h -= H) if (PUBLISHED.every(cc => f.get(cc).has(h))) { t = h; break; }
  if (t === undefined) throw bad('no ENTSO-E border flows for Bulgaria in the three hours before ' + iso(asked));

  // ---------- demand and generation. They arrive much later than the flows. Within three hours, take the latest; any
  // later and the same hour of the day before is used, because solar output and battery charging follow the clock (a
  // night's figures laid over a morning would show gigawatts of charging that is not happening).
  const demandAt = new Map(loadRows);
  const has = h => demandAt.has(h) && genRows.get(h)?.gen.Nuclear !== undefined && genRows.get(h)?.gen.Coal !== undefined;
  let latest;
  for (let h = t; h >= t - 36 * H; h -= H) if (has(h)) { latest = h; break; }
  const at = latest === undefined ? undefined : t - latest <= 3 * H ? latest : has(t - 24 * H) ? t - 24 * H : latest;

  const { units, unitsAt } = stationOutput(unitRows, t);
  const prices = priceRows.filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H);

  const borders = bordersAt(f, t), netImport = sum(borders.map(b => b.mw));
  const notes = [];
  let demand = null, gen = null, charge = 0;
  if (at !== undefined) {
    demand = Math.round(demandAt.get(at));
    gen = Object.fromEntries(Object.entries(genRows.get(at).gen).map(([k, v]) => [k, Math.max(0, Math.round(v))]));
    charge = Math.round(genRows.get(at).charge);
    if (at < t) notes.push(`Demand and generation are published hours late: these are for ${iso(at)}${at === latest ? '' : ` (the same hour a day earlier; the latest published is ${iso(latest)})`}, while borders and stations are for ${iso(t)}, so they need not balance.`);
    if (charge > 100) notes.push(`${charge} MW is going into storage (pumping and batteries), as ENTSO-E reports it.`);
    // does it add up, at its own time?
    const own = bordersAt(f, at), net = sum(own.map(b => b.mw));
    const gap = Math.round(sum(Object.values(gen)) - charge - demand + net);
    const noSerbia = !own.some(b => b.to === 'RS');
    if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: at ${iso(at)} supply less demand was ${gap} MW (${(100 * gap / demand).toFixed(1)}% of demand).${noSerbia ? ' ENTSO-E publishes no flow for the Serbian border, so how much of the gap it explains is unknown.' : ''}`);
  } else notes.push('No ENTSO-E demand and generation for Bulgaria in the 36 hours before this time (not published, or ENTSO-E did not answer in time).');
  if (!borders.some(b => b.to === 'RS')) notes.push('No flow with Serbia is published, so it is in neither the borders nor net import.');

  const reply = {
    t, source: 'ESO via ENTSO-E Transparency Platform',
    zones: { _BG: { demand, gen, charge, ...(at !== undefined && at < t ? { t: at } : {}) } },
    national: { demand, gen, netImport, co2: null },
    borders,
    prices: prices.length ? { _BG: prices } : {},
    imbalances: {},
    units, unitsAt,
    notes,
  };
  return { reply, partial: failed };
}

// Times more than 36 hours old are kept 6 hours, newer ones 4 minutes (demand and generation are still arriving). A reply
// with any failed request in it is not kept.
const cache = new Map();
let lastLive = null;
export function respond(t) {
  const now = Date.now(), live = t == null, key = live ? 'live' : Math.floor(t / H) * H;
  for (const [k, e] of cache) if (e.done && now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (!e) {
    e = { at: now, ttl: !live && key < now - 36 * H ? 6 * H : 4 * 60000, done: false };
    const entry = e, drop = () => { if (cache.get(key) === entry) cache.delete(key); };
    e.p = build(live ? now : t).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('bg:', [...new Set(partial)].join('; ')); drop(); }
      if (live && !partial.length) lastLive = reply;   // an incomplete reply is not a "last good" one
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
