// Writes data/geo-gr.json: Greece's interconnected mainland zone (_GR), the island systems as zones without data, the
// thermal and hydro stations IPTO reports one by one, their capacity by fuel, and the border lines (docs/COUNTRY.md).
//   node scripts/build_gr.mjs
// Sources:
//   Outlines   Eurostat GISCO, NUTS 2024 level 2 (inputs/eu/nuts2_2024.geojson; (c) EuroGeographics)
//   Stations   which ones, and their names in the data: IPTO's SystemRealizationSCADA file (see server/gr.mjs; one is
//              cached in inputs/gr, delete it to fetch a newer one). Places and capacities: JRC Open Power Plants
//              Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0), then the hand rows below
//   Capacity   the drawn stations only, summed. Wind, solar, biomass and batteries have no drawn stations and no figure.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, dissolve } from './eu_proj.mjs';
import { iptoFile, readDay } from '../server/gr.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------- stations: [name, fuel, JRC unit names, IPTO row names (a trailing "(GT1)", "(ST)" … is ignored), extra]
// extra: { mw, at: [lat, lon] } for what JRC lacks or has wrong, and { eic } for the code of ENTSO-E's per-unit output
// (matched on the unit name it gives: AG_NIKOLAOS2, KOMOTINI_POWER, PTOLEMAIDA5). Source of every such value, and of every fuel that differs
// from JRC's: the author's knowledge of the plant and the town or dam it stands at; capacities nominal, positions
// approximate (a few km). Not checked against a register.
const S = [
  ['Agios Dimitrios', 'Coal', ['AG_DIMITRIOS1', 'AG_DIMITRIOS2', 'AG_DIMITRIOS3', 'AG_DIMITRIOS4', 'AG_DIMITRIOS5'], ['ΑΓ. ΔΗΜΗΤΡΙΟΣ 1', 'ΑΓ. ΔΗΜΗΤΡΙΟΣ 2', 'ΑΓ. ΔΗΜΗΤΡΙΟΣ 3', 'ΑΓ. ΔΗΜΗΤΡΙΟΣ 4', 'ΑΓ. ΔΗΜΗΤΡΙΟΣ 5']],
  ['Megalopoli 4', 'Coal', ['MEGALOPOLI4'], ['ΜΕΓΑΛΟΠΟΛΗ 4']],
  ['Ptolemaida 5', 'Coal', [], ['ΠΤΟΛΕΜΑΙΔΑ 5'], { mw: 615, at: [40.488, 21.722], eic: '29WGU-PTOLEM--VN' }],
  ['Thessaloniki (Elpedison)', 'Gas', ['ELPEDISON_THESS'], ['ELPEDISON_THESS']],
  ['Thisvi (Elpedison)', 'Gas', ['ELPEDISON_THISVI'], ['ELPEDISON_THISVI']],
  ['Korinthos Power', 'Gas', ['KORINTHOS_POWER'], ['KORINTHOS_POWER']],
  ['Agios Nikolaos (Protergia CC)', 'Gas', ['PROTERGIA_CC'], ['PROTERGIA_CC']],
  ['Agios Nikolaos 2 (Metlen)', 'Gas', [], ['AG_NIKOLAOS2'], { mw: 826, at: [38.362, 22.702], eic: '29WGU-AGNIKOLII6' }],
  ['Aluminium of Greece cogeneration', 'Gas', ['ALOUMINIO'], ['ΑΛΟΥΜΙΝΙΟ']],
  ['Aliveri 5', 'Gas', ['ALIVERI5'], ['ΑΛΙΒΕΡΙ 5']],
  ['Heron (Thiva)', 'Gas', ['HERON_CC', 'HERON1', 'HERON2', 'HERON3'], ['ΘΗΣ ΗΡΩΝ']],
  ['Komotini Power', 'Gas', [], ['KOMOTINI_POWER'], { mw: 877, at: [41.075, 25.440], eic: '29WGU-THERMOKOM4' }],
  ['Komotini', 'Gas', ['KOMOTINI'], ['ΚΟΜΟΤΗΝΗ']],
  ['Lavrio 4', 'Gas', ['LAVRIO4'], ['ΛΑΥΡΙΟ 4']],
  ['Lavrio 5', 'Gas', ['LAVRIO5'], ['ΛΑΥΡΙΟ 5']],
  ['Megalopoli 5', 'Gas', ['MEGALOPOLI_V'], ['ΜΕΓΑΛΟΠΟΛΗ 5']],   // a gas combined cycle; JRC files it as lignite
  ['Kremasta', 'Hydro', ['KREMASTA'], ['ΚΡΕΜΑΣΤΑ']],
  ['Kastraki', 'Hydro', ['KASTRAKI'], ['ΚΑΣΤΡΑΚΙ']],
  ['Stratos 1', 'Hydro', ['STRATOS1'], ['ΣΤΡΑΤΟΣ 1']],
  ['Stratos 2', 'Hydro', [], ['ΣΤΡΑΤΟΣ 2'], { mw: 6, at: [38.665, 21.320] }],
  ['Ilarion', 'Hydro', ['ILARIONAS'], ['ΙΛΑΡΙΩΝ']],
  ['Polyfyto', 'Hydro', ['POLYFYTO'], ['ΠΟΛΥΦΥΤΟ']],
  ['Sfikia (pumped)', 'Hydro', ['SFIKIA'], ['ΣΦΗΚΙΑ']],
  ['Asomata', 'Hydro', ['ASOMATA'], ['ΑΣΩΜΑΤΑ']],
  ['Makrochori', 'Hydro', [], ['ΜΑΚΡΟΧΩΡΙ'], { mw: 11, at: [40.500, 22.250] }],
  ['Pigai Aoou', 'Hydro', ['P_AOOU'], ['ΑΩΟΣ']],
  ['Pournari 1', 'Hydro', ['POURNARI1'], ['ΠΟΥΡΝΑΡΙ']],
  ['Pournari 2', 'Hydro', ['POURNARI2'], ['ΠΟΥΡΝΑΡΙ 2'], { at: [39.150, 20.985] }],   // JRC puts it in the Peloponnese; it is below Pournari 1 at Arta
  ['Thisavros (pumped)', 'Hydro', ['THESAVROS1', 'THESAVROS2', 'THESAVROS3'], ['ΘΗΣΑΥΡΟΣ']],
  ['Platanovrysi', 'Hydro', ['PLATANOVRYSI'], ['ΠΛΑΤΑΝΟΒΡΥΣΗ']],
  ['Ladonas', 'Hydro', ['LADONAS'], ['ΛΑΔΩΝΑΣ']],
  ['Plastiras', 'Hydro', ['PLASTIRAS'], ['ΠΛΑΣΤΗΡΑΣ']],
  ['Louros', 'Hydro', [], ['ΛΟΥΡΟΣ'], { mw: 10, at: [39.290, 20.840] }],
  ['Giona', 'Hydro', [], ['ΓΚΙΩΝΑ'], { mw: 9, at: [38.530, 22.250] }],
  ['Agras', 'Hydro', ['AGRAS'], ['ΑΓΡΑΣ']],
  ['Edessaios', 'Hydro', ['EDESSAIOS'], ['ΕΔΕΣΣΑΙΟΣ']],
];
const base = name => name.replace(/\s*\((GT\d*|ST)\)$/, '').trim();

function jrcRows() {
  const lines = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Greece');
}

// a recent realization file: the cached one, or the day before yesterday's (surely published)
async function realization() {
  const dir = path.join(ROOT, 'inputs', 'gr');
  fs.mkdirSync(dir, { recursive: true });
  const have = fs.readdirSync(dir).filter(f => /^\d{4}-\d\d-\d\d_SystemRealizationSCADA\.xls$/.test(f)).sort().at(-1);
  if (have) return { day: have.slice(0, 10), buf: fs.readFileSync(path.join(dir, have)) };
  const day = new Date(Date.now() - 48 * 3600e3).toISOString().slice(0, 10);
  const buf = await iptoFile('SystemRealizationSCADA', day);
  if (!buf) throw new Error('IPTO lists no realization file for ' + day);
  fs.writeFileSync(path.join(dir, `${day}_SystemRealizationSCADA.xls`), buf);
  return { day, buf };
}

async function main() {
  // ---------- outlines. North Aegean (EL41), South Aegean (EL42) and Crete (EL43) are zones without data: IPTO's figures
  // hold only what the mainland sends Crete over its cables, and none of the other islands' own systems.
  const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts2_2024.geojson'), 'utf8')).features.filter(f => f.properties.CNTR_CODE === 'EL');
  const ISLANDS = { EL41: ['_GR41', 'North Aegean islands', 'north-aegean'], EL42: ['_GR42', 'South Aegean islands', 'south-aegean'], EL43: ['_GR43', 'Crete', 'crete'] };
  const outline = ids => geoRings(dissolve(nuts.filter(f => ids(f.properties.NUTS_ID)).map(f => f.geometry)), { tol: 0.8, minArea: 6 });
  const main = outline(id => !ISLANDS[id]), [cx, cy] = labelPoint(main);
  const zones = { _GR: { name: 'Greece', d: pathOf(main), cx, cy, slug: 'greece' } };
  const all = [...main];
  for (const [id, [key, name, slug]] of Object.entries(ISLANDS)) {
    const rings = outline(x => x === id);
    all.push(...rings);
    zones[key] = { name, d: pathOf(rings), cx, cy, slug, island: true };   // cx, cy: only used to place the country's name
  }
  const pts = all.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys)), Math.ceil(Math.max(...xs)), Math.ceil(Math.max(...ys))];

  // ---------- stations
  const jrc = new Map(jrcRows().map(r => [r.name_g, r]));
  const { day, buf } = await realization(), file = readDay(buf, day);
  const rows = ['lignite', 'oil', 'gas', 'hydro'].flatMap(s => (file.units[s] || []).map(u => u.name));
  const units = [], ipto = {}, cap = {}, unused = [];
  const a73 = {};   // a generating unit's EIC code -> its station, where they differ (ENTSO-E per-unit output)
  let n = 0, fromJrc = 0;
  for (const [name, fuel, jrcNames, iptoNames, extra = {}] of S) {
    const js = jrcNames.map(x => { const r = jrc.get(x); if (!r) throw new Error('not in JRC: ' + x); return r; });
    const mw = extra.mw ?? Math.round(js.reduce((s, r) => s + +r.capacity_g, 0)), [lat, lon] = extra.at ?? [+js[0].lat, +js[0].lon];
    const mine = rows.filter(r => iptoNames.includes(r) || iptoNames.includes(base(r)));
    if (!mine.length) { unused.push(name); continue; }   // IPTO no longer reports it: taken as closed
    const id = js.length ? js.map(r => r.eic_g).sort()[0] : extra.eic ?? `GR-${++n}`;
    for (const r of js) if (r.eic_g !== id) a73[r.eic_g] = id;
    if (js.length) fromJrc++;
    for (const r of mine) ipto[r] = id;
    // the other spellings stay known, for older files
    for (const r of iptoNames) ipto[r] ??= id;
    units.push([id, ...ll(lat, lon), '_GR', fuel, name, mw]);
    cap[fuel] = (cap[fuel] || 0) + mw;
  }
  if (new Set(units.map(u => u[0])).size !== units.length) throw new Error('duplicate station ids');
  units.sort((a, b) => b[6] - a[6]);

  // ---------- border lines: [to, label, share, own substation lat/lon, far substation lat/lon]. Source: the author's
  // knowledge of the interconnectors; substation positions approximate. Shares are indicative, roughly by line rating.
  // The cables to Crete are domestic, not borders.
  const B = [
    ['AL', 'Kardia – Zemblak (400 kV)', 0.75, 40.411, 21.786, 40.625, 20.760],
    ['AL', 'Mourtos – Bistrica (150 kV)', 0.25, 39.410, 20.240, 39.920, 20.130],
    ['MK', 'Meliti – Bitola (400 kV)', 0.5, 40.814, 21.598, 41.050, 21.450],
    ['MK', 'Thessaloniki – Dubrovo (400 kV)', 0.5, 40.720, 22.830, 41.380, 22.220],
    ['BG', 'Lagadas – Blagoevgrad (400 kV)', 0.45, 40.780, 23.070, 42.010, 23.090],
    ['BG', 'Nea Santa – Maritsa East (400 kV)', 0.55, 41.130, 25.920, 42.200, 26.000],
    ['TR', 'Nea Santa – Babaeski (400 kV)', 1, 41.130, 25.920, 41.430, 27.090],
    ['IT', 'GRITA, Arachthos – Galatina (HVDC)', 1, 39.180, 20.990, 40.170, 18.170],
  ];
  const lines = B.map(([to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone: '_GR', to, label, share, x1, y1, x2, y2 }; });

  // ipto: IPTO's row name -> station id, which server/gr.mjs reads
  const geo = { cc: 'gr', name: 'Greece', view, zones, links: [], units, cap: { _GR: cap }, lines, ipto, a73 };
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-gr.json'), JSON.stringify(geo));

  console.log(`Greece: rings mainland ${main.length}, islands ${all.length - main.length}; view ${view.join(' ')} km`);
  console.log(`Stations: ${units.length} (${units.reduce((s, u) => s + u[6], 0)} MW), ${fromJrc} with JRC codes, ${n} by hand; checked against IPTO's file for ${day}`);
  for (const f in cap) console.log(`  ${f}: ${cap[f]} MW in ${units.filter(u => u[4] === f).length}`);
  if (unused.length) console.log('  left out, not in IPTO\'s file:', unused.join(', '));
  const unmapped = rows.filter(r => !ipto[r]);
  console.log('  IPTO rows without a station:', unmapped.length ? unmapped.join(', ') : 'none');
  console.log(`Border lines: ${lines.length}`);
}
main().catch(e => { console.error(e); process.exit(1); });
