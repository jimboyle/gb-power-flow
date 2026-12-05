// Slovakia's live figures (docs/COUNTRY.md), served at /api/sk. One zone, _SK. Prices only: demand and gen are null.
// Source: OKTE, the Slovak market operator (no key; no licence or reuse terms found, its site says "All rights
// reserved"). API described at https://www.okte.sk/en/api-documentation/
//   isot.okte.sk/api/v1/dam/results   day-ahead price, € per MWh, quarter-hours (hours before October 2025), known the
//                                     afternoon before
//   iszo.okte.sk/api/v1/SystemImbalance, evaluationType=preliminarydaily
//                                     imbalance settlement price (one price, long or short), and the settlement's metered
//                                     totals; published the next day or later
// Why there are no live figures: SEPS, the transmission system operator, shows load, generation and measured border
// flows only on its Damas Energy public view (https://dae.sepsas.sk/), which refused or timed out every connection when
// this was written (December 2026). The spreadsheets on www.sepsas.sk are monthly totals.
// OKTE's metered totals (tmc: consumption, tms: supply, MWh in the quarter-hour) are quoted in a note but not used as
// demand and gen: they come a day or more late, have no split by fuel (the map would draw it all as "Other" and every
// station idle), and leave out what power stations use before the grid. Their difference, tmc - tms, matched SEPS's
// monthly metered net import to about 1 GWh for July and October 2026.
// No border flows here: the Czech, Polish and Hungarian operators meter those borders, and OKTE gives only the
// day-ahead market's share of them.

const DAM = 'https://isot.okte.sk/api/v1/dam/results';
const SETTLEMENT = 'https://iszo.okte.sk/api/v1/SystemImbalance';
const QH = 900000, H = 3600000;

const iso = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const nap = ms => new Promise(r => setTimeout(r, ms));
const bad = msg => Object.assign(new Error(msg), { code: 502 });
const day = ms => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/Bratislava' });
// the moment a Slovak calendar day starts (UTC+1 in winter, UTC+2 in summer)
function midnight(d) {
  const utc = Date.parse(d + 'T00:00:00Z');
  return [2 * H, H].map(o => utc - o).find(t => day(t) === d && day(t - 1) !== d) ?? utc - H;
}

async function getJson(url) {   // one retry
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(12000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (!Array.isArray(j)) throw new Error('unexpected reply');
      return j;
    } catch (e) { if (i) throw new Error(`${e.message} from ${url.split('?')[0]}`); await nap(800); }
  }
}
// Requests shared between replies: both publications change at most a few times a day, so a reply is kept 15 minutes.
// A failure is not kept.
const kept = new Map();
function memo(url) {
  for (const [k, e] of kept) if (Date.now() - e.at >= 15 * 60000) kept.delete(k);
  let e = kept.get(url);
  if (!e) { e = { at: Date.now(), p: getJson(url) }; kept.set(url, e); e.p.catch(() => { if (kept.get(url) === e) kept.delete(url); }); }
  return e.p;
}

// day-ahead as [[start, €/MWh]], in order, for the delivery days that cover two moments
async function dayAhead(from, to) {
  const rows = await memo(`${DAM}?deliveryDayFrom=${day(from)}&deliveryDayTo=${day(to)}`);
  return rows.filter(r => num(r.price) !== null).map(r => [Date.parse(r.deliveryStart), r.price]).sort((a, b) => a[0] - b[0]);
}
// the preliminary settlement as [[start, period figures]], in order; days not yet evaluated are absent
async function settlement(from, to) {
  const days = await memo(`${SETTLEMENT}?dateFrom=${day(from)}&dateTo=${day(to)}&evaluationType=preliminarydaily`);
  // periods are quarter-hours counted from Slovak midnight: 96 a day, 92 or 100 when the clocks change
  return days.flatMap(d => (d.periods || []).map(p => [midnight(d.date) + (p.period - 1) * QH, p])).sort((a, b) => a[0] - b[0]);
}

async function build(asked, now) {
  const failed = [], base = Math.floor(asked / QH) * QH;
  // asked for around the quarter-hour wanted, so it also covers a figure up to three hours earlier
  const [priceRows, settled] = await Promise.all([
    dayAhead(base - 53 * H, base + 26 * H),
    settlement(base - 53 * H, Math.max(base - 53 * H, Math.min(base + 26 * H, now))).catch(e => { failed.push(e.message); return []; }),
  ]);
  const t = priceRows.map(r => r[0]).filter(s => s <= base && base - s <= 3 * H).at(-1);
  if (t === undefined) throw bad('no OKTE day-ahead price in the three hours before ' + iso(asked));
  const inWindow = r => r[0] >= t - 50 * H && r[0] <= t + 26 * H;
  const prices = priceRows.filter(inWindow);
  const imbalances = settled.filter(r => inWindow(r) && num(r[1].isp) !== null).map(([s, p]) => [s, p.isp, p.isp]);

  const notes = [
    "No Slovak demand or generation is shown: the grid operator SEPS publishes them on its Damas Energy public view, which could not be reached.",
    'Border flows with Czechia, Hungary and Poland are the figures those countries\' grid operators meter. None is shown for Ukraine.',
  ];
  const p = settled.find(r => r[0] === t)?.[1];
  if (p && num(p.tmc) !== null && num(p.tms) !== null) {
    const use = Math.round(p.tmc * 4), made = Math.round(p.tms * 4), net = use - made;
    notes.push(`OKTE's preliminary settlement metering for this quarter-hour: ${use} MW taken from the grids and ${made} MW fed into them, so a net ${net >= 0 ? 'import' : 'export'} of ${Math.abs(net)} MW over all borders. It has no split by fuel and leaves out power stations' own use.`);
  }
  if (failed.length) notes.push("OKTE's imbalance settlement did not answer, so no imbalance price is shown.");
  else if (imbalances.length) notes.push("The imbalance price is OKTE's preliminary daily settlement, published the next day or later.");
  else notes.push("OKTE has not yet published an imbalance price for this period (its preliminary settlement comes the next day or later).");

  const reply = {
    t, source: 'OKTE',
    zones: { _SK: { demand: null, gen: null, charge: 0 } },
    national: null,
    borders: [],
    prices: { _SK: prices },
    imbalances: imbalances.length ? { _SK: imbalances } : {},
    units: {}, unitsAt: null,
    notes,
  };
  return { reply, partial: failed };
}

// Past times are kept 6 hours, live ones 4 minutes. A reply with a failed request in it is not kept.
const cache = new Map();
let lastLive = null;
export function respond(t) {
  const now = Date.now(), live = t == null, key = live ? 'live' : Math.floor(t / QH) * QH;
  for (const [k, e] of cache) if (e.done && now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (!e) {
    e = { at: now, ttl: live ? 4 * 60000 : 6 * H, done: false };
    const entry = e, drop = () => { if (cache.get(key) === entry) cache.delete(key); };
    e.p = build(live ? now : t, now).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('sk:', partial.join('; ')); drop(); }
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
