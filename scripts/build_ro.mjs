// Writes data/geo-ro.json: Romania's outline (one zone), its large power stations, installed capacity by fuel and the
// border lines (docs/COUNTRY.md).
//   node scripts/build_ro.mjs
// Sources (downloads are cached in inputs/ro; delete a file there to fetch it again):
//   Outline    Eurostat GISCO, NUTS 2021 level 1: RO1 to RO4 merged (inputs/eu/nuts1.geojson; (c) EuroGeographics)
//   Stations   JRC Open Power Plants Database 2019 (inputs/eu/jrc; (c) European Union, CC BY 4.0), one row per unit, with
//              the corrections in the hand tables below. Transelectrica publishes no station register with places.
//   Capacity   Eurostat nrg_inf_epc, net maximum electrical capacity, latest year (CC BY 4.0)
//   Lines      hand table below
//   Unit codes ENTSO-E Transparency Platform, actual generation per unit (16.1.A), for server/ro.mjs's metered output
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, dissolve } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EUROSTAT = 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/nrg_inf_epc?geo=RO&unit=MW&plant_tec=CAP_NET_ELC&operator=TOTAL&lastTimePeriod=1&format=JSON&lang=EN';

async function cached(file, url) {
  const f = path.join(ROOT, file);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const r = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const j = await r.json();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(j));
  return j;
}

// ---------- plants JRC lists that no longer run. Source: the author's knowledge; not checked against a register.
const CLOSED = { 'TPP Mintia': 'coal units shut by 2021', 'TPP Borzesti': 'shut', 'TPP  Braila': 'shut', 'TPP Drobeta': 'coal plant shut', 'TPP Oradea': 'lignite units shut' };
// ---------- places JRC has wrong, by unit EIC code (or plant code where the unit has none). Source: the author's knowledge
// of where the dam or plant stands; approximate (a few km).
const MOVE = {
  '30W-CHE-PDF2---5': [44.300, 22.560],   // Portile de Fier II is at Gogosu / Ostrovu Mare; JRC repeats Portile de Fier I
  '30W-CHE-STEJ---C': [46.930, 26.100],   // Stejaru is on the Bistrita below Bicaz; JRC puts it in Dobrogea
  '30W-CHE-BRAD---V': [45.320, 24.270],   // Bradisor is on the Lotru near Brezoi; JRC puts it in Caras-Severin
  '30UHIDRLOTR2---7': [45.447, 23.768],   // Lotru unit 2, with units 1 and 3
};

// ---------- JRC unit code -> the code ENTSO-E publishes that unit's output under (same unit, matched on ENTSO-E's unit
// name: CETBrazi BRAZ5 and BRAZ6, CHE Lotru LOTR2, CNE U1 and U2). Every other station already carries ENTSO-E's code.
// Unmatched: "CECC Mintia" (30W-MINTIA-----Z), a new gas plant not drawn here.
const ENTSOE_ID = {
  '30UBRAZBRAZ5---T': '30WBRAZBRAZ5---1', '30UBRAZBRAZ6---O': '30WBRAZBRAZ6---X', '30UHIDRLOTR2---7': '30WHIDRLOTR2---G',
  '30UCERNCERN1---P': '30WCERNCERN1---Y', '30UCERNCERN2---K': '30WCERNCERN2---T',
};

const FUEL = t => (/^Hydro/.test(t) ? 'Hydro' : /^Wind/.test(t) ? 'Wind' : /Nuclear/.test(t) ? 'Nuclear' : /Solar/.test(t) ? 'Solar' : /Gas$/i.test(t) && !/Coal/i.test(t) ? 'Gas' : /coal|lignite/i.test(t) ? 'Coal' : /Oil/i.test(t) ? 'Oil' : 'Other');

function jrcRows() {
  const lines = fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'jrc', 'JRC_OPEN_UNITS.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const cells = l => { const out = []; let c = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const head = cells(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(cells(l).map((v, i) => [head[i], v]))).filter(r => r.country === 'Romania' && r.status_g === 'COMMISSIONED');
}

async function main() {
  // ---------- outline
  const nuts = JSON.parse(fs.readFileSync(path.join(ROOT, 'inputs', 'eu', 'nuts1.geojson'), 'utf8'));
  const parts = ['RO1', 'RO2', 'RO3', 'RO4'].map(id => nuts.features.find(f => f.properties.NUTS_ID === id).geometry);
  const rings = geoRings(dissolve(parts), { tol: 1, minArea: 10 }), [cx, cy] = labelPoint(rings);
  const pts = rings.flat(), xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const view = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(v => Math.round(v));

  // ---------- stations
  const jrc = jrcRows(), dropped = jrc.filter(r => CLOSED[r.name_p]), kept = jrc.filter(r => !CLOSED[r.name_p]);
  const perPlant = {}; for (const r of kept) perPlant[r.name_p] = (perPlant[r.name_p] || 0) + 1;
  const units = kept.map(r => {
    const id = r.eic_g && r.eic_g !== 'NA' ? r.eic_g : r.eic_p;
    const plant = r.name_p.replace(/^(TPP|HPP|WPP|NPP)\s+(CCCC\s+)?/, '').trim();
    const no = (r.name_g.match(/(\d+(?:\+\d+)?)_CA$/) || r.name_g.match(/_U(\d)_/) || [])[1];
    // a unit's own capacity; a few rows give more for the unit than for the plant (Petrom Brazi), then the plant's
    const mw = Math.min(+r.capacity_g, +r.capacity_p || Infinity);
    const at = MOVE[id] || [+r.lat, +r.lon];
    return [ENTSOE_ID[id] || id, ...ll(at[0], at[1]), '_RO', FUEL(r.type_g), perPlant[r.name_p] > 1 && no ? `${plant} ${no.slice(-1 * (no.includes('+') ? 3 : 1))}` : plant, Math.round(mw * 10) / 10];
  }).sort((a, b) => a[5].localeCompare(b[5], 'en'));
  if (new Set(units.map(u => u[0])).size !== units.length) throw new Error('duplicate station ids');

  // ---------- installed capacity by fuel, MW
  const j = await cached('inputs/ro/eurostat-capacity.json', EUROSTAT);
  const dim = j.id.indexOf('siec'), stride = j.size.slice(dim + 1).reduce((a, b) => a * b, 1);
  const es = code => { const i = j.dimension.siec.category.index[code], v = i === undefined ? undefined : j.value[i * stride]; if (v === undefined) throw new Error('Eurostat has no ' + code); return v; };
  const year = Object.keys(j.dimension.time.category.index)[0];
  const cap = {
    Hydro: es('RA110') + es('RA120'), Storage: es('RA130'), Wind: es('RA300'), Solar: es('RA420'), Nuclear: es('N9000'),
    Coal: es('C0000'), Gas: es('G3000'), Oil: es('O4000'), Biomass: es('R5000_W6000'),
  };
  for (const f in cap) cap[f] = Math.round(cap[f]);

  // ---------- border lines: [to, label, share, own substation lat/lon, far substation lat/lon]. The lines are the 400 kV and
  // 750/400 kV ties Transelectrica meters (sen-filter). Substation positions are approximate (some tens of km at worst),
  // from the author's knowledge. Shares are indicative. 110 kV ties are left out.
  const B = [
    ['_HU', 'Nadab – Békéscsaba', 0.5, 46.450, 21.540, 46.680, 21.090],
    ['_HU', 'Arad – Sándorfalva', 0.5, 46.200, 21.340, 46.360, 20.130],
    ['RS', 'Portile de Fier – Djerdap', 0.6, 44.680, 22.530, 44.560, 22.430],
    ['RS', 'Resita – Pancevo (double circuit)', 0.4, 45.300, 21.890, 44.870, 20.650],
    ['BG', 'Tantareni – Kozloduy (double circuit)', 0.6, 44.600, 23.500, 43.750, 23.770],
    ['BG', 'Rahman – Dobrudja', 0.2, 44.900, 28.200, 43.570, 27.800],
    ['BG', 'Stupina – Varna', 0.2, 44.560, 28.180, 43.250, 27.800],
    ['MD', 'Isaccea – Vulcanesti', 1, 45.270, 28.460, 45.680, 28.400],
    ['UA', 'Rosiori – Mukacheve', 1, 47.620, 22.950, 48.440, 22.720],
  ];
  const lines = B.map(([to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone: '_RO', to, label, share, x1, y1, x2, y2 }; });

  const geo = { cc: 'ro', name: 'Romania', view, zones: { _RO: { name: 'Romania', d: pathOf(rings), cx, cy, slug: 'romania' } }, links: [], units, cap: { _RO: cap }, lines };
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-ro.json'), JSON.stringify(geo));

  const drawn = {}; for (const u of units) drawn[u[4]] = (drawn[u[4]] || 0) + u[6];
  console.log(`Romania: ${rings.length} outline ring(s), view ${view.join(' ')} km`);
  console.log(`JRC units: ${jrc.length}; ${units.length} drawn; ${dropped.length} dropped as shut (${Object.keys(CLOSED).map(s => s.replace(/\s+/g, ' ')).join(', ')}); ${Object.keys(MOVE).length} moved by hand`);
  console.log(`Installed MW (Eurostat ${year}):`, Object.entries(cap).map(([f, v]) => `${f} ${v}`).join(', '));
  console.log('Drawn MW:', Object.entries(drawn).map(([f, v]) => `${f} ${Math.round(v)}`).join(', '));
  for (const f in drawn) if (drawn[f] > (cap[f] || 0)) console.log(`  note: drawn ${f} exceeds Eurostat's installed figure (JRC is from 2019; some of its units may since have shut)`);
  console.log(`Border lines: ${lines.length}`);
}
main().catch(e => { console.error(e); process.exit(1); });
