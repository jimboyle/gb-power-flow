// Czechia's live figures (docs/COUNTRY.md), served at /api/cz. One zone, _CZ.
// Sources:
//   ENTSO-E Transparency Platform (server/entsoe.mjs), where ČEPS publishes under EU Regulation 543/2013 (reuse allowed
//     with the source named): load (6.1.A) and generation by type (16.1.B&C), which balance to about 1% of demand, and
//     output per generating unit (16.1.A). Load about half an hour behind, generation by type about 75 minutes; output
//     per unit one to two days. Needs the server's token. Without it, or when ENTSO-E has nothing, the load and
//     generation come from ČEPS's own service below (which leaves about 6% of demand unaccounted for).
//   ČEPS, the transmission system operator: its SOAP data service, https://www.ceps.cz/_layouts/CepsData.asmx (no
//     licence statement found). Quarter-hour means of generation by plant type, load with and without pumping, and the
//     physical flow to each neighbouring operator; the estimated imbalance price in koruna. Load and flows come by the minute, about 7 minutes behind; generation by
//     type comes in whole quarter-hours, about 30 to 45 minutes after each one starts. No key.
//   OTE, the market operator: day-ahead price in euros, from the data behind the chart on https://www.ote-cr.cz (no
//     licence statement found). Quarter-hours since October 2025, hours before.
//   ČNB, the Czech National Bank: the daily koruna/euro fixing, https://api.cnb.cz (no licence statement found).
// ČEPS keeps years of history, so past times work.
// Flow sign: ČEPS gives a positive flow INTO Czechia. Checked on 2026-12-04 against PSE's measurement of the Polish
// border and OKTE's flow to Slovakia, which agree in direction.

import fs from 'node:fs';
import { EIC, load as entsoeLoad, generation as entsoeGeneration, series } from './entsoe.mjs';

const CEPS = 'https://www.ceps.cz/_layouts/CepsData.asmx';
const CEPS_NS = 'https://www.ceps.cz/CepsData/';
const OTE = 'https://www.ote-cr.cz/pw-data/chart-data/01?language=en&report_date=';
const CNB = 'https://api.cnb.cz/cnbapi/exrates/daily-currency-month?currency=EUR&lang=EN&yearMonth=';
const QH = 900000, H = 3600000, DAY = 24 * H;
// ČEPS's series names -> the map's fuels. TPP: steam plants; CCGT; NPP: nuclear; HPP: hydro; PsPP: pumped storage
// generating; AltPP and ApPP: "alternative" and works (autoproducer) plants; WPP: wind; PVPP: solar.
const FUEL = { TPP: 'Coal', CCGT: 'Gas', NPP: 'Nuclear', HPP: 'Hydro', PsPP: 'Hydro', AltPP: 'Other', ApPP: 'Other', WPP: 'Wind', PVPP: 'Solar' };
const BORDERS = { '50HzT': '_DE50H', TenneT: '_DETEN', PSE: '_PL', SEPS: 'SK', APG: '_AT' };

const iso = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';
const pragueFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const prague = ms => pragueFmt.format(new Date(ms)).replace(' ', 'T');   // "2026-12-04T15:00:00", Czech clock
const pragueDay = ms => prague(ms).slice(0, 10);
// the moments a Czech date and clock time can mean: one, two in the repeated autumn hour, none in the skipped spring one
const instants = (day, hm) => [2, 1].map(o => Date.parse(`${day}T${hm}:00+0${o}:00`)).filter(x => prague(x).startsWith(`${day}T${hm}`));
const num = v => (v !== undefined && v !== '' && Number.isFinite(+v) ? +v : null);
const sum = a => a.reduce((s, v) => s + v, 0);
const nap = ms => new Promise(r => setTimeout(r, ms));
const bad = msg => Object.assign(new Error(msg), { code: 502 });

async function request(url, options, what) {   // one retry
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { ...options, headers: { 'User-Agent': 'power-flow map', ...options?.headers }, signal: AbortSignal.timeout(12000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) { if (i) throw new Error(`${e.message} from ${what}`); await nap(800); }
  }
}

// One ČEPS operation between two moments: { series: {id: name}, items: [{date, value1, ...}] }. The service reads the
// two times as Czech clock time.
async function ceps(op, from, to, extra = '') {
  const body = '<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>'
    + `<${op} xmlns="${CEPS_NS}"><dateFrom>${prague(from)}</dateFrom><dateTo>${prague(to)}</dateTo>${extra}</${op}></soap:Body></soap:Envelope>`;
  const xml = await request(CEPS, { method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"${CEPS_NS}${op}"` }, body }, 'ČEPS ' + op);
  if (!/<data\s*\/?>/.test(xml)) throw new Error('unexpected reply from ČEPS ' + op);
  const attrs = s => Object.fromEntries([...s.matchAll(/(\w+)="([^"]*)"/g)].map(m => [m[1], m[2]]));
  const series = Object.fromEntries([...xml.matchAll(/<serie ([^>]*?)\/>/g)].map(m => attrs(m[1])).map(a => [a.id, a.name]));
  return { series, items: [...xml.matchAll(/<item ([^>]*?)\/>/g)].map(m => attrs(m[1])) };
}
// Quarter-hour means: a Map from the quarter's start to {series name without unit: value}. An hour is added on both sides
// of the Czech-clock window so that a change of clocks cannot cut it short.
async function quarters(op, from, to, extra = '') {
  const { series, items } = await ceps(op, from - H, to + H, '<agregation>QH</agregation><function>AVG</function><version>RT</version>' + extra);
  return new Map(items.map(it => [Date.parse(it.date), Object.fromEntries(Object.entries(series)
    .map(([id, name]) => [name.replace(/\s*\[.*$/, ''), num(it[id])]))]));
}

// Slow-changing requests are shared and kept for a while; a failure is not kept
const kept = new Map();
function memo(key, ttl, fn) {
  for (const [k, e] of kept) if (Date.now() - e.at >= e.ttl) kept.delete(k);
  let e = kept.get(key);
  if (!e) { e = { at: Date.now(), ttl, p: fn() }; kept.set(key, e); e.p.catch(() => { if (kept.get(key) === e) kept.delete(key); }); }
  return e.p;
}
const days = (from, to) => { const s = new Set(); for (let x = from; x < to; x += 12 * H) s.add(pragueDay(x)); s.add(pragueDay(to)); return [...s]; };

// OTE's day-ahead prices for one delivery day as [[start, €/MWh]]. A day not yet auctioned has no lines.
const otePrices = day => memo('ote|' + day, day < pragueDay(Date.now()) ? 6 * H : 15 * 60000, async () => {
  const j = JSON.parse(await request(OTE + day, undefined, 'OTE'));
  const lines = j?.data?.dataLine || [];
  const quarter = lines.find(l => /^15\s?min price/i.test(l.title));
  const line = quarter || lines.find(l => /^price/i.test(l.title));
  if (!line) { if (lines.some(l => l.point?.length)) throw new Error('OTE has no price line for ' + day); return []; }
  const midnight = instants(day, '00:00')[0], step = quarter ? QH : H;
  return line.point.filter(p => num(p.y) !== null).map(p => [midnight + (+p.x - 1) * step, +p.y]);   // x counts the day's periods, 92 or 100 when the clocks change
});
async function dayAhead(from, to, failed) {
  const got = await Promise.all(days(from, to).map(d => otePrices(d).catch(e => { failed.push(e.message); return []; })));
  return got.flat().filter(r => r[0] >= from && r[0] <= to).sort((a, b) => a[0] - b[0]);
}

// ČNB's fixings for a month: [[date, koruna per euro]]
const fixings = month => memo('cnb|' + month, month < pragueDay(Date.now()).slice(0, 7) ? 6 * H : H, async () =>
  JSON.parse(await request(CNB + month, undefined, 'ČNB')).rates.map(r => [r.validFor, r.rate / r.amount]));

// ČEPS's estimate of the imbalance price, in euros at the last fixing up to the delivery day. A value of exactly 0 is
// how the feed shows a quarter-hour without an estimate, so those are left out.
async function imbalance(from, to, failed) {
  try {
    const start = instants(pragueDay(from), '00:00')[0], end = Math.min(to, Date.now() + H);
    const months = [...new Set([start - 14 * DAY, start, end].map(x => pragueDay(Math.min(x, Date.now())).slice(0, 7)))];
    const [{ items }, ...tables] = await Promise.all([ceps('OdhadovanaCenaOdchylky', start, end), ...months.map(fixings)]);
    const rates = tables.flat().sort((a, b) => a[0].localeCompare(b[0]));
    const out = [];
    let last = 0;
    for (const it of items) {   // value13 is the day, value15 the interval "HH:MM-HH:MM", in order of time
      const day = String(it.value13).slice(0, 10), can = instants(day, String(it.value15).slice(0, 5)).sort((a, b) => a - b);
      const s = can.find(x => x > last) ?? can[0];
      if (s === undefined) continue;
      last = s;
      const v = num(it.value2), rate = rates.filter(r => r[0] <= day).at(-1)?.[1];
      if (!v || !rate || s < from || s > to) continue;
      const eur = Math.round(v / rate * 100) / 100;
      out.push([s, eur, eur]);   // one price, long or short
    }
    return out.sort((a, b) => a[0] - b[0]);
  } catch (e) { failed.push(e.message); return []; }
}

// ---------- output per generating unit (ENTSO-E 16.1.A). Read through series() rather than the client's units(), which
// mixes a pumped set's consumption into its output. A station is given only when every unit of it has a figure.
let geo = null;
async function metered(t) {
  geo ||= JSON.parse(fs.readFileSync(new URL('../data/geo-cz.json', import.meta.url), 'utf8'));
  const DAY = 24 * H, stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const days = new Set([Math.floor((t - 3 * H) / DAY) * DAY, Math.floor(t / DAY) * DAY]);
  const docs = await Promise.all([...days].map(d => series(`documentType=A73&processType=A16&in_Domain=${EIC._CZ}&periodStart=${stamp(d)}&periodEnd=${stamp(d + DAY)}`, d + 6 * DAY < Date.now() ? 6 * H : H / 2)));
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
  for (const [id, list] of stations) if (list.every(u => got.get(u)?.[0] > newest - H)) units[id] = Math.round(list.reduce((a, u) => a + got.get(u)[1], 0) * 10) / 10;
  return Object.keys(units).length ? { units, unitsAt: newest } : { units: {}, unitsAt: null };
}

async function build(asked) {
  const failed = [], base = Math.floor(asked / QH) * QH, from = base - 3 * H, to = base + 2 * QH;
  const [load, made, flow, [eLoad, eMade]] = await Promise.all([
    quarters('Load', from, to), quarters('Generation', from, to, '<para1>all</para1>'), quarters('CrossborderPowerFlows', from, to),
    Promise.all([entsoeLoad(EIC._CZ, from, to).then(r => new Map(r)), entsoeGeneration(EIC._CZ, from, to)])
      .catch(e => { failed.push(e.message); return [new Map(), new Map()]; }),
  ]);
  const complete = t => {
    const l = load.get(t), g = made.get(t), f = flow.get(t);
    return l && g && f && l.Load !== null && l['Load including pumping'] !== null
      && Object.keys(FUEL).every(k => g[k] != null) && Object.keys(BORDERS).every(k => f[k + ' Actual'] != null);
  };
  // Load and flows show a running quarter-hour as the mean so far: take one only once the next has begun, or well after
  // it ended. Generation by type appears only in whole quarter-hours.
  const closed = t => [load, flow].every(m => [...m.keys()].some(k => k > t)) || Date.now() - (t + QH) > 30 * 60000;
  // ENTSO-E's load and generation with ČEPS's border flows. A quarter-hour whose generation lacks some of the fuels the
  // others have is still being published.
  const fuels = Math.max(0, ...[...eMade.values()].map(x => Object.keys(x.gen).length));
  const flowsDone = k => Object.keys(BORDERS).every(n => flow.get(k)?.[n + ' Actual'] != null) && ([...flow.keys()].some(x => x > k) || Date.now() - (k + QH) > 30 * 60000);
  let t = [...eMade.keys()].sort((a, b) => b - a).find(k => k >= from && k <= base && eLoad.has(k) && Object.keys(eMade.get(k).gen).length === fuels && flowsDone(k));
  const own = t === undefined;   // ČEPS's figures throughout
  if (own) t = [...load.keys()].sort((a, b) => b - a).find(k => k >= from && k <= base && complete(k) && closed(k));
  if (t === undefined) throw bad('no complete load, generation and border flows from ENTSO-E or ČEPS in the three hours before ' + iso(asked));

  const f = flow.get(t), g = made.get(t);
  let demand, charge, gen = {};
  if (own) {
    const l = load.get(t);
    demand = Math.round(l.Load); charge = Math.max(0, Math.round(l['Load including pumping'] - l.Load));
    for (const [k, fuel] of Object.entries(FUEL)) gen[fuel] = (gen[fuel] || 0) + Math.max(0, g[k]);
  } else {
    const e = eMade.get(t);
    demand = Math.round(eLoad.get(t)); charge = Math.round(e.charge);
    for (const [fuel, v] of Object.entries(e.gen)) gen[fuel] = Math.max(0, v);
  }
  for (const k in gen) gen[k] = Math.round(gen[k]);
  const borders = Object.entries(BORDERS).map(([name, zone]) => ({ zone: '_CZ', to: zone, mw: Math.round(f[name + ' Actual']), kind: 'metered' }));
  const netImport = sum(borders.map(b => b.mw));

  const [prices, imbalances, station] = await Promise.all([dayAhead(t - 50 * H, t + 26 * H, failed), imbalance(t - 50 * H, t + 26 * H, failed),
    metered(t).catch(e => { failed.push(e.message); return { units: {}, unitsAt: null }; })]);

  const notes = own ? ["ENTSO-E's figures are not available for this time, so these are ČEPS's by plant type. Coal is all its steam plants, which includes some biomass and gas firing; Other is its \"alternative\" and works (autoproducer) plants; Hydro includes pumped storage while generating."] : [];
  const gap = Math.round(sum(Object.values(gen)) - charge - demand + netImport);
  if (Math.abs(gap) > 0.05 * demand) {
    notes.push(`These figures do not balance: supply less demand is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of demand), from the figures as published.`
      + (own && gap < 0 && !g.ApPP ? ' Its column for works (autoproducer) plants reads zero, so some generation may be missing from the figures by type.' : ''));
  }
  if (imbalances.length) notes.push("The imbalance price is ČEPS's early estimate, not the settled price, turned from koruna into euros at the Czech National Bank's rate. Quarter-hours without an estimate are left out.");

  const reply = {
    t, source: `${own ? 'ČEPS' : 'ČEPS via ENTSO-E Transparency Platform and its own service'}; day-ahead: OTE; exchange rate: Czech National Bank`,
    zones: { _CZ: { demand, gen, charge } },
    national: { demand, gen, netImport, co2: null },
    borders,
    prices: prices.length ? { _CZ: prices } : {},
    imbalances: imbalances.length ? { _CZ: imbalances } : {},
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
    e = { at: now, ttl: !live && key < now - 3 * H ? 6 * H : 4 * 60000, done: false };
    const entry = e, drop = () => { if (cache.get(key) === entry) cache.delete(key); };
    e.p = build(live ? now : t).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('cz:', [...new Set(partial)].join('; ')); drop(); }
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
