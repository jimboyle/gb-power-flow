// Provincial reports. Only reporting provinces contribute to the displayed subtotal.
import fs from 'node:fs';
import { bad, fetchRetry, memo, replier, sum } from '../util.mjs';
const geo = JSON.parse(fs.readFileSync(new URL('../../data/na/geo-ca.json',import.meta.url)));
const cap = new Map(geo.units.map(u=>[u[0],u[6]]));
const H = 3600000, step = H/12;
const get = (url, as='text', ttl=4*60000) => memo('ca:'+url,ttl,()=>fetchRetry(url,{as,timeout:8500,tries:1}));
const mean = a => a.length ? sum(a)/a.length : null;
const add = (o,k,v) => { if (k && Number.isFinite(v)) o[k]=(o[k]||0)+v; };
function local(s, zone) {
  const d = Date.parse(s+' UTC');
  const fmt = new Intl.DateTimeFormat('en',{timeZone:zone,timeZoneName:'shortOffset'});
  const offset = fmt.formatToParts(d).find(x=>x.type==='timeZoneName').value.slice(3);
  return Math.floor((d-Number(offset)*H)/step)*step;
}

async function alberta() {
  const csv = await get('http://ets.aeso.ca/ets_web/ip/Market/Reports/CSDReportServlet?contentType=csv');
  // AESO's unzoned clock can show UTC-6 in winter. Resolve against the poll time.
  const stamp = csv.match(/Last Update\s*:\s*([^"]+)/)[1];
  const clock = local(stamp,'America/Edmonton');
  const t = clock>Date.now()+H/2 ? clock-H : clock;
  const rows = csv.split(/\r?\n/).map(s=>[...s.matchAll(/"([^"]*)"/g)].map(m=>m[1]));
  const val = k => +rows.find(a=>a[0]===k)?.[1];
  const gen={}, units={}, types={'COGENERATION':'Gas','COMBINED CYCLE':'Gas','GAS FIRED STEAM':'Gas','SIMPLE CYCLE':'Gas',
    WIND:'Wind',SOLAR:'Solar',HYDRO:'Hydro','ENERGY STORAGE':'Storage',OTHER:'Other'};
  let charge=0;
  for (const [name,,mw] of rows) {
    if (!name || !mw) continue;
    if (types[name]) { if (+mw<0) charge-=+mw; else add(gen,types[name],+mw); }
    const asset = name.match(/\((\w+)\)\*?$/)?.[1];
    if (asset && +mw>=0) add(units,geo.aeso[asset],+mw);
  }
  return {z:'_AB',t,demand:val('Alberta Internal Load (AIL)'),gen,units,charge,est:true,
    internal:[['_AB','_BC',val('British Columbia')],['_AB','_SK',val('Saskatchewan')]],
    borders:[{zone:'_AB',to:'_NWMT',mw:-val('Montana'),kind:'metered'}]};
}

async function novaScotia() {
  const html = await get('https://resourcesprd-nspower.aws.silvertech.net/oasis/current_report.shtml');
  const t = local(html.match(/Last Updated: <i>([^<]+)/)[1],'America/Halifax');
  const values = Object.fromEntries([...html.matchAll(/<td>([^<]+)<\/td><td class="num">(-?[\d.]+)</g)].map(m=>[m[1],+m[2]]));
  const demand=values['Net Load'], wind=values['Wind Generation'], out=values['NS Export'], link=values['Maritime Link Import'];
  return {z:'_NS',t,demand,gen:{Wind:wind,Other:Math.max(0,demand+out-link-wind)},est:true,
    internal:[['_NS','_NB',out],['_NL','_NS',link]]};
}

async function quebec(at) {
  const query = name => get('https://donnees.hydroquebec.com/api/explore/v2.1/catalog/datasets/'+name+
    '/records?limit=100&order_by=date%20desc&where='+encodeURIComponent("date<=date'"+new Date(Math.floor(at/step)*step).toISOString()+"'"),'json').then(j=>j.results);
  const [prod,load,trade] = await Promise.all(['production-electricite-quebec','demande-electricite-quebec','importations-exportations-avec-transits'].map(query));
  const p = prod.find(p=>p.valeurs_total>0 && load.some(d=>d.date===p.date && d.valeurs_demandetotal>0));
  const t=Date.parse(p.date), demand=load.find(d=>d.date===p.date).valeurs_demandetotal;
  const gen = {Hydro:p.valeurs_hydraulique||0,Wind:p.valeurs_eolien||0,Solar:p.valeurs_solaire||0,Other:(p.valeurs_autres||0)+(p.valeurs_thermique||0)};
  const x = trade.find(r=>Date.parse(r.date)===t-H/2);
  const net = key => (x?.['exportations_'+key]||0)-(x?.['importations_sources_'+key+'_total']||0);
  const borders=[], internal=[];
  if (x?.exportations_total!=null) {
    for (const [key,to] of [['newyork','_NYIS'],['newengland','_ISNE']]) borders.push({zone:'_QC',to,mw:-net(key),kind:'metered'});
    internal.push(['_QC','_NB',net('newbrunswick')]);
  }
  return {z:'_QC',t,demand,gen,borders,internal};
}

// IESO uses hour ending in fixed Eastern Standard Time year round.
const tag = (s,key) => s.match(new RegExp('<'+key+'>([^<]+)</'))?.[1];
const blocks = (s,key) => [...s.matchAll(new RegExp('<'+key+'>([\\s\\S]*?)</'+key+'>','g'))].map(m=>m[1]);
const report = (name,d) => get('https://reports-public.ieso.ca/public/'+name+'/PUB_'+name+'_'+d+'.xml');
async function ontario(at) {
  const hour = Math.floor(Math.min(at,Date.now()-H)/H)*H;
  const localHour = new Date(hour-5*H), day=localHour.toISOString().slice(0,10).replaceAll('-',''), he=localHour.getUTCHours()+1;
  const [g,f,prices] = await Promise.all([report('GenOutputCapability',day),report('IntertieScheduleFlow',day).catch(()=>''),report('DAHourlyOntarioZonalPrice',day).catch(()=>'')]);
  const generators = blocks(g,'Generator');
  const last = Math.max(...blocks(g,'Output').map(o=>+tag(o,'Hour')).filter(h=>h<=he));
  if (!Number.isFinite(last)) throw bad('IESO has no completed hour');
  const t = hour-(he-last)*H;
  const totals = await report('RealtimeTotals',day+String(last).padStart(2,'0'));
  const demand = mean(blocks(totals,'MQ').filter(q=>tag(q,'MarketQuantity')==='ONTARIO DEMAND').map(q=>+tag(q,'EnergyMW')));
  const gen={}, units={}, ties={};
  let charge=0;
  for (const s of generators) {
    const name=tag(s,'GeneratorName'), fuel=tag(s,'FuelType');
    const output=blocks(s,'Output').find(o=>+tag(o,'Hour')===last);
    if (!output) continue;
    const mw=+tag(output,'EnergyMW');
    if (mw<0) {charge-=mw;continue;}
    const type=/BESS|STORAGE/.test(name)?'Storage':fuel==='BIOFUEL'?'Biomass':fuel[0]+fuel.slice(1).toLowerCase();
    add(gen,type,mw); add(units,geo.ieso[name],mw);
  }
  for (const zone of blocks(f,'IntertieZone')) {
    const area=tag(zone,'IntertieZoneName');
    const to = area.startsWith('PQ.')?'_QC':area.startsWith('MANITOBA')?'_MB':area==='NEW-YORK'?'_NYIS':'_MISO';
    add(ties,to,mean(blocks(zone,'Actual').filter(a=>+tag(a,'Hour')===last).map(a=>+tag(a,'Flow'))));
  }
  const internal=[], borders=[];
  for(const [to,mw] of Object.entries(ties)) {
    if (geo.zones[to]) internal.push(['_ON',to,mw]);
    else borders.push({zone:'_ON',to,mw:-mw,kind:'metered'});
  }
  const rows=blocks(prices,'HourlyPriceComponents').map(p=>[hour+(+tag(p,'PricingHour')-he)*H,+tag(p,'ZonalPrice')]).filter(a=>a.every(Number.isFinite));
  return {z:'_ON',t,demand,gen,charge,units,internal,borders,rows};
}

async function build(at,{live}) {
  const sources = {IESO:()=>ontario(at),'Hydro-Québec':()=>quebec(at)};
  if (live) Object.assign(sources,{AESO:alberta,'Nova Scotia Power':novaScotia});
  const all = await Promise.allSettled(Object.values(sources).map(fn=>fn()));
  const good = all.map(r=>r.value).filter(r=>r && r.t<=at && at-r.t<=6*H && r.demand>0 && Object.values(r.gen).every(Number.isFinite));
  if (!good.length) throw bad('No provincial readings for this time');
  const t = Math.max(...good.map(r=>r.t)), zones={}, units={}, borders=[], internal=[], prices={},currency={},priceKind={};
  const notes=['Only reporting provinces count toward demand and generation. Missing provinces are grey.'];
  for (const r of good) {
    zones[r.z]={demand:r.demand,gen:r.gen,charge:r.charge||0,...(r.est?{est:true}:{}),...(r.t<t?{t:r.t}:{})};
    for (const [id,mw] of Object.entries(r.units||{})) if (mw<=cap.get(id)*1.15) units[id]=mw;
    borders.push(...(r.borders||[]).filter(b=>Number.isFinite(b.mw)));
    internal.push(...(r.internal||[]).filter(a=>Number.isFinite(a[2])));
    if (r.rows?.length) {prices[r.z]=r.rows;currency[r.z]='CAD';priceKind[r.z]='Ontario day-ahead zonal price';}
  }
  if (zones._AB) notes.push('Alberta cogeneration is grouped with gas.');
  if (zones._NS) notes.push('Nova Scotia reports wind. Other generation is estimated from load and the two interties.');
  return {reply:{t,source:Object.keys(sources).filter((_,i)=>good.includes(all[i].value)).join(', '),zones,national:null,borders,internal,
    prices,currency,priceKind,units,unitsAt:zones._ON?.t??t,notes},partial:[]};
}
export const respond = replier('na/ca',build,{step});
