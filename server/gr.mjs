// Greece's live figures (docs/COUNTRY.md), served at /api/gr. One zone, _GR: the interconnected mainland system.
// Source: IPTO (ADMIE), the Greek transmission system operator, through its file API
// (https://www.admie.gr/getOperationMarketFilewRange, documented on its "Data File Download API" page). No key. IPTO's
// terms of use (https://www.admie.gr/en/terms-and-services) state no reuse licence; the site is marked (c) IPTO.
//   File SystemRealizationSCADA: one old-style .xls per Greek calendar day, hourly, uncertified SCADA readings of load,
//   pumping, the five borders, the cables to Crete, and the output of each thermal and hydro station, each renewable
//   plant and each battery. IPTO publishes a day at about 06:05 the next morning.
// For times IPTO has not published yet: ENTSO-E Transparency Platform (server/entsoe.mjs; IPTO's own publication there;
// reuse allowed with the source named): load and generation by quarter-hour, about 40 minutes behind; physical flows by
// hour, two to four hours behind; output per station days later. Its generation is wider than IPTO's file: it takes in
// solar on the distribution network.
// Day-ahead price, for every time: ENTSO-E, 12.1.D (the market operator HEnEx's auction). HEnEx's own site is not used.
// IPTO's site blocks quick bursts of requests (HTTP 403, "Web Page Blocked"), so requests go one at a time with a pause
// between them, a day's file is fetched once and kept, and after a block the site is left alone for five minutes.
import fs from 'node:fs';
import { hasToken, EIC, series, latest, load, generation, flow, dayAhead as entsoePrices } from './entsoe.mjs';

const ADMIE = 'https://www.admie.gr/';
const QH = 900000, H = 3600000, GAP = 5000, QUIET = 300000, KEEP = 6 * H, ASK_AGAIN = 10 * 60000;
const PUBLISHED = 6 * H;   // a day's file is not asked for before this long after the day ends (it appears about 06:05)

const nap = ms => new Promise(r => setTimeout(r, ms));
const bad = msg => Object.assign(new Error(msg), { code: 502 });
const athensDay = ms => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/Athens' });
const clock = ms => new Date(ms).toLocaleString('sv-SE', { timeZone: 'Europe/Athens' }).slice(0, 16);
// the moment a Greek calendar day starts (UTC+2 in winter, UTC+3 in summer)
export function athensMidnight(day) {
  const utc = Date.parse(day + 'T00:00:00Z');
  return [3 * H, 2 * H].map(o => utc - o).find(t => athensDay(t) === day && athensDay(t - 1) !== day) ?? utc - 2 * H;
}
const nextDay = day => athensDay(athensMidnight(day) + 36 * H);

// ---------- a reader for the cells of an old binary .xls: the OLE compound file holding a BIFF8 "Workbook" stream
// -> [{ name, rows }], rows[r][c] a number or a string
export function readXls(buf) {
  if (buf.length < 512 || buf.readUInt32BE(0) !== 0xd0cf11e0) throw new Error('not an .xls spreadsheet');
  const size = 1 << buf.readUInt16LE(30), sector = n => buf.subarray((n + 1) * size, (n + 2) * size);
  // the allocation table says which sector follows which; its own sectors are listed in the header and in DIFAT sectors
  const fatAt = [];
  for (let i = 0; i < 109; i++) fatAt.push(buf.readUInt32LE(76 + 4 * i));
  for (let n = buf.readUInt32LE(68), k = buf.readUInt32LE(72); k; k--) { const s = sector(n); for (let i = 0; i < size - 4; i += 4) fatAt.push(s.readUInt32LE(i)); n = s.readUInt32LE(size - 4); }
  const fat = [];
  for (const n of fatAt.slice(0, buf.readUInt32LE(44))) { const s = sector(n); for (let i = 0; i < size; i += 4) fat.push(s.readUInt32LE(i)); }
  const chain = n => { const parts = []; while (n < 0xfffffffa) { if (parts.length > fat.length) throw new Error('broken spreadsheet'); parts.push(sector(n)); n = fat[n]; } return Buffer.concat(parts); };
  const dir = chain(buf.readUInt32LE(48));
  let book = null;
  for (let p = 0; p + 128 <= dir.length; p += 128) if (dir.toString('utf16le', p, p + Math.max(0, dir.readUInt16LE(p + 64) - 2)) === 'Workbook') book = chain(dir.readUInt32LE(p + 116)).subarray(0, dir.readUInt32LE(p + 120));
  if (!book || book.length < 4096) throw new Error('no workbook in the spreadsheet');   // smaller streams are stored otherwise
  const records = [];
  for (let p = 0; p + 4 <= book.length;) { const len = book.readUInt16LE(p + 2); records.push({ at: p, type: book.readUInt16LE(p), data: book.subarray(p + 4, p + 4 + len) }); p += 4 + len; }

  // the shared strings: one record, carried on in CONTINUE records
  const strings = [], sheetsAt = [];
  for (let i = 0; i < records.length; i++) {
    const { type, data } = records[i];
    if (type === 0x85) { const n = data[6], wide = data[7] & 1; sheetsAt.push({ at: data.readUInt32LE(0), name: data.toString(wide ? 'utf16le' : 'latin1', 8, 8 + n * (wide ? 2 : 1)) }); }
    if (type !== 0xfc) continue;
    const parts = [data];
    while (records[i + 1]?.type === 0x3c) parts.push(records[++i].data);
    let k = 0, p = 8;
    const need = () => { while (k < parts.length && p >= parts[k].length) { p -= parts[k].length; k++; } if (k >= parts.length) throw new Error('broken spreadsheet'); };
    const bytes = n => { const out = []; while (n > 0) { need(); const c = parts[k].subarray(p, p + n); out.push(c); p += c.length; n -= c.length; } return Buffer.concat(out); };
    for (let n = data.readUInt32LE(4); n; n--) {
      let cch = bytes(2).readUInt16LE(0), flags = bytes(1)[0], s = '';
      const runs = flags & 8 ? bytes(2).readUInt16LE(0) : 0, ext = flags & 4 ? bytes(4).readUInt32LE(0) : 0;
      while (cch) {
        if (p >= parts[k].length) { need(); flags = bytes(1)[0]; }   // characters carried into a CONTINUE restate their width
        const w = flags & 1 ? 2 : 1, m = Math.min(cch, Math.floor((parts[k].length - p) / w));
        if (!m) throw new Error('broken spreadsheet');
        s += parts[k].toString(w === 2 ? 'utf16le' : 'latin1', p, p + m * w); p += m * w; cch -= m;
      }
      bytes(4 * runs + ext);
      strings.push(s);
    }
  }
  // a number packed into 30 bits: an integer or the top of a double, perhaps in hundredths
  const rk = v => { let x; if (v & 2) x = v >> 2; else { const b = Buffer.alloc(8); b.writeInt32LE(v & ~3, 4); x = b.readDoubleLE(0); } return v & 1 ? x / 100 : x; };
  return sheetsAt.map(({ at, name }) => {
    const rows = [], put = (r, c, v) => { (rows[r] ||= [])[c] = v; };
    for (let i = records.findIndex(r => r.at === at) + 1; i > 0 && i < records.length && records[i].type !== 0x0a; i++) {
      const { type, data: d } = records[i];
      if (type === 0xfd) put(d.readUInt16LE(0), d.readUInt16LE(2), strings[d.readUInt32LE(6)]);
      else if (type === 0x203) put(d.readUInt16LE(0), d.readUInt16LE(2), d.readDoubleLE(6));
      else if (type === 0x27e) put(d.readUInt16LE(0), d.readUInt16LE(2), rk(d.readInt32LE(6)));
      else if (type === 0xbd) for (let p = 4, c = d.readUInt16LE(2); p + 6 <= d.length - 2; p += 6, c++) put(d.readUInt16LE(0), c, rk(d.readInt32LE(p + 2)));
      else if (type === 0x06 && d.readUInt16LE(12) !== 0xffff) put(d.readUInt16LE(0), d.readUInt16LE(2), d.readDoubleLE(6));   // a formula's saved number
      else if (type === 0x204) { const n = d.readUInt16LE(6), wide = d[8] & 1; put(d.readUInt16LE(0), d.readUInt16LE(2), d.toString(wide ? 'utf16le' : 'latin1', 9, 9 + n * (wide ? 2 : 1))); }
    }
    return { name, rows };
  });
}

// ---------- IPTO's file API: one request at a time, GAP apart
let queue = Promise.resolve(), lastCall = 0, quietUntil = 0;
function request(url) {
  const run = async () => {
    for (let i = 0; ; i++) {
      if (Date.now() < quietUntil) throw new Error('IPTO blocked a request a short while ago; not asking again yet');
      await nap(Math.max(0, lastCall + GAP - Date.now()));
      try {
        const r = await fetch(url, { headers: { 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(15000) });
        if (r.status === 403) { quietUntil = Date.now() + QUIET; throw Object.assign(new Error('HTTP 403 (blocked)'), { final: true }); }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return Buffer.from(await r.arrayBuffer());
      } catch (e) {
        if (i || e.final) throw new Error(`${e.message} from ${url.split('?')[0]}`);
      } finally { lastCall = Date.now(); }
    }
  };
  const p = queue.then(run);
  queue = p.catch(() => {});
  return p;
}

// The latest revision of one day's file of a category, as bytes; null if IPTO lists none
export async function iptoFile(category, day) {
  const text = (await request(`${ADMIE}getOperationMarketFilewRange?dateStart=${day}&dateEnd=${day}&FileCategory=${category}`)).toString('utf8');
  if (!text.startsWith('[')) throw new Error('unexpected reply from IPTO\'s file list');
  const stamp = day.replaceAll('-', '');
  const path = JSON.parse(text).map(f => String(f.file_path)).filter(p => p.startsWith(ADMIE) && p.split('/').pop().startsWith(`${stamp}_${category}_`)).sort((a, b) => a.split('/').pop().localeCompare(b.split('/').pop())).at(-1);
  return path ? request(path) : null;
}

// ---------- the realization file's one sheet: labels in column B, hour 1 (00:00 to 01:00 Greek time) in column C. On the
// days the clocks change there are 23 or 25 hours, in order.
const SECTIONS = { 'ΛΙΓΝΙΤΙΚΕΣ ΜΟΝΑΔΕΣ': 'lignite', 'ΠΕΤΡΕΛΑΙΚΕΣ ΜΟΝΑΔΕΣ': 'oil', 'ΜΟΝΑΔΕΣ Φ. ΑΕΡΙΟΥ': 'gas', 'ΥΔΡΟΗΛΕΚΤΡΙΚΕΣ ΜΟΝΑΔΕΣ': 'hydro', 'ΑΝΑΝΕΩΣΙΜΑ': 'res', 'ΑΠΟΘΗΚΕΥΣΗ': 'storage' };
const NEIGHBOURS = { 'ΑΛΒΑΝΙΑ': 'AL', FYROM: 'MK', 'ΒΟΥΛΓΑΡΙΑ': 'BG', 'ΤΟΥΡΚΙΑ': 'TR', 'ΙΤΑΛΙΑ': 'IT' };   // FYROM: North Macedonia
const SUMMARY = ['ΣΥΝΟΛΙΚΟ ΦΟΡΤΙΟ', 'TOTAL PUMPING', 'NET LOAD', 'NET LOAD WITHOUT CRETE',...Object.keys(NEIGHBOURS).flatMap(n => [n + '_IMP', n + '_EXP'])];

export function readDay(buf, day) {
  const sheet = readXls(buf).find(s => s.name === 'System_Production');
  if (!sheet) throw new Error('no System_Production sheet in IPTO\'s file');
  const start = athensMidnight(day), count = Math.round((athensMidnight(nextDay(day)) - start) / H);
  const total = {}, units = {};
  let section = null;
  for (const r of sheet.rows) {
    const label = String(r?.[1] ?? '').trim();
    if (!label) continue;
    if (SECTIONS[label]) { section = SECTIONS[label]; units[section] = []; continue; }
    const v = Array.from({ length: count }, (_, i) => (Number.isFinite(r[2 + i]) ? r[2 + i] : 0));
    if (SUMMARY.includes(label)) total[label] ??= v;
    else if (section) {
      if (/^(TOTAL|ΣΥΝΟΛΟ)/.test(label)) { total[section] = v; section = null; }
      else units[section].push({ name: label, v });
    }
  }
  const missing = [...SUMMARY, 'lignite', 'gas', 'hydro', 'res'].filter(k => !total[k]);
  if (missing.length) throw new Error(`IPTO's file for ${day} lacks ${missing.join(', ')}`);
  return { day, start, count, total, units };
}

// A day's parsed file, or null while IPTO lists none. Kept 6 hours; "none" for 10 minutes; a failure not at all.
const days = new Map();
function dayFile(day) {
  const now = Date.now();
  for (const [k, e] of days) if (now - e.at >= e.ttl) days.delete(k);
  let e = days.get(day);
  if (!e) {
    const entry = { at: now, ttl: KEEP };
    entry.p = iptoFile('SystemRealizationSCADA', day).then(b => { if (!b) { entry.ttl = ASK_AGAIN; return null; } return readDay(b, day); });
    entry.p.catch(() => { if (days.get(day) === entry) days.delete(day); });
    days.set(day, e = entry);
  }
  return e.p;
}

// the renewable plants' names carry IPTO's own tag for all but wind farms
const resFuel = name => (/\(PV\)/.test(name) ? 'Solar' : /\(BM\)/.test(name) ? 'Biomass' : /\(CG\)/.test(name) ? 'Gas' : /\(ΜΥΗΣ\)/.test(name) ? 'Hydro' : 'Wind');

function figures(file, i) {
  const at = list => (list || []).map(u => ({ name: u.name, mw: u.v[i] }));
  const gen = { Wind: 0, Hydro: 0, Gas: 0, Solar: 0, Biomass: 0, Oil: 0, Coal: 0, Storage: 0 };
  const u = file.units;
  for (const [section, fuel] of [['lignite', 'Coal'], ['oil', 'Oil'], ['gas', 'Gas'], ['hydro', 'Hydro']]) for (const x of at(u[section])) gen[fuel] += x.mw;
  for (const x of at(u.res)) gen[resFuel(x.name)] += x.mw;
  let batteryIn = 0;
  for (const x of at(u.storage)) if (x.mw > 0) gen.Storage += x.mw; else batteryIn -= x.mw;
  for (const f in gen) gen[f] = Math.max(0, Math.round(gen[f]));
  // do the plant rows add up to IPTO's own subtotals?
  const off = ['lignite', 'gas', 'hydro', 'res', 'storage'].filter(s => file.total[s] && Math.abs(at(u[s]).reduce((a, x) => a + x.mw, 0) - file.total[s][i]) > 5);
  const tot = k => file.total[k][i];
  return { gen, off, pumping: Math.max(0, tot('TOTAL PUMPING')), batteryIn, demand: Math.round(tot('NET LOAD')), crete: Math.round(tot('NET LOAD') - tot('NET LOAD WITHOUT CRETE')),   // over every cable to Crete (older files have only the AC one)
    borders: Object.entries(NEIGHBOURS).map(([n, to]) => ({ zone: '_GR', to, mw: Math.round(tot(n + '_IMP') - tot(n + '_EXP')), kind: 'metered' })),
    stations: ['lignite', 'oil', 'gas', 'hydro'].flatMap(s => at(u[s])) };
}

let stationIds = null;   // IPTO's row name -> station id, from the geo file (scripts/build_gr.mjs)
function metered(rows) {
  stationIds ||= JSON.parse(fs.readFileSync(new URL('../data/geo-gr.json', import.meta.url), 'utf8')).ipto;
  const units = {}, unknown = [];
  for (const r of rows) {
    const id = stationIds[r.name];
    if (id) units[id] = (units[id] || 0) + r.mw; else if (r.mw > 0.5) unknown.push(r);
  }
  for (const id in units) units[id] = Math.max(0, Math.round(units[id]));
  return { units, unknown };
}

// ---------- IPTO's latest hour at or before `base` (at most three hours before it) among the given Greek days
async function iptoHour(base, wanted) {
  for (const day of wanted) {
    if (Date.now() < athensMidnight(nextDay(day)) + PUBLISHED) continue;
    const file = await dayFile(day);
    if (!file) continue;
    for (let i = file.count - 1; i >= 0; i--) {
      const t = file.start + i * H;
      if (t <= base && t >= base - 3 * H && file.total['ΣΥΝΟΛΙΚΟ ΦΟΡΤΙΟ'][i] > 1000) return { file, i, t };
    }
  }
  return null;
}

async function dayAhead(t, failed) {
  try { return (await entsoePrices(EIC._GR, t - 50 * H, t + 26 * H)).filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H); }
  catch (e) { failed.push(e.message); return []; }
}

// ---------- output per station: ENTSO-E Transparency Platform, 16.1.A (IPTO's own publication; reuse allowed with the source
// named), generating units of 100 MW or more, published half a day or more after the event, so only past moments have it. geo.a73
// (scripts/build_gr.mjs) names the station for a unit whose EIC code is not itself a station's id. Not entsoe.units():
// that adds a pumped-storage unit's consumption series to its output.
let places = null;
async function stationOutput(t, failed) {
  const none = { units: {}, unitsAt: null };
  if (!hasToken() || Date.now() - t < 6 * H) return none;
  places ||= (g => ({ ids: new Set(g.units.map(u => u[0])), a73: g.a73 || {} }))(JSON.parse(fs.readFileSync(new URL('../data/geo-gr.json', import.meta.url), 'utf8')));
  const day = Math.floor(t / (24 * H)) * 24 * H, stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const got = series(`documentType=A73&processType=A16&in_Domain=${EIC._GR}&periodStart=${stamp(day)}&periodEnd=${stamp(day + 24 * H)}`, Date.now() - t > 6 * 24 * H ? 6 * H : H);
  let timer, all;
  try {   // a slow reply is left to finish behind: the client keeps it for the next request
    all = await Promise.race([got, new Promise((_, no) => { timer = setTimeout(no, 15000, new Error('ENTSO-E unit output is slow')); })]);
  } catch (e) { failed.push(e.message); got.catch(() => {}); return none; } finally { clearTimeout(timer); }
  const units = {};
  let unitsAt = null;
  for (const s of all) {
    const id = places.a73[s.unit] || s.unit, p = s.in && places.ids.has(id) ? latest(s.points, t) : null;   // no "in" side: consumption
    if (!p || t - p[0] >= s.step) continue;
    units[id] = (units[id] || 0) + Math.max(0, p[1]);
    unitsAt = unitsAt === null ? p[0] : Math.min(unitsAt, p[0]);
  }
  for (const id in units) units[id] = Math.round(units[id]);
  return { units, unitsAt };
}

// ---------- ENTSO-E, for what IPTO has not published yet
const BORDERS = { AL: EIC.AL, MK: EIC.MK, BG: EIC._BG, TR: EIC.TR, IT: EIC.IT };

async function recent(asked, failed) {
  const base = Math.floor(asked / QH) * QH, from = base - 3 * H, started = Date.now();
  const balance = Promise.all([load(EIC._GR, from, base + QH), generation(EIC._GR, from, base + QH)]);
  // The flows and prices are asked for at the same time. ENTSO-E can take 10 s a request, and the page waits 30 s: what is
  // not in after 24 s is left out of this reply, which is then not kept (the client keeps the late answer for the next one).
  const early = p => { p.catch(() => {}); return p; };
  const spot = early(entsoePrices(EIC._GR, base - 53 * H, base + 26 * H));
  const flows = Object.entries(BORDERS).map(([to, eic]) => [to, early(Promise.all([flow(eic, EIC._GR, base - 8 * H, base + H), flow(EIC._GR, eic, base - 8 * H, base + H)]))]);
  const within = p => new Promise((ok, no) => {
    const timer = setTimeout(no, Math.max(0, started + 24000 - Date.now()), new Error('ENTSO-E is slow'));
    p.then(ok, no).finally(() => clearTimeout(timer));
  });
  const [demandRows, genRows] = await balance;
  const byTime = new Map(demandRows);
  const times = [...genRows.keys()].filter(t => t >= from && t <= base && byTime.has(t)).sort((a, b) => b - a);
  const fuels = t => Object.keys(genRows.get(t).gen).length, most = Math.max(0, ...times.map(fuels));
  const t = times.find(x => fuels(x) === most);   // the newest quarter-hours can still be filling up
  if (t === undefined) return null;
  const demand = Math.round(byTime.get(t)), g = genRows.get(t), charge = Math.round(g.charge);
  const gen = Object.fromEntries(Object.entries(g.gen).map(([f, v]) => [f, Math.max(0, Math.round(v))]));

  // flows are hourly and later than the rest: each border's newest hour, if it ended no more than three hours before t
  const older = [];
  const got = await Promise.all(flows.map(async ([to, both]) => {
    try {
      const [into, out] = await within(both);
      const back = new Map(out), p = latest(into.filter(r => back.has(r[0])), t);
      if (!p || t - p[0] > 4 * H) return null;
      if (t - p[0] >= H) older.push(`${to} ${clock(p[0]).slice(11)}`);
      return { zone: '_GR', to, mw: Math.round(p[1] - back.get(p[0])) + 0, kind: 'metered' };
    } catch (e) { failed.push(e.message); return null; }
  }));
  const borders = got.filter(Boolean), whole = borders.length === Object.keys(BORDERS).length;
  const netImport = whole ? borders.reduce((s, b) => s + b.mw, 0) : null;

  const notes = [
    "IPTO's daily file for this time is not out yet (it appears the next morning): these are IPTO's figures on the ENTSO-E Transparency Platform. Unlike the daily file used for older times, they count solar on the distribution network.",
  ];
  if (older.length) notes.push(`Border flows come later than load and generation: these are for the hour starting (Greek time) ${older.sort().join(', ')}.`);   // sorted: the fetches above finish in any order
  if (!whole) notes.push(`No flow yet for: ${Object.keys(BORDERS).filter(k => !borders.some(b => b.to === k)).join(', ')}.`);
  const gap = Math.round(Object.values(gen).reduce((s, v) => s + v, 0) - charge - demand + borders.reduce((s, b) => s + b.mw, 0));
  if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: supply less demand is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of demand).`);

  const [all, stations] = await Promise.all([within(spot).catch(e => { failed.push(e.message); return []; }), stationOutput(t, failed)]);
  const prices = all.filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H);
  if (Object.keys(stations.units).length) notes.push('Output per station is metered for units of 100 MW or more (ENTSO-E); smaller ones share what is left by capacity.');
  return {
    t, source: 'IPTO via ENTSO-E Transparency Platform',
    zones: { _GR: { demand, gen, charge } },
    national: { demand, gen, netImport, co2: null },
    borders,
    prices: prices.length ? { _GR: prices } : {}, imbalances: {},
    ...stations,
    notes,
  };
}

// IPTO's file where it covers the moment asked; ENTSO-E for newer moments; the day before's file only if ENTSO-E fails
async function build(asked) {
  const base = Math.floor(asked / H) * H, failed = [];
  let found = null, iptoError = null;
  const tryIpto = days => iptoHour(base, days).catch(e => { iptoError = e.message; return null; });
  found = await tryIpto([athensDay(base)]);
  if (!found && hasToken()) {
    const reply = await recent(asked, failed).catch(e => { failed.push(e.message); return null; });
    if (reply) return { reply, partial: failed };
  }
  if (!found && athensDay(base - 3 * H) !== athensDay(base)) found = await tryIpto([athensDay(base - 3 * H)]);
  if (!found) throw bad(`no Greek figures for ${clock(asked)} (Greek time): IPTO lists no realization file with them${[iptoError, ...failed].filter(Boolean).map(m => '; ' + m).join('')}.`);

  const { file, i, t } = found, f = figures(file, i), { units, unknown } = metered(f.stations);
  const charge = Math.round(f.pumping + f.batteryIn), netImport = f.borders.reduce((s, b) => s + b.mw, 0);
  const notes = [
    "These are IPTO's hourly SCADA readings from its daily file, not certified metering.",
    'IPTO\'s figures cover plants on the transmission system. Solar panels and other small generators on the distribution network, much of Greece\'s solar, are in neither generation nor demand.',
    `Demand is IPTO's net load (pumping taken out). It includes ${Math.abs(f.crete)} MW ${f.crete >= 0 ? 'sent to' : 'received from'} Crete over the cable links; Crete's own generation and demand are not in these figures.`,
    'IPTO lists renewable plants one by one: those tagged PV count as solar, BM as biomass, CG (cogeneration) as gas, small hydro as hydro, and all untagged ones as wind.',
  ];
  if (unknown.length) notes.push(`Not on the map's station list, so shared between other stations: ${unknown.map(u => `${u.name} ${Math.round(u.mw)} MW`).join(', ')}.`);
  if (f.off.length) notes.push(`IPTO's plant rows do not add up to its own subtotals for: ${f.off.join(', ')}.`);
  const gap = Math.round(Object.values(f.gen).reduce((s, v) => s + v, 0) - charge - f.demand + netImport);
  if (Math.abs(gap) > 0.05 * f.demand) notes.push(`These figures do not balance: supply less demand is ${gap} MW (${(100 * gap / f.demand).toFixed(1)}% of demand).`);

  const prices = await dayAhead(t, failed);
  const reply = {
    t, source: 'IPTO (ADMIE)' + (prices.length ? ', ENTSO-E Transparency Platform' : ''),
    zones: { _GR: { demand: f.demand, gen: f.gen, charge } },
    national: { demand: f.demand, gen: f.gen, netImport, co2: null },
    borders: f.borders,
    prices: prices.length ? { _GR: prices } : {}, imbalances: {},
    units, unitsAt: null,
    notes,
  };
  return { reply, partial: failed };
}

// Past times are kept 6 hours, live and recent ones 4 minutes. A failure, or a reply with a failed request in it, is not kept.
const cache = new Map();
let lastLive = null;
export function respond(t) {
  const now = Date.now(), live = t == null, key = live ? 'live' : Math.floor(t / QH) * QH;
  for (const [k, e] of cache) if (now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (!e) {
    e = { at: now, ttl: !live && key < now - 3 * H ? KEEP : 4 * 60000, done: false };
    const entry = e, drop = () => { if (cache.get(key) === entry) cache.delete(key); };
    e.p = build(live ? now : t).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('gr:', [...new Set(partial)].join('; ')); drop(); }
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
