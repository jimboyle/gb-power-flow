// Slovenia's live figures (docs/COUNTRY.md), served at /api/si. One zone, _SI.
// Sources, all without a key:
//   ELES, the transmission system operator: the CSV export behind two pages of https://www.eles.si/en (no licence
//     statement found). Hourly generation (total, nuclear, thermal, hydro) and load on the transmission network, and the
//     physical flow over each border. An hour appears within about an hour of its end.
//   BSP SouthPool, the market operator: day-ahead price, from the HUPX Labs data service that its day-ahead page embeds,
//     https://labs.hupx.hu (BSP's website terms allow publishing its content if the source is named).
//   Borzen, the market organiser: settled imbalance prices, and the same day-ahead index (SIPX) for older days, from
//     the service behind https://ot.borzen.si/en/Home/Market-data/Imbalance-price (no licence statement found).
//     Published month by month, so they are one to two months behind: live replies have no imbalance price.
//   ENTSO-E Transparency Platform (server/entsoe.mjs), where ELES publishes under EU Regulation 543/2013 (reuse allowed
//     with the source named): output per generating unit (16.1.A), three to four days late. Needs the server's token.
// ELES keeps years of history, so past times work.
// Flow sign: ELES gives a positive flow OUT OF Slovenia (the four borders add up to generation less load). Checked on
// 2026-12-04 against APG's measurement of the Austrian border.

import fs from 'node:fs';
import { EIC, series } from './entsoe.mjs';

const ELES = 'https://www.eles.si/en/';
const LOAD_PAGE = 'load-and-generation/day-ahead-load-forecast', MARKET_PAGE = 'market-data';
const HUPX = 'https://labs.hupx.hu/data/v1/dam_aggregated_trading_data_15min';
const BORZEN = 'https://ot.borzen.si/DesktopModules/Borzen/WebService/MarketData/MarketDataService.asmx/GetPriceDeviation';
const QH = 900000, H = 3600000, DAY = 24 * H;
const BORDERS = { Italy: 'IT', Croatia: 'HR', Austria: 'AT', Hungary: 'HU' };
const HUNGARY_FROM = Date.parse('2022-07-01T00:00:00Z');   // before the Cirkovce–Pince line ELES leaves Hungary empty
const PUMPING = [50, 250];   // MW: Avče's pump takes about 180 MW

const iso = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';
const localFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Ljubljana', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const local = ms => localFmt.format(new Date(ms)).replace(' ', 'T');
const localDay = ms => local(ms).slice(0, 10);
// the moments a Slovenian date and hour can mean: one, two in the repeated autumn hour, none in the skipped spring one
const instants = (day, hour) => { const hm = String(hour).padStart(2, '0') + ':00'; return [2, 1].map(o => Date.parse(`${day}T${hm}:00+0${o}:00`)).filter(x => local(x).startsWith(`${day}T${hm}`)); };
const nextDay = day => new Date(Date.parse(day + 'T12:00:00Z') + DAY).toISOString().slice(0, 10);
const num = v => (v !== undefined && v !== '' && Number.isFinite(+v) ? +v : null);
const sum = a => a.reduce((s, v) => s + v, 0);
const nap = ms => new Promise(r => setTimeout(r, ms));
const bad = msg => Object.assign(new Error(msg), { code: 502 });

async function retry(fn, what) {   // one retry
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) { if (i) throw new Error(`${e.message} from ${what}`); await nap(800); }
  }
}
const send = (url, options = {}) => fetch(url, { ...options, headers: { 'User-Agent': 'power-flow map', ...options.headers }, signal: AbortSignal.timeout(12000) });
async function ok(url, options) { const r = await send(url, options); if (!r.ok) throw new Error('HTTP ' + r.status); return r; }

// Requests are shared and kept for a while; a failure is not kept
const kept = new Map();
function memo(key, ttl, fn) {
  for (const [k, e] of kept) if (Date.now() - e.at >= e.ttl) kept.delete(k);
  let e = kept.get(key);
  if (!e) { e = { at: Date.now(), ttl, p: fn() }; kept.set(key, e); e.p.catch(() => { if (kept.get(key) === e) kept.delete(key); }); }
  return e.p;
}
const age = day => (day < localDay(Date.now() - 2 * DAY) ? 6 * H : 4 * 60000);

// ELES's CSV export for a range of Slovenian days. It is an ASP.NET form: read the page, then post its hidden fields
// back as if the export button had been pressed. Rows come out as { start, column name: text }.
const eles = (page, from, to) => memo(`eles|${page}|${from}|${to}`, age(to), () => retry(async () => {
  const got = await ok(ELES + page), html = await got.text();
  const cookie = got.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  const plain = s => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  const prefix = /(dnn\$ctr\d+\$View\$ctl00\$)btn_exportCSV/.exec(plain(html))?.[1];
  if (!prefix) throw new Error('no export button');
  const form = new FormData();
  for (const [tag] of html.matchAll(/<input[^>]*type="hidden"[^>]*>/g)) {
    const name = /name="([^"]*)"/.exec(tag)?.[1];
    if (name) form.set(name, plain(/value="([^"]*)"/.exec(tag)?.[1] ?? ''));
  }
  const us = day => `${day.slice(5, 7)}.${day.slice(8)}.${day.slice(0, 4)}`;   // the form wants month.day.year
  form.set('__EVENTTARGET', prefix + 'btn_exportCSV'); form.set('__EVENTARGUMENT', '');
  form.set(prefix + 'pckDate', us(to)); form.set(prefix + 'pckDateFrom', us(from)); form.set(prefix + 'pckDateTo', us(to));
  if (html.includes(prefix + 'pckHour')) form.set(prefix + 'pckHour', '0000');
  const text = await (await ok(ELES + page, { method: 'POST', body: form, headers: { cookie, referer: ELES + page } })).text();
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (!/^date;hour;/i.test(lines[0] || '')) throw new Error('unexpected reply');
  const head = lines[0].split(';').map(h => h.toLowerCase());
  return lines.slice(1).map(l => {
    const c = l.split(';').map(v => v.replace(/^'/, ''));   // negative numbers carry a leading apostrophe
    const [m, d, y] = c[0].split('/');
    // H01 is the hour from 00:00 on the Slovenian clock. On the 25-hour autumn day ELES gives only 24 rows: the repeated
    // hour is read as the first one, and the second has no figures.
    const start = instants(`${y}-${m}-${d}`, +c[1].slice(1) - 1).sort((a, b) => a - b)[0];
    return { start, ...Object.fromEntries(head.map((h, i) => [h, c[i]])) };
  }).filter(r => r.start !== undefined);
}, 'ELES ' + page));

// BSP SouthPool's day-ahead price by quarter-hour (since late 2025) as [start, €/MWh]
const bsp = (from, to) => memo(`bsp|${from}|${to}`, to < localDay(Date.now()) ? 6 * H : 15 * 60000, () => retry(async () => {
  const j = await (await ok(`${HUPX}?filter=DeliveryDay__gte__${from},DeliveryDay__lte__${to},Region__eq__SI&limit=1000`)).json();
  if (!Array.isArray(j.data)) throw new Error('unexpected reply');
  return j.data.flatMap(r => {
    const day = r.DeliveryDay.slice(0, 10), midnight = instants(day, 0)[0], quarters = (instants(nextDay(day), 0)[0] - midnight) / QH;
    // products are numbered 1 to 96 by the clock; the repeated autumn hour adds 9B to 12B after 12
    const n = parseInt(r.ProductQH, 10), repeat = /B$/.test(r.ProductQH);
    const i = n - 1 + (quarters === 100 && (repeat || n > 12) ? 4 : quarters === 92 && n > 12 ? -4 : 0);
    return num(r.Price) === null || !(i >= 0) ? [] : [[midnight + i * QH, r.Price]];
  });
}, 'BSP SouthPool (HUPX Labs)'));

// Borzen's settlement table for a range of days: imbalance prices (Cpoz for a surplus, long; Cneg for a shortage,
// short) and SIPX. Months not yet settled answer 400 "No data", which is an empty table.
const borzen = (from, to) => memo(`borzen|${from}|${to}`, 6 * H, () => retry(async () => {
  const r = await send(BORZEN, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept-Language': 'en-US' },
    body: JSON.stringify({ data: { DateFrom: from + 'T00:00:00', DateTo: to + 'T00:00:00', Aggregation: 'Interval', Series: ['Cpoz_', 'Cneg_', 'Sipx'], StatusBO: 1 } }) });
  const text = await r.text();
  if (r.status === 400 && text.includes('No data')) return [];
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const rows = JSON.parse(JSON.parse(text).d);
  if (!Array.isArray(rows)) throw new Error('unexpected reply');
  return rows.map(x => ({ start: Date.parse(x.UtcDate + 'Z'), long: x.Cpoz_, short: x.Cneg_, sipx: x.Sipx }));
}, 'Borzen'));

async function market(t, failed) {
  const lo = t - 50 * H, hi = t + 26 * H, from = localDay(lo), to = localDay(hi);
  const optional = p => p.catch(e => { failed.push(e.message); return []; });
  const [da, settled] = await Promise.all([optional(bsp(from, to)), optional(borzen(from, to))]);
  const inWindow = r => r[0] >= lo && r[0] <= hi, order = (a, b) => a[0] - b[0];
  const prices = new Map(settled.filter(r => num(r.sipx) !== null).map(r => [r.start, r.sipx]));
  for (const [s, v] of da) prices.set(s, v);
  return {
    prices: [...prices].filter(inWindow).sort(order),
    imbalances: settled.filter(r => num(r.long) !== null && num(r.short) !== null).map(r => [r.start, r.long, r.short]).filter(inWindow).sort(order),
  };
}

// ---------- output per generating unit (ENTSO-E 16.1.A). Read through series() rather than the client's units(), which
// mixes a pumped set's consumption into its output. A station is given only when every unit of it has a figure.
let geo = null;
async function metered(t) {
  geo ||= JSON.parse(fs.readFileSync(new URL('../data/geo-si.json', import.meta.url), 'utf8'));
  const DAY = 24 * H, stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const days = new Set([Math.floor((t - 3 * H) / DAY) * DAY, Math.floor(t / DAY) * DAY]);
  const docs = await Promise.all([...days].map(d => series(`documentType=A73&processType=A16&in_Domain=${EIC._SI}&periodStart=${stamp(d)}&periodEnd=${stamp(d + DAY)}`, d + 6 * DAY < Date.now() ? 6 * H : H / 2)));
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
  const failed = [], base = Math.floor(asked / H) * H, from = base - 3 * H;
  const days = [localDay(from), localDay(base)];
  const [load, flow] = await Promise.all([eles(LOAD_PAGE, ...days), eles(MARKET_PAGE, ...days)]);
  const flows = new Map(flow.map(r => [r.start, r]));
  const physical = (f, name) => num(f?.[`physical flows slovenia - ${name.toLowerCase()}`]);
  const complete = l => {
    const f = flows.get(l.start);
    return ['actual_generation', 'actual_load', 'npp', 'thermo', 'hydro'].every(k => num(l[k]) !== null)
      && Object.keys(BORDERS).every(c => physical(f, c) !== null || (c === 'Hungary' && l.start < HUNGARY_FROM));
  };
  const row = load.filter(l => l.start >= from && l.start <= base && complete(l)).sort((a, b) => b.start - a.start)[0];
  if (!row) throw bad('no complete ELES load, generation and border flows in the three hours before ' + iso(asked));

  const t = row.start, f = flows.get(t);
  const demand = Math.round(+row.actual_load), total = +row.actual_generation;
  const gen = { Nuclear: +row.npp, Coal: +row.thermo, Hydro: +row.hydro };
  for (const k in gen) gen[k] = Math.max(0, Math.round(gen[k]));
  const borders = Object.entries(BORDERS).filter(([c]) => physical(f, c) !== null)
    .map(([c, to]) => ({ zone: '_SI', to, mw: Math.round(-physical(f, c)) || 0, kind: 'metered' }));
  const netImport = sum(borders.map(b => b.mw));
  // ELES's total load leaves out pumping, which it does not list: it is what is left of total generation after load and
  // net export
  const left = Math.round(total - demand + netImport), charge = left >= PUMPING[0] && left <= PUMPING[1] ? left : 0;

  const [{ prices, imbalances }, station] = await Promise.all([market(t, failed),
    metered(t).catch(e => { failed.push(e.message); return { units: {}, unitsAt: null }; })]);

  const notes = [
    "These are ELES's figures for the transmission network only. Solar, small hydro and other plants on the distribution networks are in neither generation nor demand: demand is what the transmission network supplies.",
    "Coal is all of ELES's thermal generation, which includes gas and biomass firing. Hydro includes the Avče pumped station while generating.",
    "Nuclear is the whole of the Krško plant. Half its output belongs to Croatia and leaves over the Croatian border.",
  ];
  if (charge) notes.push(`Pumping (${charge} MW, at Avče) is not published: it is ELES's total generation less load and net export.`);
  const parts = sum(Object.values(gen)), extra = Math.round(parts - total);
  if (extra) notes.push(`ELES's nuclear, thermal and hydro figures add up to ${Math.abs(extra)} MW ${extra > 0 ? 'more' : 'less'} than its total generation (${Math.round(total)} MW).`);
  const gap = parts - charge - demand + netImport;
  if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: supply less demand is ${Math.round(gap)} MW (${(100 * gap / demand).toFixed(1)}% of demand), as published by ELES.`);
  if (!imbalances.length) notes.push('Borzen publishes imbalance prices month by month after settlement, so there are none for this time yet.');

  const reply = {
    t, source: 'ELES; day-ahead: BSP SouthPool; imbalance: Borzen; station output: ENTSO-E Transparency Platform',
    zones: { _SI: { demand, gen, charge } },
    national: { demand, gen, netImport, co2: null },
    borders,
    prices: prices.length ? { _SI: prices } : {},
    imbalances: imbalances.length ? { _SI: imbalances } : {},
    ...station,
    notes,
  };
  return { reply, partial: failed };
}

// Past times are kept 6 hours, live and recent ones 4 minutes. A reply with any failed request in it is not kept.
const cache = new Map();
let lastLive = null;
export function respond(t) {
  const now = Date.now(), live = t == null, key = live ? 'live' : Math.floor(t / H) * H;
  for (const [k, e] of cache) if (e.done && now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (!e) {
    e = { at: now, ttl: !live && key < now - 4 * H ? 6 * H : 4 * 60000, done: false };
    const entry = e, drop = () => { if (cache.get(key) === entry) cache.delete(key); };
    e.p = build(live ? now : t).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('si:', [...new Set(partial)].join('; ')); drop(); }
      if (live) lastLive = reply;
      return reply;
    }, err => { drop(); throw bad(err.message); });
    cache.set(key, e);
  }
  if (!live || e.done || !lastLive || now - lastLive.t > 4 * H) return e.p;
  // refreshing the live figures: after 4 s, or if it fails, answer with the last good ones
  const last = lastLive;
  let timer;
  return Promise.race([e.p, new Promise(r => { timer = setTimeout(r, 4000, last); })]).catch(() => last).finally(() => clearTimeout(timer));
}
