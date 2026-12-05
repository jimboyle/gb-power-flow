// Greece's live figures (docs/COUNTRY.md), served at /api/gr. One zone, _GR: the interconnected mainland system.
// Source: IPTO (ADMIE), the Greek transmission system operator, through its file API
// (https://www.admie.gr/getOperationMarketFilewRange, documented on its "Data File Download API" page). No key. IPTO's
// terms of use (https://www.admie.gr/en/terms-and-services) state no reuse licence; the site is marked (c) IPTO.
//   File SystemRealizationSCADA: one old-style .xls per Greek calendar day, hourly, uncertified SCADA readings of load,
//   pumping, the five borders, the cables to Crete, and the output of each thermal and hydro station, each renewable
//   plant and each battery. IPTO publishes a day at about 06:05 the next morning, so there are never live figures.
// No day-ahead price: the market operator HEnEx forbids redistributing its data without written consent.
// IPTO's site blocks quick bursts of requests (HTTP 403, "Web Page Blocked"), so requests go one at a time with a pause
// between them, a day's file is fetched once and kept, and after a block the site is left alone for five minutes.
import fs from 'node:fs';

const ADMIE = 'https://www.admie.gr/';
const H = 3600000, GAP = 5000, QUIET = 300000, KEEP = 6 * H, ASK_AGAIN = 10 * 60000;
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

async function build(asked) {
  const base = Math.floor(asked / H) * H, oldest = base - 3 * H;
  const wanted = [...new Set([athensDay(base), athensDay(oldest)])];
  let found = null, early = false;
  for (const day of wanted) {
    if (Date.now() < athensMidnight(nextDay(day)) + PUBLISHED) { early = true; continue; }
    const file = await dayFile(day);
    if (!file) continue;
    for (let i = file.count - 1; i >= 0; i--) {
      const t = file.start + i * H;
      if (t <= base && t >= oldest && file.total['ΣΥΝΟΛΙΚΟ ΦΟΡΤΙΟ'][i] > 1000) { found = { file, i, t }; break; }
    }
    if (found) break;
  }
  if (!found) throw bad(early ? `Greece publishes the day before: IPTO's file for a day appears about 06:05 Greek time the next morning, so there are no figures yet for ${clock(asked)} (Greek time).`
    : `IPTO lists no realization file with figures for ${clock(asked)} (Greek time).`);

  const { file, i, t } = found, f = figures(file, i), { units, unknown } = metered(f.stations);
  const charge = Math.round(f.pumping + f.batteryIn), netImport = f.borders.reduce((s, b) => s + b.mw, 0);
  const notes = [
    'Greece publishes the day before: these are IPTO\'s hourly SCADA readings, not certified metering, and there are no live figures.',
    'IPTO\'s figures cover plants on the transmission system. Solar panels and other small generators on the distribution network, much of Greece\'s solar, are in neither generation nor demand.',
    `Demand is IPTO's net load (pumping taken out). It includes ${Math.abs(f.crete)} MW ${f.crete >= 0 ? 'sent to' : 'received from'} Crete over the cable links; Crete's own generation and demand are not in these figures.`,
    'IPTO lists renewable plants one by one: those tagged PV count as solar, BM as biomass, CG (cogeneration) as gas, small hydro as hydro, and all untagged ones as wind.',
    'No day-ahead price: the Greek market operator, HEnEx, does not allow its prices to be republished without consent.',
  ];
  if (unknown.length) notes.push(`Not on the map's station list, so shared between other stations: ${unknown.map(u => `${u.name} ${Math.round(u.mw)} MW`).join(', ')}.`);
  if (f.off.length) notes.push(`IPTO's plant rows do not add up to its own subtotals for: ${f.off.join(', ')}.`);
  const gap = Math.round(Object.values(f.gen).reduce((s, v) => s + v, 0) - charge - f.demand + netImport);
  if (Math.abs(gap) > 0.05 * f.demand) notes.push(`These figures do not balance: supply less demand is ${gap} MW (${(100 * gap / f.demand).toFixed(1)}% of demand).`);

  return {
    t, source: 'IPTO (ADMIE)',
    zones: { _GR: { demand: f.demand, gen: f.gen, charge } },
    national: { demand: f.demand, gen: f.gen, netImport, co2: null },
    borders: f.borders,
    prices: {}, imbalances: {},
    units, unitsAt: null,
    notes,
  };
}

// Past times are kept 6 hours. A failure is never kept. Live requests normally fail without asking IPTO anything, because
// today's file does not exist yet, so there is no last good live reply to fall back on.
const cache = new Map();
export function respond(t) {
  const now = Date.now(), live = t == null, key = live ? 'live' : Math.floor(t / H) * H;
  for (const [k, e] of cache) if (now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (!e) {
    const entry = { at: now, ttl: live ? 4 * 60000 : KEEP };
    entry.p = build(live ? now : t).catch(err => { if (cache.get(key) === entry) cache.delete(key); throw bad(err.message); });
    cache.set(key, e = entry);
  }
  return e.p;
}
