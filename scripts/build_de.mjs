// Writes data/geo-de.json (docs/COUNTRY.md): Germany's four transmission control areas, power station blocks of 100 MW and
// over, the offshore wind farms, installed capacity by control area and fuel, and the border lines.
//   node scripts/build_de.mjs
// Sources (downloaded into inputs/de on first run; delete a file there to fetch it again):
//   Outlines   Eurostat GISCO, NUTS 2024 level 1 (the federal states), 1:1 million, © EuroGeographics. No polygons of the
//              control areas are published: each zone is built from WHOLE states, so the outlines are APPROXIMATE (in
//              truth Amprion reaches into Bavaria and Lower Saxony, TenneT into North Rhine-Westphalia, and so on).
//   Stations   SMARD's power plant list (Bundesnetzagentur | SMARD.de, CC BY 4.0): blocks with coordinates, EIC codes
//              and control area; names from SMARD's English translation file
//   Offshore   Marktstammdatenregister (Bundesnetzagentur; Datenlizenz Deutschland, Namensnennung 2.0): every offshore
//              turbine in operation, with its wind farm, position and capacity
//   Capacity   SMARD's installed capacity by control area and fuel (CC BY 4.0), latest year
//   Lines      substation and landing positions from the hand tables below (the author's knowledge, approximate)
//   Unit codes ENTSO-E Transparency Platform, actual generation per unit (16.1.A), for two blocks SMARD gives no code
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint, dissolve } from './eu_proj.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IN = path.join(ROOT, 'inputs', 'de');
const GISCO = 'https://gisco-services.ec.europa.eu/distribution/v2/nuts/geojson/NUTS_RG_01M_2024_4326_LEVL_1.geojson';
const SMARD = 'https://www.smard.de/app';
const MASTR = 'https://www.marktstammdatenregister.de/MaStR/Einheit/EinheitJson/GetErweiterteOeffentlicheEinheitStromerzeugung';

async function input(name, url) {
  const f = path.join(IN, name);
  if (!fs.existsSync(f)) {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (power-flow map build)' }, signal: AbortSignal.timeout(120000) });
    if (!r.ok) throw new Error(`${r.status} ${url}`);
    const text = await r.text(); JSON.parse(text);
    fs.mkdirSync(IN, { recursive: true }); fs.writeFileSync(f, text);
  }
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

// zone -> [name, slug, SMARD region, federal states (NUTS 2024 level 1), label point lat, lon]
// TenneT's label sits in Bavaria: the map joins a neighbour's line that just says "DE" to the nearest label, and the
// lines other countries own here (Austria's) end in the south.
const ZONES = {
  _DE50H: ['50Hertz (north-east, Hamburg)', '50hertz', '50Hertz', ['DE3', 'DE4', 'DE6', 'DE8', 'DED', 'DEE', 'DEG'], 52.35, 12.60],
  _DEAMP: ['Amprion (west)', 'amprion', 'Amprion', ['DEA', 'DEB', 'DEC'], 51.00, 7.40],
  _DETEN: ['TenneT (north to south)', 'tennet-de', 'TenneT', ['DEF', 'DE9', 'DE5', 'DE7', 'DE2'], 49.20, 11.50],
  _DETBW: ['TransnetBW (south-west)', 'transnetbw', 'TransnetBW', ['DE1'], 48.55, 9.05],
};
// Indicative paths between the four areas, rough transfer capability in GW. SMARD publishes no flows between them.
const LINKS = [['_DE50H', '_DETEN', 8, '50Hertz – TenneT'], ['_DETEN', '_DEAMP', 10, 'TenneT – Amprion'],
  ['_DEAMP', '_DETBW', 8, 'Amprion – TransnetBW'], ['_DETEN', '_DETBW', 4, 'TenneT – TransnetBW']];

// SMARD installed capacity series (chart_data/<id>/<region>/index_year.json) -> the map's fuels. A series a region lacks
// is zero there. Pumped storage counts as Hydro, as its output does in server/de.mjs.
const CAPACITY = { 186: 'Wind', 4076: 'Offshore', 188: 'Solar', 189: 'Biomass', 3792: 'Hydro', 4074: 'Hydro', 198: 'Gas', 4072: 'Coal', 4075: 'Coal', 194: 'Other', 207: 'Other' };

// SMARD's energy sources -> the map's fuels, following the categories of SMARD's generation figures: oil and blast-furnace
// gas are reported there as "other conventional", so they are Other here. "Wärme" (steam) blocks are the steam turbines
// of gas-fired combined cycles, except at Schkopau, a lignite station (hand rule).
const FUEL = { Erdgas: 'Gas', Steinkohle: 'Coal', Braunkohle: 'Coal', Pumpspeicher: 'Hydro', Wasser: 'Hydro', Batteriespeicher: 'Storage', Biomasse: 'Biomass', 'Wärme': 'Gas' };

// ---------- combined units. SMARD meters some combined-cycle plants as one series under one block's code (its output exceeds
// that block's capacity), so these blocks are drawn as one station: [metered block, name, the blocks folded into it],
// by their register numbers in SMARD's plant list.
const COMBINED = [
  ['SEE985908351792', 'Emsland B', ['SEE933564106935', 'SEE951620659119']],
  ['SEE994418588468', 'Emsland C', ['SEE921098709050', 'SEE925192446583']],
  ['SEE979958390276', 'Emsland D', ['SEE911671792326', 'SEE929022761297']],
  ['SEE915883553447', 'Irsching 5', ['SEE924780675428', 'SEE973737205324']],
  ['SEE905192478234', 'Knapsack I', ['SEE930982693153', 'SEE959576281422']],
  ['SEE923401813959', 'Lichterfelde', ['SEE929077603696']],   // GT and steam turbine share a code, and both series show the sum
  ['SEE937536026146', 'Marzahn', ['SEE982928435068']],
];

// ---------- blocks SMARD's list gives no code, which ENTSO-E publishes under one (in TenneT's control area, matched on
// the unit name and size: "Gasturbine 40" and "Gasturbine 50", 99 MW). Register number -> EIC.
const ENTSOE_ID = { SEE987007882719: '11W0-0000-0669-G', SEE990778985312: '11W0-0000-0670-2' };

// ---------- offshore wind: [MaStR wind farm name (pattern), name on the map, landing]. Landing points are where each farm's
// export cable (or its grid operator's HVDC link) comes ashore: hand table from the author's knowledge, approximate.
const HILGENRIEDERSIEL = [53.667, 7.300, 'Hilgenriedersiel'], PILSUM = [53.485, 7.060, 'Pilsum'], HAMSWEHRUM = [53.455, 7.065, 'Hamswehrum'];
const BUESUM = [54.135, 8.855, 'Büsum'], INHAUSERSIEL = [53.620, 8.075, 'Inhausersiel'], LUBMIN = [54.145, 13.640, 'Lubmin'], MARKGRAFENHEIDE = [54.190, 12.155, 'Markgrafenheide'];
const OFFSHORE = [
  [/He Dreiht/i, 'EnBW He Dreiht', HILGENRIEDERSIEL], [/Borkum Riffgrund 3/i, 'Borkum Riffgrund 3', HAMSWEHRUM],
  [/Borkum Riffgrund 2/i, 'Borkum Riffgrund 2', HILGENRIEDERSIEL], [/Borkum Riffgrund 1/i, 'Borkum Riffgrund 1', HILGENRIEDERSIEL],
  [/Hohe See/i, 'Hohe See', HILGENRIEDERSIEL], [/Albatros/i, 'Albatros', HILGENRIEDERSIEL], [/Veja Mate/i, 'Veja Mate', HILGENRIEDERSIEL],
  [/Merkur/i, 'Merkur', HILGENRIEDERSIEL], [/Global Tech/i, 'Global Tech I', HILGENRIEDERSIEL], [/Deutsche Bucht/i, 'Deutsche Bucht', HILGENRIEDERSIEL],
  [/Bard Offshore/i, 'BARD Offshore 1', HILGENRIEDERSIEL], [/Gode Wind 1/i, 'Gode Wind 1', HILGENRIEDERSIEL], [/Gode Wind 2/i, 'Gode Wind 2', HILGENRIEDERSIEL],
  [/Gode Wind 3/i, 'Gode Wind 3', HILGENRIEDERSIEL], [/Nordsee One/i, 'Nordsee One', HILGENRIEDERSIEL], [/^NC 1/i, 'NC 1', HILGENRIEDERSIEL],
  [/^NC 2/i, 'NC 2', HILGENRIEDERSIEL], [/Trianel Windpark Borkum/i, 'Trianel Windpark Borkum', HILGENRIEDERSIEL], [/alpha ventus/i, 'alpha ventus', HILGENRIEDERSIEL],
  [/Riffgat/i, 'Riffgat', PILSUM], [/Nordergr/i, 'Nordergründe', INHAUSERSIEL],
  [/Kaskasi/i, 'Kaskasi', BUESUM], [/Meerwind/i, 'Meerwind Süd | Ost', BUESUM], [/Nordsee Ost/i, 'Nordsee Ost', BUESUM], [/Amrumbank/i, 'Amrumbank West', BUESUM],
  [/DanTysk/i, 'DanTysk', BUESUM], [/Sandbank/i, 'Sandbank', BUESUM], [/Butendiek/i, 'Butendiek', BUESUM],
  [/Baltic Eagle/i, 'Baltic Eagle', LUBMIN], [/Arkona/i, 'Arkona', LUBMIN], [/Wikinger/i, 'Wikinger', LUBMIN], [/Windanker/i, 'Windanker', LUBMIN],
  [/Arcadis/i, 'Arcadis Ost 1', LUBMIN], [/^(EnBW )?Baltic 1/i, 'Baltic 1', MARKGRAFENHEIDE], [/^(EnBW )?Baltic 2/i, 'Baltic 2', MARKGRAFENHEIDE],
];

// ---------- border lines: [zone, to, label, share of that country's flow, own lat, lon, far lat, lon]. Substation positions
// are approximate (author's knowledge). `to` is a zone key where SMARD names the zone (and for France's Grand Est),
// otherwise the country code: the map joins that to the country's zone. Shares are indicative capacities, used only when
// a flow does not say which line it is on.
const LINES = [
  ['_DE50H', '_DK2', 'Kontek (Bentwisch – Bjæverskov)', 0.14, 54.100, 12.215, 55.458, 12.032],
  ['_DE50H', '_DK2', 'Kriegers Flak Combined Grid Solution', 0.10, 54.100, 12.215, 55.020, 12.930],
  ['_DETEN', '_DK1', 'Schleswig-Holstein – Kassø', 0.76, 54.310, 9.720, 55.030, 9.300],
  ['_DE50H', 'PL', 'Vierraden – Krajnik', 0.5, 53.085, 14.285, 53.210, 14.420],
  ['_DE50H', 'PL', 'Hagenwerder – Mikułowa', 0.5, 51.060, 14.955, 51.085, 15.150],
  ['_DE50H', 'CZ', 'Röhrsdorf – Hradec', 0.55, 50.860, 12.815, 50.390, 13.370],
  ['_DETEN', 'CZ', 'Etzenricht – Přeštice', 0.45, 49.630, 12.100, 49.575, 13.340],
  ['_DETEN', '_NO2', 'NordLink (Wilster – Tonstad)', 1, 53.925, 9.345, 58.670, 6.700],
  ['_DETEN', '_SE4', 'Baltic Cable (Lübeck – Trelleborg)', 1, 53.895, 10.795, 55.380, 13.150],
  ['_DEAMP', 'NL', 'Gronau – Hengelo', 0.28, 52.210, 7.030, 52.270, 6.760],
  ['_DEAMP', 'NL', 'Wesel – Doetinchem', 0.25, 51.650, 6.600, 51.970, 6.290],
  ['_DEAMP', 'NL', 'Selfkant – Maasbracht', 0.22, 51.000, 6.050, 51.150, 5.890],
  ['_DETEN', 'NL', 'Diele – Meeden', 0.25, 53.125, 7.310, 53.140, 6.930],
  ['_DEAMP', 'BE', 'ALEGrO, Oberzier – Lixhe', 1, 50.867, 6.465, 50.754, 5.669],
  ['_DEAMP', 'LU', 'Trier – Luxembourg (Creos)', 1, 49.800, 6.680, 49.660, 6.200],
  ['_DEAMP', '_FR44', 'Uchtelfangen / Ensdorf – Vigy', 0.65, 49.370, 6.950, 49.200, 6.300],
  ['_DETBW', '_FR44', 'Eichstetten – Muhlbach / Vogelgrun', 0.35, 48.095, 7.700, 47.985, 7.480],
  ['_DEAMP', 'CH', 'Tiengen – Beznau', 0.4, 47.630, 8.270, 47.552, 8.230],
  ['_DETBW', 'CH', 'Kühmoos – Laufenburg', 0.6, 47.625, 7.945, 47.555, 8.060],
  ['_DETEN', 'AT', 'Pirach – St. Peter', 0.5, 48.165, 12.770, 48.255, 13.080],
  ['_DEAMP', 'AT', 'Leupolz – Westtirol', 0.3, 47.750, 10.350, 47.240, 10.850],
  ['_DETBW', 'AT', 'Herbertingen – Bürs', 0.2, 48.060, 9.430, 47.150, 9.810],
];

const r1 = v => Math.round(v * 10) / 10;
const slug = s => s.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const inRing = (x, y, r) => { let v = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [a, b] = r[i], [c, d] = r[j]; if ((b > y) !== (d > y) && x < (c - a) * (y - b) / (d - b) + a) v = !v; } return v; };

async function main() {
  // ---------- zones (approximate outlines: whole federal states)
  const nuts = await input('nuts1_2024.geojson', GISCO);
  const state = Object.fromEntries(nuts.features.map(f => [f.properties.NUTS_ID, f.geometry]));
  const zones = {}, bb = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [z, [name, sl, , ids, la, lo]] of Object.entries(ZONES)) {
    const missing = ids.filter(i => !state[i]); if (missing.length) throw new Error('state missing: ' + missing);
    const rings = geoRings(dissolve(ids.map(i => state[i])), { tol: 0.8, minArea: 5 });
    for (const r of rings) for (const [x, y] of r) { bb[0] = Math.min(bb[0], x); bb[1] = Math.min(bb[1], y); bb[2] = Math.max(bb[2], x); bb[3] = Math.max(bb[3], y); }
    let [cx, cy] = ll(la, lo);
    if (!rings.reduce((v, r) => v !== inRing(cx, cy, r), false)) [cx, cy] = labelPoint(rings);
    zones[z] = { name, d: pathOf(rings), cx, cy, slug: sl };
  }
  const zoneOfRegion = Object.fromEntries(Object.entries(ZONES).map(([z, v]) => [v[2], z]));

  // ---------- power station blocks of 100 MW or more, in operation (reserve and mothballed blocks are left out)
  const meta = await input('smard_plants.json', `${SMARD}/power_plant_data/power_plant_metadata.json`);
  const words = await input('smard_lang_en.json', `${SMARD}/assets/translations/lang-en.json`);
  const text = {}; (function flat(o, p) { for (const k in o) typeof o[k] === 'string' ? (text[p + k] = o[k]) : flat(o[k], p + k + '.'); })(words, '');
  const units = [], feeds = {}, ids = new Set();
  const all = meta.plants.filter(p => p.country === 'KW-Land.Deutschland').flatMap(p => p.blocks.map(b => ({ p, b })));
  const byNumber = new Map(all.map(x => [x.b.id, x.b]));
  for (const [lead, name, others] of COMBINED) {
    const missing = [lead, ...others].filter(i => !byNumber.has(i)); if (missing.length) throw new Error(`combined unit ${name}: block missing ${missing}`);
    const b = byNumber.get(lead);
    for (const i of others) { b.power += byNumber.get(i).power; byNumber.get(i).power = 0; }
    b.combined = name;
  }
  const blocks = all.filter(({ b }) => b.power >= 100 && /^KW-Status\.in Betrieb$/i.test(b.status))
    .sort((a, b) => b.b.power - a.b.power || a.b.id.localeCompare(b.b.id));
  for (const { p, b } of blocks) {
    const z = zoneOfRegion[p.regionId]; if (!z) throw new Error(`unknown control area ${p.regionId} for ${p.code}`);
    const source = b.resource.replace('KW-Energieträger.', ''), plant = (text[p.name] || p.code).trim(), block = (text[b.nameChart] || '').trim();
    let fuel = FUEL[source] || 'Other';
    if (source === 'Wärme' && /Schkopau/.test(plant)) fuel = 'Coal';
    const place = plant.replace(/^(Pumped Storage Power Plant|Steam Power Plant|Community Power Plant|Power Plant|CCGT|CHP|Battery Storage) /, '');
    const norm = s => s.toLowerCase().replace(/[^a-zäöüß]/g, '');
    let name = !block ? place : norm(block).includes(norm(place.split(/[ /-]/)[0])) ? block : `${place} ${block}`;
    if (b.combined) name = b.combined;
    if (source === 'Mineralölprodukte') name += ' (oil)';
    let id = b.blockCode || ENTSOE_ID[b.id] || b.id; if (ids.has(id)) id = b.id; ids.add(id);
    units.push([id, ...ll(p.coordinates[0], p.coordinates[1]), z, fuel, name, r1(b.power)]);
    if (b.productionId) feeds[id] = [b.productionId, p.regionId];   // SMARD meters this block (published days late)
  }

  // ---------- offshore wind farms, from every offshore turbine in operation in the Marktstammdatenregister
  const q = new URLSearchParams({ page: '1', pageSize: '5000', filter: "Wind an Land oder auf See~eq~'889'~and~Betriebs-Status~eq~'35'" });
  const turbines = await input('mastr_offshore.json', `${MASTR}?${q}`);
  if (turbines.Data.length !== turbines.Total) throw new Error(`MaStR sent ${turbines.Data.length} of ${turbines.Total} turbines`);
  const farms = new Map(), unknown = new Set();
  for (const t of turbines.Data) {
    const hit = OFFSHORE.find(o => o[0].test(t.WindparkName || ''));
    if (!hit) { unknown.add(`${t.WindparkName} / ${t.EinheitName}`); continue; }
    const f = farms.get(hit[1]) || farms.set(hit[1], { landing: hit[2], mw: 0, lat: 0, lon: 0, n: 0 }).get(hit[1]);
    f.mw += t.Nettonennleistung / 1000;
    if (t.Breitengrad && t.Laengengrad) { f.lat += t.Breitengrad; f.lon += t.Laengengrad; f.n++; }
  }
  const offshore = { _DETEN: 0, _DE50H: 0 };
  for (const [name, f] of [...farms].sort((a, b) => b[1].mw - a[1].mw)) {
    if (!f.n) throw new Error('no position for ' + name);
    const lon = f.lon / f.n, z = lon < 10 ? '_DETEN' : '_DE50H';   // North Sea farms connect to TenneT, Baltic farms to 50Hertz
    offshore[z] += f.mw;
    units.push([`DE-OW-${slug(name)}`, ...ll(f.lat / f.n, lon), z, 'Wind', name, r1(f.mw), ...ll(f.landing[0], f.landing[1]), f.landing[2]]);
  }

  // ---------- installed capacity by control area and fuel, MW
  const cap = {}, years = new Set();
  for (const [z, v] of Object.entries(ZONES)) {
    const region = v[2], c = {};
    for (const [id, fuel] of Object.entries(CAPACITY)) {
      const f = `cap_${id}_${region}.json`;
      let j;
      if (fs.existsSync(path.join(IN, f))) j = await input(f);
      else {
        const r = await fetch(`${SMARD}/chart_data/${id}/${region}/index_year.json`, { signal: AbortSignal.timeout(30000) });
        if (r.status === 404) { j = { series: [] }; fs.writeFileSync(path.join(IN, f), JSON.stringify(j)); }
        else { if (!r.ok) throw new Error(`${r.status} capacity index ${id} ${region}`); const ts = (await r.json()).timestamps.at(-1); j = await input(f, `${SMARD}/chart_data/${id}/${region}/${id}_${region}_year_${ts}.json`); }
      }
      const last = j.series.filter(r => r[1] != null).at(-1); if (!last) continue;
      years.add(new Date(last[0] + 864e5).getUTCFullYear());
      c[fuel] = (c[fuel] || 0) + last[1];
    }
    // offshore: SMARD's figure or the farms in the register today, whichever is larger (the year's figure trails new farms)
    const off = Math.max(c.Offshore || 0, offshore[z] || 0); delete c.Offshore; c.Wind = (c.Wind || 0) + off;
    for (const u of units) if (u[3] === z && u[4] === 'Storage') c.Storage = (c.Storage || 0) + u[6];   // SMARD gives no battery total
    cap[z] = Object.fromEntries(Object.entries(c).filter(x => x[1] > 0).map(([f, mw]) => [f, Math.round(mw)]));
  }

  const lines = LINES.map(([zone, to, label, share, a, b, c, d]) => { const [x1, y1] = ll(a, b), [x2, y2] = ll(c, d); return { zone, to, label, share, x1, y1, x2, y2 }; });
  const geo = { cc: 'de', name: 'Germany', view: [Math.floor(bb[0]), Math.floor(bb[1]), Math.ceil(bb[2]), Math.ceil(bb[3])], zones, links: LINKS, units, cap, lines,
    feeds };   // station id -> [SMARD series, region], for server/de.mjs's metered output per block
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'geo-de.json'), JSON.stringify(geo));

  console.log(`Germany: ${Object.keys(zones).length} zones, ${units.length} stations (${blocks.length} blocks or combined units of 100 MW or more, ${farms.size} offshore wind farms from ${turbines.Data.length} turbines), ${Object.keys(feeds).length} blocks with a SMARD feed, ${lines.length} lines, view ${geo.view.join(' ')} km`);
  if (unknown.size) console.log(`  offshore turbines with no farm in the table (left out): ${unknown.size}\n   ${[...unknown].slice(0, 10).join('\n   ')}`);
  console.log(`  installed capacity: SMARD, ${[...years].sort().join(', ')}`);
  for (const z of Object.keys(ZONES)) {
    const fuels = [...new Set(units.filter(u => u[3] === z).map(u => u[4]))];
    console.log(`  ${z}: drawn / installed MW: ${fuels.map(f => `${f} ${Math.round(units.filter(u => u[3] === z && u[4] === f).reduce((s, u) => s + u[6], 0))}/${cap[z][f] || 0}`).join(', ')}`);
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
