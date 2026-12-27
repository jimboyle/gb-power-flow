// Bonneville Power Administration's 5-minute figures for its own balancing area (EIA's BPAT). Not a country module.
//
// Source: BPA Transmission Services, "VER Generation & Total Load in the BPA Balancing Authority", SCADA readings.
// https://transmission.bpa.gov/Business/Operations/Wind/default.aspx. A U.S. federal agency's operating data; the pages
// state no licence or restriction on reuse. BPA is credited.
//
// Two forms: rolling 7-day text files, rewritten every 5 minutes and stamped in Pacific time, and one workbook a year
// (about 11 MB, rewritten daily up to the previous day, stamped in UTC too) for older times. 2022 on: earlier years are
// in another format and are left to EIA.
import { unzip } from './zip.mjs';
import { fetchRetry, memo, numeric, sum } from '../util.mjs';

const H = 3600000, DAY = 24 * H;
const BASE = 'https://transmission.bpa.gov/business/operations/wind/';
const YEARLY = y => `https://transmission.bpa.gov/Business/Operations/Wind/OPITabularReports/WindGenTotalLoadYTD_${y}.xlsx`;
const ENOUGH = 6;   // of an hour's 12 readings

const wall = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Los_Angeles', dateStyle: 'short', timeStyle: 'short' });
const pacific = t => Date.parse(wall.format(t).replace(' ', 'T') + 'Z');

// A rolling file -> [[utc ms, { column: number }]]. The hour repeated in autumn is told apart by the order of the rows.
export function parseText(text) {
  const out = [];
  let head = null, prev = 0;
  for (const line of text.split(/\r?\n/)) {
    const cells = line.split('\t').map(s => s.trim());
    if (cells[0] === 'Date/Time') { head = cells; continue; }
    const m = head && /^(\d\d)\/(\d\d)\/(\d{4}) (\d\d):(\d\d)$/.exec(cells[0]);
    if (!m) continue;
    const local = Date.UTC(+m[3], m[1] - 1, +m[2], +m[4], +m[5]);
    let t = local + 7 * H;
    if (pacific(t) !== local) t += H;
    if (t <= prev) t += H;
    prev = t;
    const row = {};
    head.forEach((h, i) => { const v = numeric(cells[i]); if (i && v !== null) row[h] = v; });
    out.push([t, row]);
  }
  if (!out.length) throw new Error('unexpected BPA file');
  return out;
}

// one reading in our names, or null while a column is still empty (the files list the rest of the day ahead)
function reading(load, wind, solar, hydro, thermal, nuclear, interchange) {
  const r = { load, wind, solar, hydro, thermal, nuclear, interchange };
  return Object.values(r).every(v => typeof v === 'number' && Number.isFinite(v)) && load > 1000 && load < 25000 ? r : null;
}

// [[utc ms, reading]] -> Map(hour start -> the hour's averages)
function hourly(rows) {
  const by = new Map();
  for (const [t, r] of rows) {
    const h = Math.floor(t / H) * H;
    if (!by.has(h)) by.set(h, []);
    by.get(h).push(r);
  }
  const out = new Map();
  for (const [h, list] of by) {
    if (list.length < ENOUGH) continue;
    out.set(h, Object.fromEntries(Object.keys(list[0]).map(k => [k, Math.round(sum(list.map(r => r[k])) / list.length)])));
  }
  return out;
}

const file = name => fetchRetry(BASE + name, { as: 'text', timeout: 7000, label: 'BPA ' + name });

const recent = () => memo('bpa:recent', 4 * 60000, async () => {
  // VER is wind and solar together: the second file has solar alone
  const [main, ver] = await Promise.all([file('baltwg3.txt'), file('tverbspt.txt').catch(() => null)]);
  const solar = new Map(ver ? parseText(ver).map(([t, r]) => [t, r.Solar]) : []);
  const rows = [];
  for (const [t, r] of parseText(main)) {
    const sun = Math.max(0, solar.get(t) ?? 0);
    const x = reading(r.Load, r.VER - sun, sun, r.Hydro, r['Fossil/Biomass'], r.Nuclear, r.Interchange);
    if (x) rows.push([t, x]);
  }
  return { hours: hourly(rows), newest: rows.at(-1) ?? null };
});

// SCADA point numbers in a yearly workbook's column titles
const POINTS = { load: '45583', wind: '79687', solar: '142383', hydro: '79682', thermal: '164377', nuclear: '70681', interchange: '45581' };

export function parseWorkbook(buf) {
  const files = new Map(unzip(buf));
  const sheet = files.get('xl/worksheets/sheet1.xml'), strings = files.get('xl/sharedStrings.xml');
  if (!sheet || !strings) throw new Error('unexpected BPA workbook');
  const text = [...strings.matchAll(/<si>(.*?)<\/si>/gs)].map(m => [...m[1].matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map(x => x[1]).join(''));
  const rows = [];
  let col = null;
  for (const [, body] of sheet.matchAll(/<row [^>]*>(.*?)<\/row>/gs)) {
    const cells = {};
    for (const c of body.matchAll(/<c r="([A-Z]+)\d+"(?: s="\d+")?( t="s")?(?: ?\/>|><v>([^<]*)<\/v><\/c>)/g))
      if (c[3] !== undefined) cells[c[1]] = c[2] ? text[+c[3]] : +c[3];
    if (!col) {
      const named = Object.entries(cells).filter(([, v]) => typeof v === 'string');
      if (!named.some(([, v]) => v === 'Date/Time (UTC)')) continue;
      col = { utc: named.find(([, v]) => v === 'Date/Time (UTC)')[0] };
      for (const [k, id] of Object.entries(POINTS)) col[k] = named.find(([, v]) => v.includes(id))?.[0];
      if (Object.values(col).some(v => !v)) throw new Error('BPA workbook has lost a column');
      continue;
    }
    const m = /^(\d\d)\/(\d\d)\/(\d\d) (\d\d):(\d\d)$/.exec(cells[col.utc] ?? '');
    if (!m) continue;
    const x = reading(...Object.keys(POINTS).map(k => cells[col[k]]));
    if (x) rows.push([Date.UTC(2000 + +m[3], m[1] - 1, +m[2], +m[4], +m[5]), x]);
  }
  if (!rows.length) throw new Error('no readings in BPA workbook');
  return { hours: hourly(rows), newest: null };
}

const yearly = y => memo(`bpa:year:${y}`, y < new Date().getUTCFullYear() ? DAY : 6 * H, () =>
  fetchRetry(YEARLY(y), { timeout: 90000, tries: 1, label: `BPA ${y} workbook`,
    as: async r => { if (!r.ok) throw new Error('HTTP ' + r.status); return parseWorkbook(Buffer.from(await r.arrayBuffer())); } }));

// The figures that cover the hours up to `asked`: { hours: Map(hour start -> MW), newest: [utc ms, MW] or null }, or null
// for times BPA's files do not cover. The rolling files start at midnight six days ago; the hour shown for a moment that
// old is a few hours before it at most.
export function bpaFigures(asked) {
  if (asked >= Date.now() - 5.75 * DAY) return recent();
  const y = new Date(asked - 8 * H).getUTCFullYear();
  return y >= 2022 ? yearly(y) : Promise.resolve(null);
}
