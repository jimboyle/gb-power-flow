// Writes data/geo-pl.json: Poland's outline (one zone), the power stations PSE meters one by one plus the larger wind farms,
// installed capacity by fuel, the border lines, and the table that maps PSE's plant names to stations (docs/COUNTRY.md).
//   node scripts/build_pl.mjs
// Sources (downloads are cached in inputs/pl; delete a file there to fetch it again):
//   Outline     Eurostat GISCO countries (inputs/eu/countries.geojson; (c) EuroGeographics)
//   Stations    JRC Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0), then the hand table below
//               for what it lacks. No Polish register with coordinates was found.
//   PSE names   PSE (the transmission system operator) report "gen-jw", https://api.raporty.pse.pl/api (no licence stated)
//   Capacity    wind, solar and hydro: Eurostat nrg_inf_epc, net maximum capacity, end of 2024 (CC BY 4.0). Coal, gas and
//               biomass: the sum of the stations drawn here
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PSE = 'https://api.raporty.pse.pl/api/';
const EUROSTAT = 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/nrg_inf_epc?'
  + 'format=JSON&geo=PL&unit=MW&plant_tec=CAP_NET_ELC&operator=TOTAL&siec=RA100&siec=RA300&siec=RA420&time=2024';

async function cached(file, url) {
  const f = path.join(ROOT, file);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  let why;
  for (let i = 0; i < 3; i++) {   // PSE's database now and then answers 500; ask again
    if (i) await new Promise(r => setTimeout(r, 3000));
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify(j));
      return j;
    } catch (e) { why = e.message; }
  }
  throw new Error(`${why} ${url}`);
}

// ---------- stations in JRC: [plant EIC (the id), name shown, fuel, PSE's plant names, options]
//   keep / drop  which JRC units count towards the capacity (units PSE no longer, or never, reported are left out)
//   add          MW of units newer than JRC, with `src`
//   mw           replaces JRC's capacity, with `src`
//   at           replaces JRC's position, with `src`
const FROM_JRC = [
  ['19W000000000016F', 'Bełchatów', 'Coal', ['Bełchatów'], { drop: /B01$/ }],
  ['19W000000000199I', 'Turów', 'Coal', ['Turów'], { add: 496, src: 'unit 11, 496 MW, in service 2021 (PGE)' }],
  ['19W000000000095U', 'Kozienice 1', 'Coal', ['Kozienice 1']],
  ['19W000000000104I', 'Kozienice 2', 'Coal', ['Kozienice 2']],
  ['19W0000000001292', 'Opole', 'Coal', ['Opole'], { add: 1800, src: 'units 5 and 6, 900 MW each, in service 2019 (PGE)' }],
  ['19W0000000001713', 'Rybnik', 'Coal', ['Rybnik'], { keep: /B[5-8]$/ }],
  ['19W0000000001519', 'Połaniec', 'Coal', ['Połaniec', 'Połaniec B2'], { drop: /B1$/ }],
  ['19W000000000165Z', 'Połaniec 2 (biomass)', 'Biomass', ['Połaniec 2-Pasywna']],
  ['19W0000000000636', 'Jaworzno 3', 'Coal', ['Jaworzno 3']],
  ['19W0000000001195', 'Łaziska 3', 'Coal', ['Łaziska 3']],
  ['19W000000000111L', 'Łagisza', 'Coal', ['Łagisza'], { keep: /B10$/ }],
  ['19W0000000002361', 'Siersza', 'Coal', ['Siersza'], { keep: /B[12]$/ }],
  ['19W000000000186R', 'Skawina', 'Coal', ['Skawina'], { keep: /Tg[356]$/ }],
  ['19W0000000001349', 'Ostrołęka B', 'Coal', ['Ostrołęka B']],
  ['19W000000000043C', 'Dolna Odra', 'Coal', ['Dolna Odra'], { keep: /B[5-8]$/ }],
  ['19W000000000142A', 'Pątnów 1', 'Coal', ['Pątnów 1'], { keep: /B[125]$/ }],
  ['19W000000000149X', 'Pątnów 2', 'Coal', ['Pątnów 2']],
  ['19W0000000000369', 'Chorzów', 'Coal', ['Chorzów']],
  ['19W000000000076Y', 'EC Katowice', 'Coal', ['Katowice'], { at: [50.280, 19.040], src: "position: JRC's (50.53 N) is some 30 km north of the city; approximate position in Katowice, author's knowledge" }],
  ['19W0000000000741', 'EC Karolin (Poznań)', 'Coal', ['Karolin 2', 'EC Karolin (TG4,TG5)']],
  ['19W0000000000806', 'EC Kraków Łęg', 'Coal', ['Kraków Łęg']],
  ['19W0000000002191', 'EC Siekierki', 'Coal', ['EC Siekierki']],
  ['19W000000000107C', 'EC Łódź-4', 'Coal', ['EC Łódź-4']],
  ['19W000000000213D', 'EC Wrocław', 'Coal', ['Wrocław']],
  ['19W000000000169R', 'EC Rzeszów', 'Gas', ['EC Rzeszów']],
  ['19W0000000000571', 'EC Nowa Sarzyna', 'Gas', ['EC Nowa Sarzyna', 'Nowa Sarzyna BGP (GT1, GT2, ST3)']],
  ['19W000000000256W', 'EC Włocławek', 'Gas', ['EC Włocławek']],
  ['19W0000000001098', 'EC Wrotków (Lublin)', 'Gas', ['EC Wrotków']],
  ['19W000000000283T', 'Płock CCGT', 'Gas', ['Płock']],
  ['19W000000000230D', 'EC Zielona Góra', 'Gas', ['Zielona Góra'], { mw: 198, src: "highest quarter-hour in PSE's gen-jw (JRC's 125 MW is one turbine)" }],
  ['19W000000000274U', 'EC Gorzów', 'Gas', ['Gorzów 2 BGP (TG10,TG11,TG12)']],
  ['19W000000000247X', 'Porąbka-Żar (pumped storage)', 'Hydro', ['Porąbka Żar']],
  ['19W0000000002418', 'Żarnowiec (pumped storage)', 'Hydro', ['Żarnowiec']],
  ['19W0000000002426', 'Żydowo (pumped storage)', 'Hydro', ['ESP Żydowo H1', 'ESP Żydowo H2', 'ESP Żydowo H3']],
  ['19W0000000002515', 'Solina', 'Hydro', ['Solina H1', 'Solina H2', 'Solina H3', 'Solina H4']],
  ['19W000000000272Y', 'Dychów', 'Hydro', ['Dychów H1', 'Dychów H2', 'Dychów H3']],
  ['19W000000000275S', 'Banie wind farm', 'Wind', ['FW Banie']],
  ['19W0000000001276', 'Margonin wind farm', 'Wind', ['FW Margonin']],
  ['19W000000000041G', 'Darłowo wind farm', 'Wind', []],     // wind farms PSE does not meter: they share the national wind figure
  ['19W000000000258S', 'Korytnica wind farm', 'Wind', []],
  ['19W0000000002604', 'Marszewo wind farm', 'Wind', []],
];

// ---------- stations JRC lacks: [id, name, fuel, PSE's plant names, MW, lat, lon, source, landing?]
// "JRC site X" = the position JRC gives for the older plant on the same site. Village positions are from GUGiK's address
// service (Poland's mapping office, services.gugik.gov.pl/uug) for the village the farm is named after: a few km at best.
const PEAK = "capacity: highest quarter-hour PSE's gen-jw showed on the days sampled, 2024-07 to 2026-12 (not a rating)";
const BY_HAND = [
  ['PL-1', 'Gryfino Dolna Odra CCGT', 'Gas', ['Gryfino'], 1366, 53.200, 14.467, 'two 683 MW units, 2024 (PGE); JRC site Dolna Odra'],
  ['PL-2', 'Jaworzno 910 MW unit', 'Coal', ['Jaworzno 2 JWCD'], 910, 50.200, 19.200, 'unit of 910 MW, 2020 (Tauron); JRC site Jaworzno 3'],
  ['PL-3', 'EC Czechnica-2 (Siechnice)', 'Gas', ['EC Czechnica-2'], 179, 51.033, 17.150, 'gas and steam unit of 179 MWe (PGE Kogeneracja); JRC site Czechnica'],
  ['PL-4', 'EC Żerań CCGT (Warsaw)', 'Gas', ['EC Żerań 2'], 497, 52.283, 20.983, 'gas and steam unit of about 497 MWe (PGNiG / Orlen Termika); JRC site EC Żerań'],
  ['PL-5', 'EC Stalowa Wola CCGT', 'Gas', ['EC Stalowa Wola'], 450, 50.550, 22.067, 'gas and steam unit of 450 MWe, 2020 (Tauron, PGNiG); JRC site Stalowa Wola'],
  ['PL-6', 'Baltic Power (offshore)', 'Wind', ['MFW Baltic Power'], 1140, 55.000, 17.650, "1140 MW (balticpower.pl); array about 23 km off Choczewo and Łeba, position approximate; landing approximate (GUGiK: Lubiatowo, Choczewo commune), author's choice",
    [54.798, 17.867, 'Choczewo coast']],
  ['PL-7', 'Biały Bór wind farm', 'Wind', ['FW Biały Bór'], 65, 53.887, 16.846, `GUGiK: Biały Bór, Szczecinek county. ${PEAK}`],
  ['PL-8', 'Dunowo wind farm', 'Wind', ['FW Dunowo'], 102, 54.111, 16.111, `GUGiK: Dunowo, Świeszyno commune. ${PEAK}`],
  ['PL-9', 'Miejska Górka wind farm', 'Wind', ['FW Miejska Górka'], 70, 51.654, 16.956, `GUGiK: Miejska Górka. ${PEAK}`],
  ['PL-10', 'Zwartowo solar farm', 'Solar', ['Zwartowo'], 204, 54.697, 17.827, "GUGiK: Zwartowo, Choczewo commune; 204 MWp (developer's announcement, author's knowledge)"],
];

function jrcRows() {
  const lines = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Poland');
}

async function main() {
  // ---------- outline
  const countries = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'countries.geojson'), 'utf8'));
  const rings = geoRings(countries.features.find(f => f.properties.CNTR_ID === 'PL').geometry, { tol: 0.8, minArea: 5 });
  const [cx, cy] = labelPoint(rings), pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(v => Math.round(v));

  // ---------- stations
  const jrc = jrcRows(), units = [], pse = {};
  const add = (id, name, fuel, names, mw, lat, lon, land) => {
    const row = [id, ...ll(lat, lon), '_PL', fuel, name, Math.round(mw)];
    if (land) row.push(...ll(land[0], land[1]), land[2]);
    units.push(row);
    for (const n of names) pse[n] = id;
  };
  for (const [id, name, fuel, names, o = {}] of FROM_JRC) {
    const all = jrc.filter(r => r.eic_p === id);
    const mine = all.filter(r => (!o.keep || o.keep.test(r.name_g)) && (!o.drop || !o.drop.test(r.name_g)));
    if (!mine.length) throw new Error(`JRC has no units for ${name} (${id})`);
    const mw = o.mw ?? mine.reduce((s, r) => s + +(r.capacity_g || r.capacity_p), 0) + (o.add || 0);
    const [lat, lon] = o.at || [+mine[0].lat, +mine[0].lon];
    add(id, name, fuel, names, mw, lat, lon);
  }
  for (const [id, name, fuel, names, mw, lat, lon, , land] of BY_HAND) add(id, name, fuel, names, mw, lat, lon, land);
  if (new Set(units.map(u => u[0])).size !== units.length) throw new Error('duplicate station ids');

  // ---------- installed capacity by fuel, MW
  const stat = await cached('inputs/pl/eurostat-capacity-2024.json', EUROSTAT);
  const eurostat = code => {   // one year, one geo: the value's index is the fuel's position
    const v = stat.value[stat.dimension.siec.category.index[code]];
    if (!(v > 0)) throw new Error('Eurostat has no capacity for ' + code);
    return v;
  };
  const drawn = f => units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0);
  const cap = {
    Coal: drawn('Coal'), Gas: drawn('Gas'), Biomass: drawn('Biomass'), Hydro: Math.round(eurostat('RA100')),
    Wind: Math.round(eurostat('RA300') + 1140),   // plus Baltic Power, commissioned after the end of 2024
    Solar: Math.round(eurostat('RA420')),
  };

  // ---------- border lines: [to, label, share, own substation lat/lon, far substation lat/lon]. Substation positions are
  // approximate (a few km), from the author's knowledge. Shares are indicative. Germany comes before Poland in the alphabet,
  // so the map draws Germany's own lines for that border.
  const B = [
    ['_DE50H', 'Krajnik – Vierraden', 0.5, 53.210, 14.420, 53.085, 14.285],
    ['_DE50H', 'Mikułowa – Hagenwerder', 0.5, 51.085, 15.150, 51.060, 14.955],
    ['CZ', 'Wielopole – Nošovice 400 kV', 0.35, 50.130, 18.490, 49.665, 18.430],
    ['CZ', 'Dobrzeń – Albrechtice 400 kV', 0.35, 50.760, 17.890, 49.790, 18.520],
    ['CZ', 'Kopanina – Liskovec 220 kV', 0.15, 49.900, 18.790, 49.700, 18.340],
    ['CZ', 'Bujaków – Liskovec 220 kV', 0.15, 50.190, 18.790, 49.700, 18.340],
    ['SK', 'Krosno Iskrzynia – Lemešany 400 kV', 1, 49.700, 21.840, 48.860, 21.270],
    ['LT', 'LitPol Link, Ełk – Alytus', 1, 53.810, 22.350, 54.400, 24.030],
    ['_SE4', 'SwePol Link, Słupsk – Karlshamn', 1, 54.500, 17.000, 56.170, 14.840],
    ['UA', 'Rzeszów – Khmelnytskyi', 0.8, 50.130, 22.000, 50.300, 26.650],
    ['UA', 'Zamość – Dobrotvir 220 kV', 0.2, 50.720, 23.250, 50.210, 24.370],
  ];
  const lines = B.map(([to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone: '_PL', to, label, share, x1, y1, x2, y2 }; });

  const geo = { cc: 'pl', name: 'Poland', view, zones: { _PL: { name: 'Poland', d: pathOf(rings), cx, cy, slug: 'poland' } }, links: [], units, cap: { _PL: cap }, lines,
    pse };   // PSE's plant name (gen-jw "power_plant") -> station id; server/pl.mjs reads it
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-pl.json'), JSON.stringify(geo));

  console.log(`Poland: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`Stations: ${units.length} (${units.reduce((s, u) => s + u[6], 0)} MW): ${FROM_JRC.length} from JRC, ${BY_HAND.length} by hand; ${units.filter(u => !u[0].startsWith('PL-')).length} with an EIC code`);
  console.log('Installed MW:', Object.entries(cap).map(([f, v]) => `${f} ${v}`).join(', '));
  console.log(`Border lines: ${lines.length}`);

  // ---------- how much of PSE's per-unit report finds a station: the current fleet, and the report's first day
  for (const day of ['2026-12-03', '2024-06-14']) {
    const j = await cached(`inputs/pl/gen-jw-${day}.json`, PSE + 'gen-jw?' + new URLSearchParams({ $filter: `business_date eq '${day}' and dtime eq '${day} 12:00:00'`, $first: '1000' }));
    const rows = [...new Map(j.value.map(r => [r.resource_code, r])).values()];
    const hit = rows.filter(r => pse[r.power_plant]), missed = rows.filter(r => !pse[r.power_plant]);
    console.log(`PSE gen-jw ${day}: ${hit.length} of ${rows.length} resource codes matched to a station, ${new Set(hit.map(r => pse[r.power_plant])).size} stations`);
    if (missed.length) console.log('  no station:', missed.map(r => `${r.power_plant} (${r.resource_code})`).join(', '));
  }
}
main().catch(e => { console.error(e); process.exit(1); });
