// Germany's live figures (docs/COUNTRY.md), served at /api/de. Four zones: the transmission control areas of 50Hertz,
// Amprion, TenneT and TransnetBW.
// Source: SMARD, the Federal Network Agency's market data portal (its figures come from the operators through ENTSO-E).
// Licence CC BY 4.0, credit "Bundesnetzagentur | SMARD.de" (https://www.smard.de/home/datennutzung). SMARD says the
// licensing of its wholesale prices is under legal review.
//   By control area, 15 minutes   load, generation by fuel, pumped-storage pumping, physical flow on every border;
//                                 typically 30 to 75 minutes behind
//   DE-LU, 15 minutes             day-ahead price (tomorrow's from early afternoon); imbalance price (reBAP), ~45 min behind
//   By power station block        output per quarter-hour, published two to five days late
// Where SMARD has no figure for a station's block, the same publication is read from the ENTSO-E Transparency Platform
// (16.1.A, actual generation per unit, by TSO control area; server/entsoe.mjs; reuse allowed with the source named).
// It appears four to five days late and needs the server's token.
// SMARD publishes no flows between the four control areas. Its whole history is there, so past times work.
import fs from 'node:fs';
import { series as entsoe } from './entsoe.mjs';

const SMARD = 'https://www.smard.de/app/chart_data';
const QH = 900000, H = 3600000, DAY = 864e5;
const ZONES = { _DE50H: '50Hertz', _DEAMP: 'Amprion', _DETEN: 'TenneT', _DETBW: 'TransnetBW' };

// SMARD series numbers. Energy per quarter-hour in MWh: × 4 gives average MW.
const LOAD = 410, PUMPING = 4387, DAY_AHEAD = 4169, REBAP = 4382, OFFSHORE = 1225;
// generation: series -> [the map's fuel, control areas that have it]. Nuclear (1224) ended in 2023 and is not asked for.
const ALL = Object.keys(ZONES);
const GEN = {
  4067: ['Wind', ALL], [OFFSHORE]: ['Wind', ['_DE50H', '_DETEN']], 4068: ['Solar', ALL], 4066: ['Biomass', ALL],
  1226: ['Hydro', ALL], 4070: ['Hydro', ALL],                                    // run-of-river and reservoirs; pumped storage
  4071: ['Gas', ALL], 4069: ['Coal', ALL], 1223: ['Coal', ['_DE50H', '_DEAMP', '_DETEN']],   // hard coal; lignite
  1227: ['Other', ALL], 1228: ['Other', ALL],                                    // other conventional (incl. oil, waste); other renewable
};
// physical flows: zone -> [neighbour, export series, import series]. SMARD gives exports as positive, imports as negative.
// `to` is a zone key where SMARD names the zone (DK1, DK2, NO2, SE4), otherwise the country code.
const FLOWS = {
  _DE50H: [['_DK2', 4752, 4894], ['PL', 4753, 4895], ['CZ', 4754, 4896]],
  _DEAMP: [['FR', 4755, 4897], ['LU', 4756, 4898], ['NL', 4757, 4899], ['AT', 4759, 4900], ['CH', 4760, 4901], ['BE', 4968, 4970]],
  _DETEN: [['_DK1', 4761, 4902], ['NL', 4762, 4903], ['AT', 4763, 4904], ['_SE4', 4764, 4905], ['CZ', 4765, 4906], ['_NO2', 4964, 4966]],
  _DETBW: [['FR', 4766, 4907], ['AT', 4767, 4908], ['CH', 4768, 4909]],
};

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

// at most 12 requests at once
let running = 0; const waiting = [];
async function limit(fn) {
  while (running >= 12) await new Promise(r => waiting.push(r));
  running++;
  try { return await fn(); } finally { running--; waiting.shift()?.(); }
}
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
    e.p = limit(() => download(url)).catch(err => { if (files.get(url) === entry) files.delete(url); throw err; });
    files.set(url, e);
    if (files.size > 1500) for (const [k, v] of files) if (now - v.at >= v.ttl) files.delete(k);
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

// ---------- output per power station block, MW (SMARD publishes it days late, so only older moments have it)
let geo = null;
const AREAS = ['10YDE-VE-------2', '10YDE-RWENET---I', '10YDE-EON------1', '10YDE-ENBW-----N'];   // the four control areas
// ENTSO-E's figure for stations whose id is a unit's code. Read through series() rather than the client's units(), which
// mixes a pumped set's consumption into its output. ENTSO-E sometimes puts a whole combined plant under one block's
// code: a figure well above the station's capacity is that, and is left out.
async function perUnit(t, failed) {
  const stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12), day = Math.floor(t / DAY) * DAY;
  const cap = new Map(geo.units.map(u => [u[0], u[6]])), units = {};
  await Promise.all(AREAS.map(async area => {
    try {
      for (const s of await entsoe(`documentType=A73&processType=A16&in_Domain=${area}&periodStart=${stamp(day)}&periodEnd=${stamp(day + DAY)}`, day + 6 * DAY < Date.now() ? 6 * H : H / 2)) {
        if (!cap.has(s.unit) || (!s.in && s.out)) continue;
        const p = s.points.find(([at]) => at <= t && t - at < s.step);
        if (p && p[1] <= cap.get(s.unit) * 1.15) units[s.unit] = Math.round(p[1] * 10) / 10;
      }
    } catch (e) { failed.push(e.message); }
  }));
  return units;
}
async function metered(t, failed) {
  geo ||= JSON.parse(fs.readFileSync(new URL('../data/geo-de.json', import.meta.url), 'utf8'));
  const units = {}, other = perUnit(t, failed);
  await Promise.all(Object.entries(geo.feeds || {}).map(async ([id, [feed, region]]) => {
    try { const v = (await series(feed, region, t, t)).get(t); if (v !== undefined) units[id] = Math.round(v * 40) / 10; }
    catch (e) { failed.push(e.message); }
  }));
  return { ...(await other), ...units };   // SMARD's figure where it has one
}

async function build(asked) {
  const failed = [], base = Math.floor(asked / QH) * QH, from = base - 3 * H;
  const need = [];   // every series a quarter-hour is made of
  for (const [z, region] of Object.entries(ZONES)) {
    need.push({ z, kind: 'load', id: LOAD, region }, { z, kind: 'pump', id: PUMPING, region });
    for (const [id, [fuel, areas]] of Object.entries(GEN)) if (areas.includes(z)) need.push({ z, kind: 'gen', id: +id, fuel, region });
    for (const [to, out, in_] of FLOWS[z]) need.push({ z, kind: 'flow', id: out, to, region }, { z, kind: 'flow', id: in_, to, region });
  }
  // a missing load or flow series stops the reply; a missing generation or pumping series is only left out
  await Promise.all(need.map(async s => {
    try { s.m = await series(s.id, s.region, from, base); }
    catch (e) { if (s.kind === 'load' || s.kind === 'flow') throw e; failed.push(e.message); s.m = new Map(); }
  }));
  const times = []; for (let q = base; q >= from; q -= QH) times.push(q);
  const core = need.filter(s => s.kind === 'load' || s.kind === 'flow');
  // the newest quarter-hour with everything; failing that, the newest with all load and border flows
  const t = times.find(q => need.every(s => s.m.has(q))) ?? times.find(q => core.every(s => s.m.has(q)));
  if (t === undefined) throw bad(`SMARD has no load and border flows for all four control areas in the three hours before ${iso(asked)}`);

  const zones = {}, flows = new Map(), nat = {}, holes = [];
  for (const z of ALL) {
    const mine = need.filter(s => s.z === z), one = kind => mine.find(s => s.kind === kind).m.get(t);
    const gens = mine.filter(s => s.kind === 'gen'), complete = gens.every(s => s.m.has(t));
    let gen = null;
    if (complete) {
      gen = {};
      for (const s of gens) gen[s.fuel] = (gen[s.fuel] || 0) + Math.max(0, s.m.get(t)) * 4;
      for (const f in gen) { gen[f] = Math.round(gen[f]); nat[f] = (nat[f] || 0) + gen[f]; }
    } else holes.push(`generation by fuel for ${ZONES[z]}`);
    const pump = one('pump');
    if (pump === undefined) holes.push(`pumping for ${ZONES[z]}`);
    zones[z] = { demand: Math.round(one('load') * 4), gen, charge: Math.round(Math.abs(pump || 0) * 4) };
    for (const s of mine) if (s.kind === 'flow') flows.set(`${z}|${s.to}`, (flows.get(`${z}|${s.to}`) || 0) - s.m.get(t) * 4);   // + = into Germany
  }
  const borders = [...flows].map(([k, mw]) => { const [zone, to] = k.split('|'); return { zone, to, mw: Math.round(mw), kind: 'metered' }; });
  const netImport = sum(borders.map(b => b.mw)), demand = sum(ALL.map(z => zones[z].demand)), charge = sum(ALL.map(z => zones[z].charge));
  const allGen = ALL.every(z => zones[z].gen);

  // prices and, for older moments, metered output per block
  const optional = p => p.catch(e => { failed.push(e.message); return null; });
  const [da, imb, units, ...off] = await Promise.all([
    optional(series(DAY_AHEAD, 'DE-LU', t - 50 * H, t + 26 * H)),
    optional(series(REBAP, 'DE', t - 50 * H, t)),
    t < Date.now() - 2 * DAY ? metered(t, failed) : {},
    ...['_DE50H', '_DETEN'].map(z => need.find(s => s.z === z && s.id === OFFSHORE).m.get(t)),
  ]);
  const rows = (m, f) => (m ? [...m].sort((a, b) => a[0] - b[0]).map(f) : []);
  const prices = rows(da, ([s, p]) => [s, p]), imbalances = rows(imb, ([s, p]) => [s, p, p]);   // one imbalance price, long or short
  const perZone = r => (r.length ? Object.fromEntries(ALL.map(z => [z, r])) : {});

  const signed = v => `${v >= 0 ? '+' : '−'}${Math.abs(Math.round(v))}`;
  const notes = ["Zone outlines are approximate: each of the four control areas is drawn from whole federal states."];
  if (allGen) {
    const gap = z => sum(Object.values(zones[z].gen)) - zones[z].charge - zones[z].demand + sum(borders.filter(b => b.zone === z).map(b => b.mw));
    const total = sum(ALL.map(gap));
    notes.push(`SMARD publishes no flows between the four control areas, so a zone's figures do not balance by themselves; the paths between zones are estimates. Generation − pumping − demand + border imports, MW: ${ALL.map(z => `${ZONES[z]} ${signed(gap(z))}`).join(', ')}.`);
    notes.push(`For Germany as a whole these figures do not balance either: generation − pumping − demand + net import is ${signed(total)} MW (${(100 * total / demand).toFixed(1)}% of demand). ${total < 0 ? "SMARD's generation by fuel covers less than its load; the map counts the difference as other generation." : 'The surplus is counted as demand (use not in the load figure).'}`);
  }
  if (holes.length) notes.push(`SMARD has not published ${holes.join(', ')} for this time.`);
  if (off.every(v => v !== undefined)) notes.push(`Offshore wind (SMARD): TenneT ${Math.round(off[1] * 4)} MW, 50Hertz ${Math.round(off[0] * 4)} MW. SMARD gives it by control area, not by wind farm: the map shares each zone's wind, on- and offshore together, over its wind capacity.`);
  const n = Object.keys(units).length;
  notes.push(n ? `${n} power station blocks show metered output (SMARD, ENTSO-E); the other stations share the rest of their zone's output by capacity.`
    : "Output per station is an estimate: each zone's total by fuel shared by capacity. SMARD publishes metered output per block only days later.");
  notes.push('Pumped storage is counted in Hydro; oil, blast-furnace gas and waste not counted as biomass are in Other. Pumped storage in Austria and Luxembourg that belongs to German control areas is not drawn.');
  notes.push("Day-ahead price: the Germany–Luxembourg bidding zone, the same in all four zones. Imbalance price: Germany's single reBAP as SMARD shows it now; the final one is published by the 20th working day of the next month.");

  const reply = {
    t, source: 'Bundesnetzagentur | SMARD.de (CC BY 4.0)', zones,
    national: { demand, gen: allGen ? nat : null, netImport, co2: null },
    borders, prices: perZone(prices), imbalances: perZone(imbalances),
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
      if (partial.length) { console.warn('de:', partial.length, 'failed request(s), e.g.', partial[0]); drop(); }
      if (live) lastLive = reply;
      return reply;
    }, err => { drop(); console.warn('de:', err.message); throw bad(err.message); });
    cache.set(key, e);
  }
  if (!live || e.done || !lastLive || now - lastLive.t > 3 * H) return e.p;
  const last = lastLive;
  let timer;
  return Promise.race([e.p, new Promise(r => { timer = setTimeout(r, 4000, last); })]).catch(() => last).finally(() => clearTimeout(timer));
}
