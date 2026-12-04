// Adds metropolitan France to data/geo.json: 13 regions, every power station of 10 MW or more, installed capacity by
// region and fuel, and France's borders. Run after reproject_eu.mjs; safe to re-run.
//   node scripts/build_fr.mjs
// Sources (downloaded into inputs/fr, inputs/eu on first run):
//   Regions        Eurostat GISCO, NUTS 2021 level 1 (the French regions), 1:1 million
//   Stations       Registre national des installations de production et de stockage d'électricité (RTE and the
//                  distribution operators, on ODRÉ): name, EIC code, commune, region, fuel, technology, capacity
//   Station places Commune centres from geo.api.gouv.fr (INSEE and IGN); offshore wind farms placed at sea by hand below
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ll, pathOf, geoRings, labelPoint } from './eu_proj.mjs';
import { CRS, input } from './reproject_eu.mjs';

async function inputText(name, url) {   // like input(), for pages that are not JSON
  const f = path.join(ROOT, 'inputs', 'eu', name);
  if (!fs.existsSync(f)) { fs.mkdirSync(path.dirname(f), { recursive: true }); const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (power-flow map build)' } }); if (!r.ok) throw new Error(`${r.status} ${url}`); fs.writeFileSync(f, await r.text()); }
  return fs.readFileSync(f, 'utf8');
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ODRE = 'https://odre.opendatasoft.com/api/explore/v2.1/catalog/datasets/registre-national-installation-production-stockage-electricite-agrege';
const GISCO = 'https://gisco-services.ec.europa.eu/distribution/v2';
const enc = encodeURIComponent;

// INSEE region code -> [zone key, NUTS 1, name, slug]
const REG = {
  11: ['_FR11', 'FR1', 'Île-de-France', 'ile-de-france'], 24: ['_FR24', 'FRB', 'Centre-Val de Loire', 'centre-val-de-loire'],
  27: ['_FR27', 'FRC', 'Bourgogne-Franche-Comté', 'bourgogne-franche-comte'], 28: ['_FR28', 'FRD', 'Normandie', 'normandie'],
  32: ['_FR32', 'FRE', 'Hauts-de-France', 'hauts-de-france'], 44: ['_FR44', 'FRF', 'Grand Est', 'grand-est'],
  52: ['_FR52', 'FRG', 'Pays de la Loire', 'pays-de-la-loire'], 53: ['_FR53', 'FRH', 'Bretagne', 'bretagne'],
  75: ['_FR75', 'FRI', 'Nouvelle-Aquitaine', 'nouvelle-aquitaine'], 76: ['_FR76', 'FRJ', 'Occitanie', 'occitanie'],
  84: ['_FR84', 'FRK', 'Auvergne-Rhône-Alpes', 'auvergne-rhone-alpes'], 93: ['_FR93', 'FRL', "Provence-Alpes-Côte d'Azur", 'provence-alpes-cote-dazur'],
  94: ['_FR94', 'FRM', 'Corse', 'corse'],
};
// What RTE's regional figures call each fuel, and which register fuels count towards it
const CLASS = f => ({ NUCLE: 'nuclear', THERM: 'thermal', GEOTH: 'thermal', AUTRE: 'thermal', EOLIE: 'wind', SOLAI: 'solar', HYDLQ: 'hydro', MARIN: 'hydro', BIOEN: 'bio', STOCK: 'battery' })[f];
function fuelOf(r) {
  switch (r.codefiliere) {
    case 'NUCLE': return 'Nuclear'; case 'EOLIE': return 'Wind'; case 'SOLAI': return 'Solar'; case 'BIOEN': return 'Biomass';
    case 'HYDLQ': case 'MARIN': return 'Hydro'; case 'STOCK': return 'Storage';
    case 'THERM': return /fioul|gazole|pétrole|oil/i.test(r.combustible || '') ? 'Oil' : /charbon|houille/i.test(r.combustible || '') ? 'Coal' : 'Gas';
  }
  return 'Other';
}
// Offshore wind arrays, placed at sea (approximate centres); the register gives only the commune where they connect
const OFFSHORE = [[/BAIE-DE-ST-BRIEUC/i, 48.86, -2.54], [/BANC-DE-GUERANDE/i, 47.17, -2.60], [/HAUTES ?- ?FALAISES/i, 49.88, 0.21], [/RIDENS-DE-DIEPPE|DIEPPE/i, 50.11, 1.19],
  [/VENT-DES-ILES/i, 46.88, -2.45], [/COURSEULLES|CALVADOS/i, 49.45, -0.52], [/GRUISSAN/i, 43.05, 3.30], [/LEUCATE/i, 42.93, 3.18], [/PROVENCE GRAND LARGE/i, 43.25, 4.92]];
// Paris, Lyon and Marseille are listed by arrondissement in the register but by city in the commune list
const CITY = c => /^751\d\d$/.test(c) ? '75056' : /^6938\d$/.test(c) ? '69123' : /^132\d\d$/.test(c) ? '13055' : c;
const title = s => s.toLowerCase().replace(/(^|[\s\-'(])(\p{L})/gu, (m, a, b) => a + b.toUpperCase()).replace(/\b(De|Du|Des|La|Le|Les|Sur|Sous|En|Et|D'|L')\b/g, w => w.toLowerCase());
function niceName(r) {
  const n = (r.nominstallation || '').trim().replace(/^[\w.]+-(?=(?:CENTRALE|FERME|USINE|PARC) )/i, '').replace(/-\d+$/, ''), fuelWord = { Nuclear: 'Nuclear', Wind: 'Wind farm', Solar: 'Solar park', Hydro: 'Hydro', Gas: 'Gas', Oil: 'Oil', Coal: 'Coal', Biomass: 'Biomass', Storage: 'Battery', Other: 'Plant' }[fuelOf(r)];
  if (!n || /^confidentiel$/i.test(n)) return `${fuelWord}, ${r.commune}`;
  const m = /\bDE (?:LA |L'|LE )?((?:CENTRALE|FERME|USINE|PARC|STATION|CENTRE)\b.*)$/i.exec(n);
  let s = title(m ? m[1] : n.replace(/^\S+\s+-\s+/, '')).replace(/\s+/g, ' ');
  // "Centrale Nucleaire de Bugey (le)" -> "Bugey"; "Ferme Eolienne de Gruissan" -> "Gruissan wind farm"
  const place = /^(?:Centrale|Usine|Station)\s+(?:Nucleaire|Nucléaire|Hydraulique|Hydroelectrique|Hydroélectrique|Thermique|Electrique|Électrique)?\s*(?:de|du|des|d')\s*(.+)$/i.exec(s);
  const farm = /^(?:Ferme|Parc)\s+(?:Eolienne|Éolienne|Solaire|Photovoltaique|Photovoltaïque)\s*(?:en Mer\s*)?(?:de|du|des|d')\s*(.+)$/i.exec(s);
  if (place) s = place[1]; else if (farm) s = `${farm[1]} ${fuelOf(r) === 'Solar' ? 'solar park' : 'wind farm'}`;
  return s.replace(/\s*\((le|la|les|l')\)\s*/i, ' ').trim();
}

async function main() {
  const gf = path.join(ROOT, 'data', 'geo.json'), geo = JSON.parse(fs.readFileSync(gf, 'utf8'));
  if (geo.crs !== CRS) throw new Error('run scripts/reproject_eu.mjs first');
  for (const k of Object.keys(geo.zones)) if (geo.zones[k].fr) delete geo.zones[k];

  // ---- regions
  const nuts = await input('nuts1.geojson', `${GISCO}/nuts/geojson/NUTS_RG_01M_2021_4326_LEVL_1.geojson`);
  const byNuts = Object.fromEntries(nuts.features.map(f => [f.properties.NUTS_ID, f]));
  const bb = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [code, [z, n1, name, slug]] of Object.entries(REG)) {
    const rings = geoRings(byNuts[n1].geometry, { tol: 1.0, minArea: 3 }), [cx, cy] = labelPoint(rings);
    for (const r of rings) for (const [x, y] of r) { bb[0] = Math.min(bb[0], x); bb[1] = Math.min(bb[1], y); bb[2] = Math.max(bb[2], x); bb[3] = Math.max(bb[3], y); }
    geo.zones[z] = { name, d: pathOf(rings), cx, cy, fr: true, insee: code, slug, ...(code === '94' ? { island: true } : {}) };
  }

  geo.views = { ...(geo.views || {}), fr: bb.map(v => Math.round(v)) };   // France's extent, for the country tab

  // ---- stations
  const where = enc('regime="En service" and puismaxinstallee>=10000');
  const units = await input('../fr/units.json', `${ODRE}/exports/json?select=nominstallation,codeeicresourceobject,codeinseecommune,codeinseecommuneimplantation,commune,coderegion,codefiliere,combustible,codetechnologie,puismaxinstallee&where=${where}&limit=-1`);
  const communes = await input('../fr/communes.json', 'https://geo.api.gouv.fr/communes?fields=code,centre&format=json');
  const delegated = await input('../fr/communes_deleguees.json', 'https://geo.api.gouv.fr/communes_associees_deleguees?fields=code,centre&format=json');
  const centre = new Map([...delegated, ...communes].filter(c => c.centre).map(c => [c.code, c.centre.coordinates]));
  const out = [], missed = [];
  units.forEach((r, i) => {
    const reg = REG[r.coderegion]; if (!reg || r.coderegion === '94') return;   // overseas, and Corsica (not in RTE's regional real-time data)
    const fuel = fuelOf(r), off = r.codefiliere === 'EOLIE' && /^M\./.test(r.codetechnologie || '') ? OFFSHORE.find(o => o[0].test(r.nominstallation || '')) : null;
    const c = centre.get(CITY(r.codeinseecommuneimplantation || '')) || centre.get(CITY(r.codeinseecommune || ''));
    if (!c && !off) { missed.push(r); return; }
    const land = c ? ll(c[1], c[0]) : null, at = off ? ll(off[1], off[2]) : land;
    // [id, x, y, zone, fuel, name, MW, class, landing x, landing y, landing commune]
    out.push([r.codeeicresourceobject || `FR${i}`, at[0], at[1], reg[0], fuel, niceName(r), Math.round(r.puismaxinstallee / 100) / 10, CLASS(r.codefiliere),
      ...(off && land ? [land[0], land[1], r.commune] : [])]);
  });
  geo.frUnits = out;

  // ---- RTE's metered units (hourly output, published per unit): link each to a station in the register, by EIC code where the
  // register lists the unit, otherwise by site name (the register often lists a plant once, RTE each of its units)
  const page = await inputText('../fr/rte_units.html', 'https://www.services-rte.com/en/view-data-published-by-rte/generation-achieved-by-unit.html');
  const rte = [...new Map([...page.replace(/&#034;/g, '"').matchAll(/\{"unit_eic_code":"([^"]+)","name":"([^"]+)","production_type":"([^"]+)"\}/g)].map(m => [m[1], { eic: m[1], name: m[2], type: m[3] }])).values()];
  const rteClass = t => /Nuclear/.test(t) ? 'nuclear' : /Fossil|Other/.test(t) ? 'thermal' : /Hydro/.test(t) ? 'hydro' : /Wind/.test(t) ? 'wind' : /Biomass/.test(t) ? 'bio' : null;
  const norm = x => (x || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\b(centrale|nucleaire|hydraulique|thermique|wind farm|ferme|eolienne|groupe|tranche|tac|tg|cc|cycle|combine)\b/g, '').replace(/[^a-z]/g, '');
  const byId = new Map(out.map(u => [u[0], u])), regRows = new Map(units.map(r => [r.codeeicresourceobject, r]));
  geo.frRte = {}; const unlinked = [];
  for (const r of rte) {
    if (byId.has(r.eic)) { geo.frRte[r.eic] = r.eic; continue; }
    const key = norm(r.name.replace(/\s+(\d+|[IVX]+|[A-Z])$/, '').replace(/\s+(\d+|[IVX]+)$/, '')), cls = rteClass(r.type);
    const cand = out.filter(u => u[7] === cls && (norm(u[5]) === key || norm(u[5]).startsWith(key) || key.startsWith(norm(u[5])) || norm(regRows.get(u[0])?.commune) === key));
    if (cand.length) geo.frRte[r.eic] = cand.sort((a, b) => b[6] - a[6])[0][0]; else unlinked.push(r);
  }
  console.log(`RTE metered units: ${rte.length}, linked to stations ${Object.keys(geo.frRte).length}`);
  for (const r of unlinked) console.log('  not linked:', r.name, r.type, r.eic);

  // ---- installed capacity of every size, by region and fuel class: the denominators for sharing out RTE's regional totals
  const caps = await input('../fr/captotals.json', `${ODRE}/records?select=coderegion,codefiliere,sum(puismaxinstallee)%20as%20kw&group_by=coderegion,codefiliere&where=${enc('regime="En service"')}&limit=300`);
  geo.frCap = {};
  for (const r of caps.results) { const reg = REG[r.coderegion], k = CLASS(r.codefiliere); if (!reg || !k) continue;
    const z = (geo.frCap[reg[0]] ||= {}); z[k] = Math.round(((z[k] || 0) + r.kw / 1000) * 10) / 10; }

  // ---- links to Britain: the French ends, where the converter stations are
  const FAR = { INTFR: ['_FR32', 50.894, 1.774], INTELEC: ['_FR32', 50.925, 1.795], INTIFA2: ['_FR28', 49.153, -0.262] };
  for (const c of geo.ics) { const f = FAR[c.key]; if (!f) continue; c.far = f[0]; c.farSys = 'fr'; [c.x2, c.y2] = ll(f[1], f[2]); }
  for (const c of geo.ics) if (c.far && !c.farSys) c.farSys = 'ie';

  // ---- France's other borders, as lines (docs/COUNTRY.md): RTE publishes one scheduled exchange per border (Belgium and
  // Germany as one figure); each is shared between the regions it enters by an indicative split of the lines' capacity.
  // The Belgian lines are used only while Belgium is not on the map: once it is, Belgium lists that border (Elia meters it).
  // [to, label, zone, share, French substation lat/lon, a point across the border lat/lon] (substation positions approximate)
  const B = [['ES', 'Baixas – Santa Llogaia', '_FR76', 0.6, 42.75, 2.81, 42.0, 2.4], ['ES', 'Argia – Hernani', '_FR75', 0.4, 43.34, -1.70, 43.15, -2.4],
    ['IT', 'Albertville / Villarodin – Piossasco', '_FR84', 0.85, 45.20, 6.65, 45.07, 7.68], ['IT', 'Menton – Camporosso', '_FR93', 0.15, 43.79, 7.48, 44.0, 8.2],
    ['CH', 'Génissiat – Verbois', '_FR84', 0.5, 46.14, 5.86, 46.35, 6.75], ['CH', 'Sierentz – Laufenburg', '_FR44', 0.35, 47.65, 7.45, 47.55, 8.25], ['CH', 'Mambelin – Bassecourt', '_FR27', 0.15, 47.45, 6.85, 47.10, 7.35],
    ['DE', 'Vigy – Ensdorf, Muhlbach – Eichstetten', '_FR44', 1, 49.20, 6.35, 49.45, 7.35],
    ['BE', 'Avelin / Mastaing – Avelgem', '_FR32', 0.55, 50.54, 3.08, 50.78, 3.44], ['BE', 'Lonny – Achêne, Moulaine – Aubange', '_FR44', 0.45, 49.80, 4.58, 50.27, 5.07]];
  geo.frLines = B.map(([to, label, zone, share, la, lo, fa, fo]) => { const [x1, y1] = ll(la, lo), [x2, y2] = ll(fa, fo); return { cty: 'fr', zone, to, label, share, x1, y1, x2, y2 }; });
  delete geo.frBorders;

  fs.writeFileSync(gf, JSON.stringify(geo));
  const mw = a => Math.round(a.reduce((s, u) => s + u[6], 0));
  console.log(`France: ${Object.keys(REG).length} regions, ${out.length} stations (${mw(out)} MW) placed, ${missed.length} not placed (${Math.round(missed.reduce((s, r) => s + r.puismaxinstallee, 0) / 1000)} MW)`);
  for (const r of missed) console.log('  not placed:', r.nominstallation, r.commune, r.codefiliere, r.puismaxinstallee / 1000, 'MW');
}
main().catch(e => { console.error(e); process.exit(1); });
