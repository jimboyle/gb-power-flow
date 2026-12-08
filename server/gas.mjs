// Gas flows across Europe, per metered point and per border, and the free official gas prices. Not a country module (the
// name is not two letters): server.mjs serves it at /api/gas and /api/gas-prices.
//
//   respond(t, kind)   t: null for the latest, or a gas day ('YYYY-MM-DD', or a moment in ms inside it)
//                      kind 'measured':  ENTSOG "Physical Flow" of the latest complete gas day (yesterday's, D-1)
//                      kind 'scheduled': ENTSOG "Renomination" of the gas day now running: what shippers have booked,
//                                        not meter readings (the day's own physical figures are a running total)
//     -> { t, day, kind, source, points: { key: { name, type, cc, operator, flowGWhd, dir, from?, to? } },
//          borders: { 'NO>DE': GWh/d }, alias: { operator's point key: key }, notes[] }
//   scheduled(t)       respond(t, 'scheduled')
//   prices()           -> { t, prices: [{ source, label, unit: '€/MWh', value, time, was?, rate? }], notes[] }
//
// Flows: ENTSOG Transparency Platform (transparency.entsog.eu/api/v1, no key). Daily only; a gas day runs 06:00 to 06:00
// CET. Figures are energy, kWh/d at gross calorific value as each operator publishes them, so GWh/d = value / 1e6 and no
// calorific value is assumed here. Terms of use (rev. 3): free to download, store and use in good faith with the source
// and the date of extraction named ("ENTSOG TP [DD-MM-YYYY] https://transparency.entsog.eu/": the reply's `source`), and
// without heavy extraction. So every request goes out one at a time, a few seconds apart, asks only for the fields
// used, waits as long as a 503's Retry-After says, and is kept: the two tables of points a day, a past gas day for
// hours, the running day 30 minutes. Visitors never reach ENTSOG.
//
// ---------- Netting: one figure per interconnection, every flow counted once
// ENTSOG publishes a row per operator, point and direction: `entry` into that operator's system, `exit` out of it. Its
// interconnections table says which operators' points meet at one interconnection, and gives it one key: that key names
// the point here (`alias` maps each operator's own point key to it). An interconnection's flow is built in five steps:
//  1. Entry against exit. Each operator's figure is its entry less its exit. Some publish both directions gross and some
//     the net (VIP TTF-THE-H on 6 Dec 2026: Gasunie Deutschland 465 in and 90.5 out, GTS 374.6 out): net, they agree.
//  2. Pipe-in-pipe partners count once. Where ENTSOG names the operator a pipe is shared with (pipeInPipeWithTsoKey),
//     both publish the same whole-pipe figure (Emden: Thyssengas 308.4, Gasunie Deutschland 308.3), so the operator that
//     names a partner is left out whenever the partner has a figure.
//  3. One side per interconnection, never both. Operators of one country at one interconnection add up (OGE and Gasunie
//     Deutschland at Emden). Where both countries publish, the importer's figure is the one used: the side whose own net
//     is an entry. If neither side calls itself the importer, the larger figure is used. Storage, LNG, production and
//     consumer points take the transmission operator's figure, and the facility operator's only when that is missing.
//  4. An operator point that meets two other countries (Gassco's at Emden: Germany and the Netherlands) cannot be shared
//     out: the countries' own figures are used, and it is left out.
//  5. A virtual point is left out where it repeats physical points that still publish. ENTSOG marks the physical points
//     it has retired into a virtual one, but not those that go on publishing beside it (GTS's Dutch-German and
//     Dutch-Belgian points; Oberkappel; "Dornum GASPOOL" beside Dornum), so the figures decide. A point named VIP…, or
//     one with no operator named on its far side, is a repeat if an operator's figure for it equals the sum of some of
//     one operator's figures for other points on the same border (to 0.05 GWh/d or 0.4%), or equals one other point (to 0.5
//     GWh/d or 0.3%). Checked on 6 Dec 2026: Norway to Germany comes to 1,484 GWh/d and Belgium to Germany to 708, the
//     Bundesnetzagentur's figures for that day; without steps 2 and 5 Norway to Germany is 3,279.
// Flows between operators inside one country, and virtual trading points, are not points on the map and are left out.
// `borders` holds each pair of countries once, written in the direction the gas went ('NO>DE'), so never negative.
// `dir` is the direction at the grid of `cc`: entry is into its transmission grid. Country codes are ENTSOG's, as in
// data/gas.json: ISO 3166 but for Britain, which is UK.
//
// Prices: the free official ones only, each named by its publisher. Exchange hub prices (TTF, THE, PEG, NBP indices) are
// licensed and never shown; columns that repeat an exchange's index (ACER's benchmark spread, Energinet's EEX and THE
// columns, THE's Gastagesindex) are left out too.
//   ACER              LNG price assessment, EUR/MWh, working days (aegis.acer.europa.eu/terminal). A delivered LNG price,
//                     not a hub price. ACER's legal notice allows reuse with the Agency named as the source.
//   National Gas      Britain's System Average Price and System Marginal Prices, p/kWh, per gas day
//                     (data.nationalgas.com). No data licence is stated. Converted at the European Central Bank's
//                     reference rate for that day (the last one published before it, at weekends).
//   Energinet         Denmark's neutral gas price and marginal balancing prices, DKK/kWh, per gas day (Energi Data
//                     Service, CC BY 4.0, "Source: Energinet"). Converted at Energinet's own rate, published in the
//                     same row. About one call a minute is allowed, shared with server/dk.mjs: asked every six hours.
//   Trading Hub Europe  Germany's final imbalance prices, EUR/MWh, per gas day. From the feed behind THE's own prices
//                     page (the documented XML interface fails its TLS check); THE's disclaimer asks for consent before
//                     its website material is used elsewhere.
//   ECB               euro foreign exchange reference rates (free to reuse with the source named).
import { bad, nap, numeric } from './util.mjs';
import { lastGoodMemo } from './nordic.mjs';

const H = 3600000, DAY = 24 * H;
const memo = lastGoodMemo('gas', 60);   // concurrent callers share one fetch; a failed refresh answers with the last good value
const r3 = v => Math.round(v * 1000) / 1000;

// ---------- gas days
const berlin = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' });
const shift = (day, n) => new Date(Date.parse(day + 'T12:00:00Z') + n * DAY).toISOString().slice(0, 10);
// the gas day a moment falls in: it starts at 06:00 Central European time
export function gasDay(ms) {
  const p = Object.fromEntries(berlin.formatToParts(new Date(ms)).map(x => [x.type, x.value])), day = `${p.year}-${p.month}-${p.day}`;
  return +p.hour < 6 ? shift(day, -1) : day;
}
const credit = ms => { const d = new Date(ms).toISOString(); return `ENTSOG TP [${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}] https://transparency.entsog.eu/`; };

// ---------- ENTSOG: one request at a time, 2 s apart, answered with the rows. Its API answers 503 "Too many exports are running" with Retry-After
// (60 s seen) when calls come close together: that wait is kept, twice at most.
const TP = 'https://transparency.entsog.eu/api/v1/', GAP = 2000;
let line = Promise.resolve(), lastCall = -Infinity;
function entsog(path) {
  const run = async () => {
    for (let i = 0; ; i++) {
      await nap(Math.max(0, lastCall + GAP - Date.now()));
      let r;
      try { r = await fetch(TP + path, { headers: { 'User-Agent': 'power-flow map', Accept: 'application/json' }, signal: AbortSignal.timeout(50000) }); }
      catch (e) { throw new Error(`${e.message} from ENTSOG ${path.split('?')[0]}`); }
      finally { lastCall = Date.now(); }
      if ((r.status === 503 || r.status === 429) && i < 2) { await r.text(); await nap(Math.min(90, Number(r.headers.get('retry-after')) || 60) * 1000); continue; }
      if (!r.ok) throw new Error(`ENTSOG answered ${r.status} for ${path.split('?')[0]}`);
      return Object.values(await r.json()).find(Array.isArray);   // the rows: their key's spelling varies with the query
    }
  };
  const p = line.then(run, run);
  line = p.catch(() => {});
  return p;
}

// ---------- the points: ENTSOG's interconnections (which operator's point meets which, in which countries, on what kind
// of system) and its pipe-in-pipe partners. Both change rarely: read once a day.
const KINDS = { Storage: 'storage', 'LNG Terminals': 'lng', Production: 'production', Distribution: 'distribution', 'Final Consumers': 'consumers' };
const IC_FIELDS = 'pointKey,pointLabel,' + ['from', 'to'].flatMap(s => ['CountryKey', 'OperatorKey', 'OperatorLabel', 'PointKey', 'InfrastructureTypeLabel'].map(f => s + f)).join(',');
const model = () => memo('points', DAY, async () => {
  const ic = await entsog(`interconnections?limit=-1&fields=${IC_FIELDS}`);
  const opd = await entsog('operatorpointdirections?limit=-1&fields=operatorKey,pointKey,pipeInPipeWithTsoKey');
  if (!Array.isArray(ic) || !ic.length || !Array.isArray(opd)) throw new Error('ENTSOG sent no interconnections');
  const partner = new Map();   // an operator's point -> the operator's point it shares a pipe with
  for (const x of opd) if (x.pipeInPipeWithTsoKey) partner.set(`${x.operatorKey}|${x.pointKey}`, x.pipeInPipeWithTsoKey.replace('/', '|'));
  const points = new Map();
  for (const x of ic) {
    if (!x.pointKey || x.pointKey.startsWith('VTP')) continue;   // virtual trading points carry trades, not gas
    let p = points.get(x.pointKey);
    if (!p) points.set(x.pointKey, p = { key: x.pointKey, name: (x.pointLabel || x.pointKey).trim(), kinds: new Set(), ends: new Map() });
    for (const [me, far] of [['from', 'to'], ['to', 'from']]) {
      const infra = x[me + 'InfrastructureTypeLabel'], op = x[me + 'OperatorKey'], pt = x[me + 'PointKey'];
      if (infra && infra !== 'Transmission') p.kinds.add(infra);
      if (!op || !pt) continue;
      const k = `${op}|${pt}`;
      let e = p.ends.get(k);
      if (!e) p.ends.set(k, e = { k, pt, cc: x[me + 'CountryKey'], operator: (x[me + 'OperatorLabel'] || op).trim(), grid: infra === 'Transmission', meets: new Set(), lone: false, partner: partner.get(k) });
      if (x[far + 'CountryKey']) e.meets.add(x[far + 'CountryKey']);
      if (!x[far + 'OperatorKey']) e.lone = true;   // no operator named on the far side
    }
  }
  for (const p of points.values()) {
    for (const e of p.ends.values()) e.abroad = [...e.meets].filter(c => c !== e.cc);
    const kind = Object.keys(KINDS).find(k => p.kinds.has(k));
    p.type = kind ? KINDS[kind] : [...p.ends.values()].some(e => e.abroad.length) ? 'border' : 'internal';
    p.ends = [...p.ends.values()];
  }
  return [...points.values()].filter(p => p.type !== 'internal' && p.ends.length);
});

// ---------- one indicator for one gas day: 'operator|point|direction' -> GWh/d. A blank value is no figure, not zero.
function rows(indicator, day) {
  const age = (Date.parse(gasDay(Date.now())) - Date.parse(day)) / DAY;   // 0: the running day
  return memo(`${indicator}|${day}`, age <= 0 ? H / 2 : age <= 2 ? 2 * H : 12 * H, async () => {
    const got = await entsog(`operationalData?indicator=${encodeURIComponent(indicator)}&periodType=day&from=${day}&to=${day}&timezone=CET&limit=-1&fields=operatorKey,pointKey,directionKey,value,unit,periodFrom`);
    if (!Array.isArray(got)) throw new Error(`ENTSOG sent no ${indicator} rows for ${day}`);
    const v = new Map(), blank = new Map();
    let listed = 0;
    for (const r of got) {
      if (!r.operatorKey || !r.pointKey) continue;
      listed++;
      const k = `${r.operatorKey}|${r.pointKey}|${r.directionKey}`, n = numeric(r.value), cc = r.operatorKey.slice(0, 2);
      blank.set(cc, (blank.get(cc) ?? true) && n === null);
      if (n === null || r.unit !== 'kWh/d') continue;
      if (!v.has(k) || String(r.periodFrom).startsWith(day)) v.set(k, n / 1e6);   // a row of the day itself over a neighbour's
    }
    return { v, listed, at: Date.now(), silent: [...blank].filter(([, b]) => b).map(([cc]) => cc).sort() };
  });
}

// ---------- netting (the five steps in the header)
const said = n => (Math.abs(n) >= 100 ? Math.round(n) : Math.round(n * 10) / 10);
function net(points, v) {
  const figure = k => { const a = v.get(k + '|entry'), b = v.get(k + '|exit'); return a === undefined && b === undefined ? null : (a || 0) - (b || 0); };   // step 1
  const out = {}, alias = {}, notes = [], gaps = [], byPair = new Map();
  for (const p of points) {
    const ends = p.ends.map(e => ({ ...e, n: figure(e.k) })).filter(e => e.n !== null && !(e.partner && figure(e.partner) !== null));   // step 2
    if (!ends.length) continue;
    const side = list => (list.length ? { n: list.reduce((s, e) => s + e.n, 0), cc: list[0].cc, operator: [...new Set(list.map(e => e.operator))].join(' + ') } : null);
    if (p.type !== 'border') {   // step 3, a facility: the grid's figure, or the facility's turned round
      const grid = side(ends.filter(e => e.grid)), s = grid || side(ends.filter(e => !e.grid));
      const n = grid ? s.n : -s.n;
      out[p.key] = { name: p.name, type: p.type, cc: s.cc, operator: s.operator, flowGWhd: r3(Math.abs(n)), dir: n >= 0 ? 'entry' : 'exit' };
      continue;
    }
    const pairs = new Map();
    for (const e of ends) {
      if (e.abroad.length === 1) { const key = [e.cc, e.abroad[0]].sort().join('>'); (pairs.get(key) || pairs.set(key, []).get(key)).push(e); }
      else if (e.abroad.length > 1 && Math.abs(e.n) >= 1) gaps.push({ p, e });   // step 4
    }
    for (const [key, list] of pairs) {
      const [A, B] = key.split('>'), a = side(list.filter(e => e.cc === A)), b = side(list.filter(e => e.cc === B));
      // step 3: the flow from A to B as B measures it (its net entry) and as A does (its net exit)
      const use = !a ? b : !b ? a : b.n > 0 ? b : a.n > 0 ? a : Math.abs(b.n) >= Math.abs(a.n) ? b : a;
      const f = use === b ? b.n : -a.n;
      if (a && b && Math.abs(a.n + b.n) > Math.max(5, 0.1 * Math.max(Math.abs(a.n), Math.abs(b.n)))) notes.push([Math.abs(a.n + b.n), `${p.name}: ${a.operator} (${A}) has ${said(Math.abs(a.n))} GWh/d ${a.n >= 0 ? 'in' : 'out'}, ${b.operator} (${B}) ${said(Math.abs(b.n))} ${b.n >= 0 ? 'in' : 'out'}; ${use.operator}'s figure is used`]);
      const views = new Map();   // the flow from A to B as each operator has it
      for (const e of list) views.set(e.operator, (views.get(e.operator) || 0) + (e.cc === A ? -e.n : e.n));
      const part = { p, key, f, from: f >= 0 ? A : B, to: f >= 0 ? B : A, cc: use.cc, operator: use.operator, dir: use.n >= 0 ? 'entry' : 'exit', views, virtual: /^(VIP\b|VIRTUAL)/i.test(p.name) || list.every(e => e.lone) };
      (byPair.get(key) || byPair.set(key, []).get(key)).push(part);
    }
  }
  // step 5: a virtual point that repeats physical ones. Either operator's figure for the virtual point is tried against
  // sums of one operator's figures for the other points: one operator's own figures agree almost to the rounding (GTS's
  // virtual points against GTS's physical ones; on 10 Nov 2026 it was Fluxys's figure for VIP BENE that matched them,
  // GTS's own being 8% out). Then, for a virtual point whose operator publishes nothing else on that border (OGE's VIP
  // Oberkappel), one other point carrying the same flow.
  const repeats = new Set();
  for (const list of byPair.values()) {
    for (const vip of list.filter(x => x.virtual && Math.abs(x.f) >= 1)) {
      const rest = list.filter(x => x !== vip && !repeats.has(x));
      let same = null;
      for (const operator of new Set(rest.flatMap(x => [...x.views.keys()]))) {
        const own = rest.filter(x => Math.abs(x.views.get(operator) ?? 0) >= 0.01).sort((x, y) => Math.abs(y.views.get(operator)) - Math.abs(x.views.get(operator))).slice(0, 14);
        for (const f of vip.views.values()) {
          if (Math.abs(f) < 1) continue;
          const slack = Math.max(0.05, 0.004 * Math.abs(f));
          for (let m = 1; m < 1 << own.length && !same; m++) {
            let sum = 0;
            for (let i = 0; i < own.length; i++) if (m >> i & 1) sum += own[i].views.get(operator);
            if (Math.abs(sum - f) <= slack) same = own.filter((x, i) => m >> i & 1);
          }
        }
        if (same) break;
      }
      same ||= rest.filter(x => Math.abs(x.f - vip.f) <= Math.max(0.5, 0.003 * Math.abs(vip.f))).slice(0, 1);
      if (!same.length) continue;
      repeats.add(vip);
      notes.push([0, `${vip.p.name} (${said(Math.abs(vip.f))} GWh/d) repeats ${same.map(x => x.p.name).join(', ')}: counted there`]);
    }
  }
  const borders = {};
  for (const [key, list] of byPair) {
    const kept = list.filter(x => !repeats.has(x));
    if (!kept.length) continue;
    const total = kept.reduce((s, x) => s + x.f, 0), [A, B] = key.split('>');
    borders[total >= 0 ? `${A}>${B}` : `${B}>${A}`] = r3(Math.abs(total));
    for (const x of kept) {
      const one = { name: x.p.name, type: 'border', cc: x.cc, operator: x.operator, flowGWhd: r3(Math.abs(x.f)), dir: x.dir, from: x.from, to: x.to };
      const had = out[x.p.key];   // an interconnection of three countries (Emden, Luhamaa): the largest border, the rest in `parts`
      if (!had) out[x.p.key] = one;
      else {
        const parts = [...(had.parts || [{ from: had.from, to: had.to, flowGWhd: had.flowGWhd }]), { from: one.from, to: one.to, flowGWhd: one.flowGWhd }];
        out[x.p.key] = { ...(one.flowGWhd > had.flowGWhd ? one : had), parts };
      }
    }
  }
  for (const { p, e } of gaps) if (!out[p.key]) notes.push([Math.abs(e.n), `${p.name}: ${e.operator}'s ${said(Math.abs(e.n))} GWh/d meets ${e.abroad.join(' and ')} and is not given to either`]);
  for (const p of points) if (out[p.key]) for (const e of p.ends) if (e.pt !== p.key) alias[e.pt] = p.key;
  return { points: out, borders, alias, notes: notes.sort((x, y) => y[0] - x[0]).map(x => x[1]) };
}

// ---------- the reply
const KIND = { measured: 'Physical Flow', scheduled: 'Renomination' };
export async function respond(t = null, kind = 'measured') {
  try {
    if (!KIND[kind]) throw new Error(`no such view: ${kind}`);
    const now = Date.now(), today = gasDay(now), notes = [];
    let day = t === null ? (kind === 'measured' ? shift(today, -1) : today) : typeof t === 'number' ? gasDay(t) : String(t);
    if (!/^\d{4}-\d\d-\d\d$/.test(day) || Number.isNaN(Date.parse(day)) || day > shift(today, 1) || day < shift(today, -5 * 365)) throw new Error(`no gas day ${day}: ENTSOG holds five years, to tomorrow`);
    const points = await model();
    let got = await rows(KIND[kind], day);
    // Yesterday's figures arrive through the morning (most by mid-afternoon CET). Until most rows are in, the day before stands.
    if (t === null && kind === 'measured' && got.v.size < 0.6 * got.listed) {
      notes.push(`Gas day ${day} is not all in yet (${got.v.size} of ${got.listed} rows): this is ${shift(day, -1)}`);
      day = shift(day, -1); got = await rows(KIND[kind], day);
    }
    if (!got.v.size) throw new Error(`ENTSOG has no ${kind} flows for gas day ${day}`);
    const n = net(points, got.v);
    if (kind === 'scheduled') notes.push('Scheduled flows are renominations: what shippers have booked for the gas day, not meter readings');
    if (got.silent.length) notes.push(`No figures${day >= shift(today, -1) ? ' yet' : ''} from operators in ${got.silent.join(', ')}`);
    return { t: got.at, day, kind, source: credit(got.at), points: n.points, borders: n.borders, alias: n.alias, notes: [...notes, ...n.notes.slice(0, 12)] };
  } catch (e) { throw bad(e.message); }
}
export const scheduled = (t = null) => respond(t, 'scheduled');

// ---------- prices
const get = async (url, as = 'text', init = {}) => {
  const r = await fetch(url, { ...init, headers: { 'User-Agent': 'power-flow map', ...init.headers }, signal: AbortSignal.timeout(25000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const body = await r.text();
  if (!body.trim()) throw new Error('an empty reply');   // Energinet's answer to a call over its limit
  return as === 'json' ? JSON.parse(body) : body;
};
const csv = text => text.trim().split(/\r?\n/).map(l => [...l.matchAll(/("([^"]*)"|[^,]*)(,|$)/g)].slice(0, -1).map(m => (m[2] ?? m[1]).trim()));
const ymd = ms => new Date(ms).toISOString().slice(0, 10);
const price = (source, label, value, time, more) => ({ source, label, unit: '€/MWh', value: r3(value), time, ...more });
const read = (key, ttl, fn) => memo(key, ttl, async () => ({ at: Date.now(), list: await fn() }));   // kept with the moment it was read

// ECB reference rates of the last 90 days: { day: { GBP: pounds for one euro } }
const ecb = () => memo('ecb', 6 * H, async () => {
  const out = {};
  for (const d of (await get('https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml')).split(/<Cube\s+time=/).slice(1)) {
    const day = /^['"](\d{4}-\d\d-\d\d)/.exec(d)?.[1], gbp = /currency=['"]GBP['"]\s+rate=['"]([\d.]+)/.exec(d)?.[1];
    if (day && +gbp > 0) out[day] = +gbp;
  }
  if (!Object.keys(out).length) throw new Error('no rates in the file');
  return out;
});
const SOURCES = {
  // date, north-west Europe, south Europe, EU, spread to the benchmark (left out: it is built from an exchange's settlements); newest first
  ACER: () => read('acer', H, async () => {
    const row = csv(await get('https://aegis.acer.europa.eu/terminal/price_assessments/historical_data')).find(r => /^\d{4}-\d\d-\d\d$/.test(r[0]) && numeric(r[3]) !== null);
    if (!row) throw new Error('no assessment in the file');
    return [['EU', 3], ['north-west Europe', 1], ['south Europe', 2]].filter(([, i]) => numeric(row[i]) !== null)
      .map(([where, i]) => price('ACER', `LNG price assessment, ${where} (delivered LNG, not a hub price)`, +row[i], row[0]));
  }),
  // "Applicable At, Applicable For, Data Item, Value, …": one row per gas day and item, p/kWh. 1 p/kWh is £10/MWh.
  'National Gas': () => read('sap', H, async () => {
    const now = Date.now(), d = ms => ymd(ms), rates = await ecb(), days = Object.keys(rates).sort();
    const text = await get(`https://data.nationalgas.com/api/find-gas-data-download?applicableFor=Y&dateFrom=${d(now - 6 * DAY)}&dateTo=${d(now)}&dateType=GASDAY&latestFlag=Y&ids=PUBOB603,PUBOB604,PUBOB605&type=CSV`);
    const out = [];
    for (const [item, label] of [['SAP', 'Britain: System Average Price'], ['SMP Buy', 'Britain: System Marginal Price, buy'], ['SMP Sell', 'Britain: System Marginal Price, sell']]) {
      const last = csv(text).filter(r => r[2]?.startsWith(item + ',') && numeric(r[3]) !== null && /^\d\d\/\d\d\/\d{4}$/.test(r[1]))
        .map(r => [r[1].split('/').reverse().join('-'), +r[3]]).sort((a, b) => (a[0] < b[0] ? 1 : -1))[0];
      const rateDay = last && days.filter(x => x <= last[0]).at(-1);
      if (rateDay) out.push(price('National Gas', label, last[1] * 10 / rates[rateDay], last[0], { was: `${last[1]} p/kWh`, rate: `ECB reference rate of ${rateDay}: £${rates[rateDay]} to the euro` }));
    }
    if (!out.length) throw new Error('no price in the file');
    return out;
  }),
  // Energinet's own prices only. ExchangeRateEUR_DKK is kroner for 100 euro.
  Energinet: () => read('energinet', 6 * H, async () => {
    const r = (await get('https://api.energidataservice.dk/dataset/GasDailyBalancingPrice?limit=5&sort=GasDay%20DESC', 'json')).records?.find(r => numeric(r.NeutralGasPriceDKK_kWh) !== null && r.ExchangeRateEUR_DKK > 0);
    if (!r) throw new Error('no price in the reply');
    const rate = r.ExchangeRateEUR_DKK / 100;
    return [['NeutralGasPriceDKK_kWh', 'Denmark: neutral gas price'], ['MarginalSalePriceDKK_kWh', 'Denmark: marginal balancing price, sale'], ['MarginalPurchasePriceDKK_kWh', 'Denmark: marginal balancing price, purchase']]
      .filter(([f]) => numeric(r[f]) !== null)
      .map(([f, label]) => price('Energinet', label, r[f] * 1000 / rate, String(r.GasDay).slice(0, 10), { was: `${r[f]} DKK/kWh`, rate: `Energinet's own rate: ${r3(rate)} kroner to the euro` }));
  }),
  // final prices per gas day, EUR/MWh; the dates in the address are month-day-year
  'Trading Hub Europe': () => read('the', H, async () => {
    const mdy = ms => { const d = ymd(ms); return `${d.slice(5, 7)}-${d.slice(8, 10)}-${d.slice(0, 4)}`; }, now = Date.now();
    const list = await get(`https://api.tradinghub.eu/api/website/evoq/GetAusgleichsenergieFinalTabelle?DatumStart=${mdy(now - 8 * DAY)}&DatumEnde=${mdy(now + DAY)}`, 'json');
    const r = (Array.isArray(list) ? list : []).filter(r => numeric(r.preisAusgleichsenergiePositiv) !== null && numeric(r.preisAusgleichsenergieNegativ) !== null).sort((a, b) => (a.gastag < b.gastag ? 1 : -1))[0];
    if (!r) throw new Error('no price in the reply');
    const day = String(r.gastag).slice(0, 10);
    return [price('Trading Hub Europe', 'Germany: imbalance price, positive balancing energy', r.preisAusgleichsenergiePositiv, day),
      price('Trading Hub Europe', 'Germany: imbalance price, negative balancing energy', r.preisAusgleichsenergieNegativ, day)];
  }),
};
// One source failing leaves the others standing, with a note; all failing is a failure. t: when the newest was read.
export async function prices() {
  const notes = [], got = (await Promise.all(Object.entries(SOURCES).map(([name, source]) => source().catch(e => { notes.push(`${name}: ${e.message}`); return null; })))).filter(Boolean);
  if (!got.length) throw bad('no gas price source answered: ' + notes.join('; '));
  return { t: Math.max(...got.map(g => g.at)), prices: got.flatMap(g => g.list), notes };
}
