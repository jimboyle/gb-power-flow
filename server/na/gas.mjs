// Stocks in Bcf, trade and throughput in MMcf/day. See docs/na/gas.md.
import { naturalGas } from './eia.mjs';
import { ll } from './projection.mjs';
import { unzip } from './zip.mjs';
import { memo, fetchRetry, bad, nap } from '../util.mjs';

const H = 3600000;
const date = d => d.slice(0,4) + '-' + d.slice(4,6) + (d.length > 6 ? '-' + d.slice(6) : '');
const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');
const totalIds = { caToUs:'NG.N9102CN2.M', usToCa:'NG.N9132CN2.M', mxToUs:'NG.N9102MX2.M', usToMx:'NG.N9132MX2.M' };
const lngId = 'NG.NGM_EPG0_EVT_NUS-Z00_MMCF.M';
const extra = { 'corpus-christi':[27.89,-97.26], 'cameron-calcasieu-pass':[29.76,-93.32], plaquemines:[29.65,-89.96] };

export function parseGas(text) {
  const series = new Map(), points = [], exports = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"series_id"')) continue;
    const s = JSON.parse(line);
    if (!s.data?.length) continue;
    if (s.f === 'W' && s.series_id.includes('_SWO_R') || s.series_id === 'NG.RNGWHHD.D') series.set(s.series_id, s.data);
    if (s.f !== 'M' || s.units !== 'Million Cubic Feet') continue;
    if (Object.values(totalIds).includes(s.series_id) || s.series_id === lngId) series.set(s.series_id,s.data);
    const match = /^(.+?, [A-Z]{2})\s+Natural Gas Pipeline (Imports From|Exports to) (Canada|Mexico), Monthly$/i.exec(s.name);
    if (match) points.push({ name:match[1], dir:/Imports/i.test(match[2])?'in':'out', border:match[3]==='Canada'?'CA-US':'MX-US', data:s.data });
    if (/_ENG_Y\w+-Z00_MMCF\.M$/.test(s.series_id)) exports.push({name:s.name.split(/\s+Liquefied Natural Gas/i)[0], data:s.data});
  }
  if (!series.size) throw bad('No EIA natural gas series');
  return {series,points,exports};
}

// EIA Weekly Natural Gas Storage Report, the release file (public domain): hours to days ahead of the bulk archive.
// Billion cubic feet. It redirects to a signed URL, which fetch follows.
export function parseWeekly(j) {
  const regions = {};
  for (const id of [48,31,32,33,34,35]) {
    const s = j?.series?.find(x => x.series_id === 'png.nw2_epg0_swo_r'+id+'_bcf.w'), c = s?.calculated;
    const bcf = s?.data?.find(([d]) => d === j.current_week)?.[1];
    if (s?.units !== 'billion cubic feet' || !Number.isFinite(bcf)) throw bad('EIA weekly storage file changed');
    const n = v => Number.isFinite(v) ? v : null;
    regions[id] = {bcf, change:n(c?.net_change), yearAgo:n(s.data.find(([d]) => d === j.year_ago)?.[1]), avg5:n(c?.['5yr-avg'])};
  }
  return {week:j.current_week.replaceAll('-',''), regions};
}
const weeklyStorage = () => memo('na:gas:wngsr', H/4, async () => parseWeekly(await fetchRetry('https://ir.eia.gov/ngs/wngsr.json', {timeout:12000})));

export function figures({series,points,exports}, t, weekly) {
  const until = new Date(t).toISOString().slice(0,10).replaceAll('-','');
  const latest = id => (series.get(id)||[]).filter(([d,v]) => d <= until && Number.isFinite(v));
  const history = latest('NG.RNGWHHD.D').slice(0,60).reverse().map(([d,v]) => [date(d),v]);
  const price = history.length ? {hub:'Henry Hub',unit:'$/MMBtu',day:history.at(-1)[0],value:history.at(-1)[1],series:history,credit:'EIA'} : null;
  const stocks = id => latest('NG.NW2_EPG0_SWO_R'+id+'_BCF.W');
  const bulkWeek = stocks(48)[0]?.[0];
  // The release file wins for its own week, unless the bulk archive is already past it or t is before it.
  const fresh = weekly && weekly.week <= until && !(weekly.week < bulkWeek) ? weekly : null;
  const week = fresh?.week ?? bulkWeek;
  function level(id) {
    if (fresh) return fresh.regions[id];
    const a = stocks(id), bcf = a[0]?.[1];
    if (!week || a[0]?.[0] !== week) return null;
    // Closest weekly observation to the same calendar day in each previous year.
    const prev = Array.from({length:5}, (_,i) => {
      const target = Date.parse((+week.slice(0,4)-i-1)+date(week).slice(4));
      return a.find(([d]) => Math.abs(Date.parse(date(d))-target) < 4*86400000)?.[1];
    });
    return {bcf, change:a[1]?bcf-a[1][1]:null, yearAgo:prev[0]??null, avg5:prev.every(Number.isFinite)?prev.reduce((a,b)=>a+b)/5:null};
  }
  const storage = week ? {week:date(week),unit:'Bcf',total:level(48),regions:{east:level(31),midwest:level(32),south_central:level(33),mountain:level(34),pacific:level(35)}} : null;
  const daily = (a,m) => {
    const v = a?.find(([d]) => d===m)?.[1];
    return Number.isFinite(v) ? v/new Date(Date.UTC(+m.slice(0,4), +m.slice(4), 0)).getUTCDate() : null;
  };
  const m = latest(totalIds.caToUs)[0]?.[0], l = latest(lngId)[0]?.[0];
  const borders = m ? {month:date(m),unit:'MMcf/d',points:{},totals:Object.fromEntries(Object.entries(totalIds).map(([k,id])=>[k,daily(series.get(id),m)]))} : null;
  if (m) for (const p of points) {
    const v = daily(p.data,m);
    if (v == null) continue;
    const key = slug(p.name).replace('sault-st-marie','sault-ste-marie').replace('rio-grande-tx','rio-grande-city-tx');
    (borders.points[key] ||= {name:p.name,border:p.border,in:null,out:null})[p.dir] = v;
  }
  const lng = l ? {month:date(l),unit:'MMcf/d',total:daily(series.get(lngId),l),terminals:{}} : null;
  if (l) for (const p of exports) {
    const out = daily(p.data,l);
    if (!out) continue;
    const id = slug(p.name.split(',')[0]), coords = extra[id];
    const [x,y] = coords ? ll(...coords) : [null,null];
    lng.terminals[id] = {name:p.name,out,x,y};
  }
  return {storage,borders,lng,price};
}

// ---------- Mexico: CENAGAS, Boletin electronico of the SISTRANGAS (the national integrated pipeline system).
// Daily injections and extractions by commercial node in GJ/day, published monthly, and CENAGAS's own network map.
// Terms: https://www.gob.mx/terminos (linked from the bulletin). Their use clause allows personal viewing only; their
// intellectual-property clause says gob.mx information is public if the address and date consulted are given. The owner
// chose the second (2026-12-27), so this is ON, with that citation on the page; CENAGAS=0 turns it off.
// Nothing from it is stored in the repo.
const CEN = 'https://boletin-gestor.cenagas.gob.mx';
export const GJ_PER_MMCF = 1037 * 1.055056;   // EIA's average heat content, 1,037 Btu per cubic foot
// Node and tariff-zone positions are APPROXIMATE (CENAGAS publishes none): the named place, checked where possible
// against the ends of the named stretches on CENAGAS's map. [lat, lon]. Nodes not listed are not drawn.
const MX_NODES = {
  V030:[31.42,-106.46], V078:[25.5,-103.65], V028:[25.81,-99.19], V032:[26.19,-98.44], V033:[26.15,-98.35], V034:[26.1,-98.3],
  V067:[26.05,-98.28], V061:[25.68,-99.46], V9B6:[26.0,-98.45], V077:[26.05,-98.45], V079:[25.98,-98.35], V037:[25.7,-100.2],
  V055:[22.45,-97.9], V905:[20.52,-97.48], V074:[20.94,-97.35], V062:[20.76,-100.31], V918:[20.56,-103.2],
  V045:[18.81,-97.19], V908:[18.82,-96.4], V024:[17.91,-93.19], V025:[17.95,-93.25], V907:[18.07,-94.07]
};
const MX_ZONES = { 1:[27.2,-104.8], 2:[25.45,-101.0], 3:[25.4,-100.0], 4:[22.6,-98.3], 5:[20.6,-99.6], 6:[20.9,-102.0],
  7:[19.1,-97.6], 8:[17.9,-94.3], 9:[16.3,-95.3] };

// The first sheet of CENAGAS's download as [{header: text}]
export function sheet(buf) {
  const z = new Map(unzip(buf)), plain = x => x.replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&amp;/g,'&');
  const texts = x => plain([...x.matchAll(/<(?:x:)?t[^>]*>([\s\S]*?)<\/(?:x:)?t>/g)].map(m=>m[1]).join(''));
  const shared = [...(z.get('xl/sharedStrings.xml')||'').matchAll(/<(?:x:)?si>([\s\S]*?)<\/(?:x:)?si>/g)].map(m=>texts(m[1]));
  const rows = [...(z.get('xl/worksheets/sheet1.xml')||'').matchAll(/<(?:x:)?row[^>]*>([\s\S]*?)<\/(?:x:)?row>/g)].map(([,r]) => {
    const row = {};
    for (const [,col,attr,body] of r.matchAll(/<(?:x:)?c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:x:)?c>)/g)) {
      const v = body && /<(?:x:)?v>([\s\S]*?)<\/(?:x:)?v>/.exec(body)?.[1];
      row[col] = /t="s"/.test(attr) ? shared[+v] : /t="inlineStr"/.test(attr) ? texts(body) : v == null ? '' : plain(v);
    }
    return row;
  });
  return rows.slice(1).map(r => Object.fromEntries(Object.entries(rows[0]).map(([c,h]) => [h.trim(), r[c] ?? ''])));
}

// Rows of the two downloads -> the latest day present in both.
export function mexico(injections, extractions) {
  const day = r => /^\d+(\.\d+)?$/.test(r.Fecha) ? new Date((+r.Fecha-25569)*86400000).toISOString().slice(0,10) : r.Fecha;
  const out = new Set(extractions.map(day));
  const last = injections.map(day).filter(d => out.has(d)).sort().at(-1);
  if (!last) throw bad('No CENAGAS day');
  const node = r => {
    const gj = r.Cantidad === '' ? NaN : +r.Cantidad, name = r['Nodo Comercial'];
    if (!name || !Number.isFinite(gj)) return null;
    return {id:name.split(' ')[0], name, zone:r.Zona.replace(/\D/g,''), gj:Math.round(gj), mmcfd:gj/GJ_PER_MMCF};
  };
  const day1 = rows => rows.filter(r => day(r) === last);
  const xy = c => c ? ll(...c) : [null,null];
  const points = day1(injections).map(r => { const n = node(r); if (!n) return null; const [x,y] = xy(MX_NODES[n.id]); return {...n, origin:/import/i.test(r.Origen)?'import':'national', x, y}; }).filter(Boolean);
  const exits = day1(extractions).map(node).filter(Boolean);
  const total = a => a.reduce((v,p) => v+p.mmcfd, 0);
  const zones = Object.entries(MX_ZONES).map(([id,c]) => {
    const [x,y] = xy(c), mine = exits.filter(p => p.zone === id).sort((a,b) => b.mmcfd-a.mmcfd);
    return {id, x, y, injection:total(points.filter(p => p.zone === id)), extraction:total(mine), nodes:mine.length, top:mine.slice(0,8).map(({name,gj,mmcfd}) => ({name,gj,mmcfd}))};
  }).filter(z => z.nodes || z.injection);
  return {day:last, unit:'MMcf/d', published:'GJ/d', gjPerMMcf:GJ_PER_MMCF, total:{injection:total(points), imports:total(points.filter(p=>p.origin==='import')), extraction:total(exits)}, points, zones};
}

// CENAGAS's download takes 40-60 s or more per file (timed 2026-12-27), and the figures change once a month. So wait up
// to 2 minutes, and when it fails, answer with the last good download for the same day (or any day, if none).
const mxGood = new Map();
async function cenagasFlows(at) {
  const iso = ms => new Date(ms).toISOString().slice(0,10), to = iso(at);
  try {
    const v = await memo('na:gas:mx:'+to, 6*H, async () => {
      const get = async tipo => sheet(await fetchRetry(`${CEN}/Multimedia/DescargarExcel?tipo=${tipo}&fechaInicio=${iso(at-100*86400000)}&fechaFin=${to}`,
        {timeout:120000, tries:2, as:async r => { if (!r.ok) throw new Error('HTTP '+r.status); return Buffer.from(await r.arrayBuffer()); }}));
      const [a,b] = await Promise.all([get('Inyecciones'), get('Extracciones')]);
      return {...mexico(a,b), retrieved:iso(Date.now()), url:CEN+'/Multimedia/InyeccionesExtracciones'};
    });
    mxGood.set(to, v); mxGood.set('latest', v);
    return v;
  } catch (e) {
    const v = mxGood.get(to) || mxGood.get('latest');
    if (v) return v;
    throw e;
  }
}

// Douglas-Peucker on [x, y] km
export function thin(line, tol) {
  if (line.length < 3) return line;
  const [ax,ay] = line[0], [bx,by] = line.at(-1), dx = bx-ax, dy = by-ay, len = dx*dx+dy*dy;
  let far = 0, at = 0;
  for (let i = 1; i < line.length-1; i++) {
    const [x,y] = line[i], k = len ? Math.max(0, Math.min(1, ((x-ax)*dx+(y-ay)*dy)/len)) : 0;
    const d = Math.hypot(x-ax-k*dx, y-ay-k*dy);
    if (d > far) { far = d; at = i; }
  }
  return far > tol ? [...thin(line.slice(0,at+1),tol).slice(0,-1), ...thin(line.slice(at),tol)] : [line[0], line.at(-1)];
}

// The layers of CENAGAS's SISTRANGAS map (GeoJSON wrapped in a script), one path per operator, about 1.5 km. 37 MB
// downloaded, kept 7 days.
const MX_LAYERS = ['SistemaNacionaldeGasoductos_7','TAGPipelinesSur_1','TAGPipelinesNorte_2','GasoductosdelNoreste_3',
  'GasoductosdelBajo_5','GasoductosdeTamaulipas_6','GasNaturaldelNoroeste_4'];
const cenagasRoutes = () => memo('na:gas:mx-map', 7*24*H, async () => {
  const systems = new Map();
  for (const name of MX_LAYERS) {
    const js = await fetchRetry(`${CEN}/Map/MapBase/layers/${name}.js`, {as:'text', timeout:60000});
    for (const f of JSON.parse(js.slice(js.indexOf('{'), js.lastIndexOf('}')+1)).features) {
      const g = f.geometry, operator = String(f.properties?.SistemaIntegrado || 'SISTRANGAS').replace(/,? S\.? ?(de|A)\.?.*$/i,'');
      for (const line of g?.type === 'LineString' ? [g.coordinates] : g?.type === 'MultiLineString' ? g.coordinates : []) {
        const l = thin(line.map(([lon,lat]) => ll(lat,lon)), 1.5);
        if (l.length < 3 && Math.hypot(l.at(-1)[0]-l[0][0], l.at(-1)[1]-l[0][1]) < 1.5) continue;   // stubs shorter than the tolerance
        systems.set(operator, (systems.get(operator) || '') + 'M' + l.map(p => p.join(',')).join('L'));
      }
    }
  }
  return [...systems].map(([operator,d]) => ({operator, type:'interstate', d}));
});

async function cenagas(at, notes) {
  if (process.env.CENAGAS === '0') return null;
  // The map is slow to download the first time: answer without it rather than keep the page waiting.
  // The flows download is slow too (cenagasFlows): wait 10 s, then answer without it; it carries on into the cache.
  const slow = () => nap(10000).then(() => { throw new Error('slow'); });
  const map = cenagasRoutes(), [flows, pipes] = await Promise.allSettled([Promise.race([cenagasFlows(at), slow()]), Promise.race([map, nap(10000).then(() => null)])]);
  if (flows.status === 'rejected') notes.push(flows.reason?.message === 'slow' ? 'CENAGAS flows are still loading.' : 'CENAGAS flows are unavailable.');
  if (pipes.status === 'rejected' || !pipes.value) notes.push('The CENAGAS pipeline map is not loaded yet.');
  const p = pipes.value || null;
  return flows.status === 'fulfilled' ? {...flows.value, pipes:p} : p ? {pipes:p, points:[], zones:[]} : null;
}

// CER CSV. Distinct key points can carry the same gas, so never add them up.
async function pipeline(system) {
  const csv = await fetchRetry('https://www.cer-rec.gc.ca/open/energy/throughput-capacity/'+system+'-throughput-and-capacity.csv',
    {as:'text',timeout:16000,tries:1});
  if (!csv.split('\n',1)[0].includes('Throughput (1000 m3/d)')) throw bad('CER columns changed');
  const records = new Map();
  for (const line of csv.trim().split(/\r?\n/).reverse()) {
    const [day,,,,,name,point,lat,lon,direction,trade,cap,v] = line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/);
    if (!v || !Number.isFinite(+v) || !(+lat>0 && +lon<0)) continue;
    const id = system+'-'+slug(point);
    if (records.has(id)) continue;
    const [x,y] = ll(+lat,+lon);
    records.set(id,{id,system:name,name:point,x,y,day,direction,trade,mmcfd:+v*0.0353146667,capacity:cap && Number.isFinite(+cap)?+cap*0.0353146667:null});
  }
  return [...records.values()];
}

export async function respond(t) {
  const at = t ?? Date.now(), notes = [];
  const [mx,weekly,us,...systems] = await Promise.allSettled([
    cenagas(at,notes),
    weeklyStorage(),
    memo('na:gas:eia',6*H,async()=>parseGas(await naturalGas())),
    ...['ngtl','foothills','alliance','westcoast'].map(k=>memo('na:gas:'+k,24*H,()=>pipeline(k)))
  ]);
  const points = systems.flatMap(s=>s.status==='fulfilled'?s.value:[]).filter(p=>p.day<=new Date(at).toISOString().slice(0,10));
  if (us.status==='rejected' && !points.length && !weekly.value) throw bad('Gas publishers unavailable');
  if (us.status==='rejected') notes.push('US gas data unavailable.');
  if (systems.some(s=>s.status==='rejected')) notes.push('Some Canadian pipeline reports are unavailable.');
  const canada = points.length ? {points,unit:'MMcf/d',day:points.map(p=>p.day).sort().at(-1)} : null;
  // With the bulk archive down, the weekly release still gives storage.
  const blocks = figures(us.status==='fulfilled' ? us.value : {series:new Map(),points:[],exports:[]}, at, weekly.value);
  const mex = mx.value ?? null;
  return {t:at,source:'US Energy Information Administration and Canada Energy Regulator'+(mex?', and CENAGAS (Mexico)':''),...blocks,canada,mexico:mex,notes};
}
