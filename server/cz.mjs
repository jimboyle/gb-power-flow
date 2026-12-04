// Czechia's live figures (docs/COUNTRY.md), served at /api/cz. One zone, _CZ.
// Sources, all without a key:
//   ČEPS, the transmission system operator: its SOAP data service, https://www.ceps.cz/_layouts/CepsData.asmx (no
//     licence statement found). Quarter-hour means of generation by plant type, load with and without pumping, and the
//     physical flow to each neighbouring operator; the estimated imbalance price in koruna. Load and flows come by the minute, about 7 minutes behind; generation by
//     type comes in whole quarter-hours, about 30 to 45 minutes after each one starts, and sets the lag of the reply.
//   OTE, the market operator: day-ahead price in euros, from the data behind the chart on https://www.ote-cr.cz (no
//     licence statement found). Quarter-hours since October 2025, hours before.
//   ČNB, the Czech National Bank: the daily koruna/euro fixing, https://api.cnb.cz (no licence statement found).
// ČEPS keeps years of history, so past times work.
// Flow sign: ČEPS gives a positive flow INTO Czechia. Checked on 2026-12-04 against PSE's measurement of the Polish
// border and OKTE's flow to Slovakia, which agree in direction.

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

async function build(asked) {
  const failed = [], base = Math.floor(asked / QH) * QH, from = base - 3 * H, to = base + 2 * QH;
  const [load, made, flow] = await Promise.all([
    quarters('Load', from, to), quarters('Generation', from, to, '<para1>all</para1>'), quarters('CrossborderPowerFlows', from, to),
  ]);
  const complete = t => {
    const l = load.get(t), g = made.get(t), f = flow.get(t);
    return l && g && f && l.Load !== null && l['Load including pumping'] !== null
      && Object.keys(FUEL).every(k => g[k] != null) && Object.keys(BORDERS).every(k => f[k + ' Actual'] != null);
  };
  // Load and flows show a running quarter-hour as the mean so far: take one only once the next has begun, or well after
  // it ended. Generation by type appears only in whole quarter-hours.
  const closed = t => [load, flow].every(m => [...m.keys()].some(k => k > t)) || Date.now() - (t + QH) > 30 * 60000;
  const t = [...load.keys()].sort((a, b) => b - a).find(k => k >= from && k <= base && complete(k) && closed(k));
  if (t === undefined) throw bad('no complete ČEPS load, generation and border flows in the three hours before ' + iso(asked));

  const l = load.get(t), g = made.get(t), f = flow.get(t);
  const demand = Math.round(l.Load), charge = Math.max(0, Math.round(l['Load including pumping'] - l.Load));
  const gen = {};
  for (const [k, fuel] of Object.entries(FUEL)) gen[fuel] = (gen[fuel] || 0) + Math.max(0, g[k]);
  for (const k in gen) gen[k] = Math.round(gen[k]);
  const borders = Object.entries(BORDERS).map(([name, zone]) => ({ zone: '_CZ', to: zone, mw: Math.round(f[name + ' Actual']), kind: 'metered' }));
  const netImport = sum(borders.map(b => b.mw));

  const [prices, imbalances] = await Promise.all([dayAhead(t - 50 * H, t + 26 * H, failed), imbalance(t - 50 * H, t + 26 * H, failed)]);

  const notes = ["Generation is ČEPS's by plant type. Coal is all its steam plants, which includes some biomass and gas firing; Other is its \"alternative\" and works (autoproducer) plants; Hydro includes pumped storage while generating."];
  const gap = Math.round(sum(Object.values(gen)) - charge - demand + netImport);
  if (Math.abs(gap) > 0.05 * demand) {
    notes.push(`These figures do not balance: supply less demand is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of demand), as published by ČEPS.`
      + (gap < 0 && !g.ApPP ? ' Its column for works (autoproducer) plants reads zero, so some generation may be missing from the figures by type.' : ''));
  }
  if (imbalances.length) notes.push("The imbalance price is ČEPS's early estimate, not the settled price, turned from koruna into euros at the Czech National Bank's rate. Quarter-hours without an estimate are left out.");

  const reply = {
    t, source: 'ČEPS; day-ahead: OTE; exchange rate: Czech National Bank',
    zones: { _CZ: { demand, gen, charge } },
    national: { demand, gen, netImport, co2: null },
    borders,
    prices: prices.length ? { _CZ: prices } : {},
    imbalances: imbalances.length ? { _CZ: imbalances } : {},
    units: {}, unitsAt: null,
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
