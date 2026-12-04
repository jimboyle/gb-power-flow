// Croatia's live figures (docs/COUNTRY.md), served at /api/hr. One zone, _HR.
// Source: HOPS, the Croatian transmission system operator, the feed behind the figures on its home page
// (hops.hr/Home/PowerExchange). No licence is stated for it; HOPS's publications carry "all rights reserved", so ask HOPS
// before relying on it.
//
// The feed is relayed by this server: it sends no CORS header, so a browser page cannot read it. HOPS's web firewall
// rejects some HTTPS requests (those with a browser's name and an Origin header, for one) with an HTML "Request Rejected"
// page. A plain server request got through over HTTPS when this was written (December 2026), so HTTPS is tried first and
// plain HTTP, which has no protection against tampering on the way, only if that fails.
//
// What HOPS's home page says each figure is:
//   Ukupna proizvodnja   total production: metered on the transmission network plus HOPS's estimate for distribution
//   Proizvodnja VE, SE   wind and solar: transmission metered plus distribution estimated (solar without self-consumers)
//   Proizvodnja BS       output of batteries on the transmission network
//   Skladištenje         pumped storage while pumping plus batteries while taking from the grid
//   Opterećenje EES-a    estimated system load
//   Razmjena             metered import from neighbouring operators less export; the country figures use the same sign
//
// No past times: the feed holds only the present moment. (HOPS's daily-load page has today's load by quarter-hour, but no
// generation or flows.) So a past time is answered with 502.
// No prices: CROPEX, the Croatian power exchange, forbids automatic extraction from its website, and HROTE publishes
// imbalance reference prices only as a monthly file some weeks after the month ends.

const FEED = '://hops.hr/Home/PowerExchange';
const BORDERS = { 'Slovenija': 'SI', 'Mađarska': 'HU', 'Srbija i Crna Gora': 'RS', 'Bosna i Hercegovina': 'BA' };
const MIN = 60000, QH = 15 * MIN, H = 60 * MIN;

const sum = a => a.reduce((s, v) => s + v, 0);
const bad = msg => Object.assign(new Error(msg), { code: 502 });
const clock = ms => new Date(ms).toISOString().slice(11, 16) + ' UTC';

async function feed() {   // HTTPS, then HTTP; both tries fit inside the page's 30 s
  const why = [];
  for (const scheme of ['https', 'http']) {
    try {
      const r = await fetch(scheme + FEED, { headers: { 'User-Agent': 'power-flow map', Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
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

export function parse({ scheme, data }, now = Date.now()) {
  const at = zagrebTime(data?.updateTime, now);
  if (!Number.isFinite(at) || !Array.isArray(data.resources)) throw new Error('HOPS feed: unexpected reply');
  if (now - at > 3 * H || at - now > 10 * MIN) throw new Error(`HOPS feed is not current (its time is ${data.updateTime})`);
  const rows = new Map(data.resources.map(r => [r.sourceName, r]));
  const flagged = [];
  const val = name => {
    const r = rows.get(name);
    if (!Number.isFinite(r?.value)) throw new Error(`HOPS feed has no "${name}"`);
    if (r.status) flagged.push(name);
    return Math.round(r.value);
  };
  const demand = val('Opterećenje EES-a'), total = val('Ukupna proizvodnja'), wind = val('Proizvodnja VE'), solar = val('Proizvodnja SE');
  const battery = val('Proizvodnja BS'), storing = val('Skladištenje'), exchange = val('Razmjena');
  if (!(demand > 0 && total > 0)) throw new Error('HOPS feed: load or production is not above zero');

  const Wind = Math.max(0, wind), Solar = Math.max(0, solar), Storage = Math.max(0, battery), rest = total - Wind - Solar - Storage;
  const gen = { Wind, Solar, ...(Storage ? { Storage } : {}), Other: Math.max(0, rest) };
  const charge = Math.max(0, storing);
  const borders = Object.entries(BORDERS).map(([name, to]) => ({ zone: '_HR', to, mw: val(name), kind: 'metered' }));
  const netImport = sum(borders.map(b => b.mw));

  const notes = [
    "HOPS gives total production, wind, solar and batteries only. Other is the total less those: mostly hydro, with the gas, coal, oil and biomass plants, which HOPS does not separate.",
    "Demand is HOPS's estimate of system load. Its production, wind and solar include its estimates for plants on the distribution networks; solar leaves out self-consumers.",
    "The Krško nuclear plant is in Slovenia: Croatia's half of its output arrives over the border and is counted as import, not as Croatian production.",
    "HOPS labels the Serbian border \"Serbia and Montenegro\". Its annual report lists no exchange with Montenegro, so the figure is shown as Serbia's.",
    `A snapshot from HOPS's live feed at ${clock(at)}. No past figures are published in this feed.`,
    'No prices: the Croatian exchange (CROPEX) forbids automatic extraction, and imbalance reference prices (HROTE) come out monthly, weeks later.',
  ];
  if (scheme === 'http') notes.push("This reading came over plain HTTP because HOPS's HTTPS request failed, so it was not protected against tampering on the way.");
  if (rest < 0) notes.push(`HOPS's wind, solar and battery figures exceed its total production by ${-rest} MW; Other is shown as zero.`);
  if (Math.abs(netImport - exchange) > 50) notes.push(`The four border figures add to ${netImport} MW, but HOPS's net exchange is ${exchange} MW.`);
  if (flagged.length) notes.push(`HOPS marks a non-zero status, whose meaning it does not publish, on: ${flagged.join(', ')}.`);
  const gap = sum(Object.values(gen)) - charge - demand + netImport;
  if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: production less storage and load plus imports is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of demand).`);

  return {
    t: Math.floor(at / QH) * QH, source: 'HOPS',
    zones: { _HR: { demand, gen, charge } },
    national: { demand, gen, netImport, co2: null },
    borders, prices: {}, imbalances: {}, units: {}, unitsAt: null, notes,
  };
}

// ---------- the reply cache: 4 minutes; concurrent callers share one fetch; failures are not kept
let current = null, lastGood = null;
function live() {
  if (current && Date.now() - current.at < 4 * MIN) return current.p;
  const entry = current = { at: Date.now() };
  const p = feed().then(f => parse(f)).then(reply => {
    entry.p = Promise.resolve(reply);   // once fresh, later callers get it directly
    return (lastGood = reply);
  }, err => { if (current === entry) current = null; console.warn('hr:', err.message); throw bad(err.message); });
  const old = lastGood;
  if (!old || Date.now() - old.t > 3 * H) return (entry.p = p);
  // a slow or failed refresh answers with the last good figures and finishes behind
  let timer;
  return (entry.p = Promise.race([p, new Promise(r => { timer = setTimeout(r, 4000, old); })]).catch(() => old).finally(() => clearTimeout(timer)));
}

export function respond(t) {
  if (t == null) return live();
  const past = () => bad('No past figures for Croatia: HOPS publishes only the present moment.');
  if (t < Math.floor(Date.now() / QH) * QH - QH) return Promise.reject(past());
  return live().then(r => { if (r.t > t || t - r.t > 3 * H) throw past(); return r; });
}
