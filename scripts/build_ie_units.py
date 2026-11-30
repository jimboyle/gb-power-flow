# -*- coding: utf-8 -*-
"""Build data/ie_units.json: every registered SEM generating unit -> [name, fuel, lat, lon].

Inputs, in the folder given as the first argument:
    units.json  [{id, f (BM-091 fuel type), n (BM-001 unit name)}]
    met.json    {id: {max, night}} from BM-086 daily meter data (tells solar from wind: SEMO files both as WIND)
    osm.json    Overpass: nwr["power"="plant"](51.3,-10.8,55.5,-5.3);out center tags;
Unit -> site matches are by hand (current SEMO names, plus SEMO's 2018 List of Registered Units for the blank ones).
Units that could not be matched keep lat/lon null: they are counted in their jurisdiction but not drawn.
"""
import json, sys, re
from collections import Counter
from pathlib import Path

S = Path(sys.argv[1])
OUT = Path(__file__).resolve().parent.parent / 'data' / 'ie_units.json'
units = {u['id']: u for u in json.load(open(S / 'units.json', encoding='utf-8'))}
met = json.load(open(S / 'met.json', encoding='utf-8'))
osm = {}
for e in json.load(open(S / 'osm.json', encoding='utf-8'))['elements']:
    n = e['tags'].get('name')
    c = e.get('center', e)
    if n and n.lower() not in osm:
        osm[n.lower()] = (round(c['lat'], 4), round(c['lon'], 4))

# OSM plant name: unit numbers
OSM = {
 'Kingsmountain Wind Farm': [400020], 'Dunneill Wind Farm': [400021], 'Culliagh Wind Farm': [400030], 'Gartnaneane Wind Farm': [400041],
 'Bindoo Wind Farm': [400050], 'Midas Wind Farm': [400060], 'Meentycat Wind Farm': [400070], 'Richfield Wind Farm': [400080],
 'Sealrock Power Plant': [400120, 400121], 'Aghada Power Station': [400181, 400182, 400183, 400850],
 'Ardnacrusha Hydroelectric Power Station': [400200, 400201, 400202, 400203], 'Cliff Hydroelectric Power Station': [400210, 400211],
 "Cathleen's Fall Hydroelectric Power Station": [400220, 400221], 'Poulaphouca Power Station': [400250, 400251, 401220],
 'Golden Falls Power Station': [400252], 'Leixlip Dam': [400260], 'Moneypoint Power Station': [400270, 400271, 400272, 405170],
 'Inniscarra Power Station': [400280, 400281], 'Carrigadrohid Power Station': [400290], 'Poolbeg Power Station': [400324, 400325],
 'Turlough Hill Power Station': [400360, 400361, 400362, 400363], 'Carnsore Wind Farm': [400470],
 'Huntstown Power Station': [400480, 400540, 405860], 'Dublin Bay Power': [400500], 'Tynagh Energy Power Station': [400530],
 'Sorne Hill Wind Farm': [400550], 'Coomacheo Wind Farm': [400591], 'Tournafulla Wind Farm': [400600], 'Mountain Lodge Wind Farm': [400620],
 'Pallas Wind Farm': [400660], 'Coomagearlahy II Wind Farm': [400730], 'Coomagearlaghy III Wind Farm': [400731],
 'Great Island Power Station': [400762], 'Rhode Power Station': [400770, 400771], 'Tawnaghmore Power Station': [400780, 400781],
 'Lisheen Mines Wind Farm': [400840, 401750, 404420], 'Boggeragh Wind Farm': [400910, 401840], 'Dromada Wind Farm': [400920],
 'Whitegate Power Station': [400930], 'Tullynahaw Wind Farm': [400940], 'Garvagh Glebe Wind Farm': [400950],
 'Muingnaminnane Wind Farm': [400960], 'Moanmore Wind Farm': [400970], 'Cushaling Power Plant': [401010, 401011],
 'Arklow Bank Wind Park': [401020], 'Gortahile Wind Farm': [401060], 'Carrigcannon Wind Farm': [401070], 'Rathcahill Wind Farm': [401080],
 'Grouselodge Wind Farm': [401090], 'Indreabhán Wind Farm': [401140], 'Burren Wind Farm (Bawnmore 1)': [401150],
 'Clady Hydroelectric Station': [401190], 'Meath Waste-to-Energy': [401230], 'Dromdeeveen Windfarm': [401240],
 'Carrowleagh Wind Farm': [401280], 'Ballycadden Wind Farm': [401290, 401360], 'Gibbet Hill Wind Farm': [401340],
 'Knocknagoum Windfarm': [401350], 'Athea Wind Farm': [401380], 'Leitir Guingaid Leitir Peic Wind Farm': [401500],
 'Monaincha Wind Farm': [401540], 'An Cnoc Wind Farm': [401670], 'Woodhouse Wind Farm': [401680], 'Mountlucas Wind Farm': [401690],
 'Bruckana Wind Farm': [401700], 'Ballymartin Wind Farm': [401710, 401760], 'Booltiagh Wind Farm': [401720, 401730],
 'Garracummer Wind Farm': [401740], 'Knockacummer Wind Farm': [401770], 'Killhills Wind Farm': [401780],
 'Ballybane Wind Farm': [401790, 402010], 'Barranafaddock Wind Farm': [401810], 'Acres Wind Farm': [401820],
 'Edenderry Power Plant': [401860], 'Sliabh Bawn Wind Farm': [401900], 'Meenadreen Wind Farm': [401920, 401930],
 'Raheenleagh Wind Farm': [401940], 'Killaveenoge Wind Farm': [401950], 'Galway Wind Park': [401960, 401990],
 'Dublin Waste to Energy Plant': [402030], 'Tullabrack Wind Farm': [402050], 'Moneypoint Wind Farm': [402080],
 'Cordal Wind Farm': [402110, 402130], 'Cappawhite Wind Farm': [402150], 'Cappawhite B wind farm': [402340],
 'Tullynamoyle Wind Farm': [402160, 402200], 'Castlepook Wind Farm': [402190], 'Leanamore Wind Farm': [402210],
 'Carrickallen Wind Farm': [402220], 'Scartaglen Wind Farm': [402250, 402260], 'Boolynagleragh Wind Farm': [402270],
 'Cloghaneleskirt Wind Farm': [402280], 'Tullahennel Wind Farm (South)': [402300], 'Castledockrell Wind Farm': [403390],
 'Magheramore Wind Farm': [403400], 'Profile Park Power Station': [403460, 405680, 405690, 405700, 405710],
 'Aghada Battery Plant': [403560], 'Aghada BESS 2': [403570, 404920], 'Southwall BESS': [403600], 'Ringsend Flexgen': [403610],
 'Poolbeg Flexgen': [403620], 'Kylemore Way BESS': [403630], 'Poolbeg BESS': [403660], 'Corduff Flexgen': [403680],
 'Killala Wind Farm': [403750], 'Oweninny Wind Farm': [403760, 405130], 'Grousemount Wind Farm': [403790], 'Cleanrath Wind Farm': [403810],
 'Gweedore Wind Farm': [403840], 'Bunnyconnellan Wind Farm': [403880], 'Black Lough Wind Farm': [403990], 'Kilathmoy Wind Farm': [404000],
 'Kilathmoy BESS': [404010], 'Stephenstown BESS': [404510], 'Kelwin-2 BESS': [404520], 'Knockawarriga Wind Farm': [404200],
 'Coomagearlaghy I Wind Farm': [404210], 'Knockastanna Wind Farm': [404290], 'Gorman BESS': [404260], 'Barnesmore Wind Farm': [404270, 405880],
 'Carrigdangan Wind Farm': [404330], 'Esk Wind Farm': [404340], 'Shannonbridge 100 MW BESS': [404380, 404390],
 'Shannonbridge B BESS': [404650, 407780], 'Glencarbry Wind Farm': [404470], 'Glanaruddery Wind Farm': [404490, 404500],
 'Avonbeg Battery Storage': [404530], 'Gorey BESS': [404540], 'Killala BESS': [404550], 'Cloghboola Wind Farm': [404570],
 'Ballybay Wind Farm': [404580], 'Clogheravaddy Wind Farm': [404630], 'Castlelost FlexGen': [404670, 404680, 404690, 404700, 404710],
 'Lisdrumdoagh Energy Storage Facility': [404900], 'Porterstown BESS': [405070], 'Carriganima Wind Farm (Bawnmore 2)': [405080],
 'Hortland Solar Farm': [405100], 'Taghart Wind Farm': [405110], 'Cloncreen Wind Farm': [405140, 407320], 'Rosspile Solar Farm': [405150],
 'Cloghan Wind Farm': [405160], 'Garballagh Lower Solar Farm': [405190], 'North Wall Power Station': [405850], 'Airoshin Wind Farm': [405870],
 'Ballywater Wind Farm': [405890], 'Lenalea Wind Farm': [405930], 'Tullabeg Solar Farm': [406470], 'Lysaghtstown Solar Farm': [406580],
 'Timahoe North Solar Farm': [406590], 'Drumlins Park Wind Farm': [406610], 'Derrinlough Wind Farm': [406620],
 'Gaskinstown Solar Farm': [407030], 'Rathnaskilloge Solar Farm': [407040], 'Yellow River Wind Farm': [407510],
 'Lumcloon 100MW BESS': [407520, 407530], 'Cushaling Wind Farm BESS': [407550], 'Dunmurry Springs PV': [407690],
 'Ballincollig Hill Wind Farm': [407710], 'Clonfad Solar Farm': [408120], 'Glenough Wind Farm': [408140], 'Gusta Gaoithe Wind Farm': [408230],
 # Northern Ireland
 'Tappaghan Mountain wind farm': [500010], 'Callagheen Windfarm': [500020],
 'Ballylumford Power Station': [500283, 500284, 503720, 503730, 503740], 'Garves Wind Farm': [500720], 'Slieve Divena Wind Farm': [500740],
 'Kilroot Power Station': [500820, 500821, 500824, 500825, 504110, 504120], "Hunter's Hill/Lendrum's Bridge Wind Farm": [501040, 504050, 504070],
 'Crockagarran Wind Farm': [501050], 'Curryfree': [501150], 'Slieve Kirk Wind Farm': [501160], 'Carrickatane Wind Farm': [501190],
 'Carn Hill Wind Farm': [501210], 'Dunmore Wind Farm': [501250], 'Lisahally Power Station': [501350], 'Corby Knowe Wind Farm': [501410],
 'Eglish Mountain Wind Farm': [501440], 'Tievenamenta Wind Farm': [501500], 'Ora More Wind Farm': [501520], 'Slieve Divena II': [501550],
 'Altaveedan Wind Farm': [501620], 'Brockaghboy Wind Farm': [501670], 'Rathsherry Wind Farm': [501680], 'Shantavny Scotch': [501700],
 'Crockandun Windfarm': [501710], 'Elginny / Broughshane Wind Farm': [501720], 'Castlecraig Wind Farm': [501730], 'Teiges Wind Farm': [501740],
 'Cornavarrow Wind Farm': [501750], 'Castlereagh Battery Storage': [503350], 'Altamuskin Wind Farm': [503790], 'Gortfinbar Wind Farm': [503800],
 'Long Mountain Wind Farm': [503810], 'Crighshane Wind Farm': [503830], 'Church Hill Windfarm': [503840], 'Screggagh Wind Farm': [503850],
 'Molly Mountain': [503860], 'Slieve Rushen Wind Farm': [503900], 'Drumkee Battery Storage': [503950], 'Mullavilly Battery Storage': [503960],
 'Kells BESS': [503980], 'Altahullion Wind Farm': [504060], 'Altahullion Phase II': [504160], 'Lough Road Solar Farm': [504090],
 'Ballykeel Wind Farm': [504200], 'Snugborough Wind Farm': [504230], 'Gruig Wind Farm': [504240],
}
# not in OSM: name, lat, lon (approximate), unit numbers
HAND = [
 ('Derrybrien Wind Farm', 53.10, -8.60, [401440]), ('Kelwin Power Plant', 52.58, -9.39, [401980]),
 ('Ballymakaily OCGT', 53.325, -6.455, [403450, 407560, 407570, 407580, 407590, 407600]),
 ('Cuilleen Power Plant', 53.43, -8.01, [404250, 405720, 405730, 405740, 405750]), ('Shannonbridge temporary generation', 53.27, -8.04, [406510]),
 ('Gallanstown Solar Farm', 53.55, -6.80, [405840, 407340]), ('Tarbert temporary generation', 52.59, -9.36, [406490]),
 ('Blundelstown Solar Farm', 53.59, -6.63, [406520]), ('Sheskin Wind Farm', 54.20, -9.57, [406560]), ('Garreenleen Solar Farm', 52.77, -6.82, [407630]),
 ('Drombeg Solar Park', 52.50, -9.47, [407650]), ('Clonin North Solar Farm', 53.37, -7.17, [407670]), ('Erkina Solar Farm', 52.86, -7.50, [408070, 408080]),
 ('Butlerstown Solar Farm', 52.22, -7.17, [408100]), ('Clashwilliam Solar Farm', 52.63, -7.07, [408110]), ('Stacks Mountain Wind Farm', 52.34, -9.55, [408190]),
 ('Tralee 110 kV wind', 52.28, -9.66, [403830]), ('Coolkeeragh Power Station', 55.05, -7.25, [500040, 500041]), ('Monnaboy Wind Farm', 54.94, -7.20, [501360]),
 ('Rasharkin Solar Farm', 54.96, -6.50, [501630]), ('Banbridge storage', 54.35, -6.27, [504250]), ('Murley Wind Farm', 54.47, -7.20, [504260]),
 ('Ballymena (Caherty)', 54.86, -6.20, [504320]),
]
RENAME = {
 400480: 'Huntstown 1', 400540: 'Huntstown 2', 405860: 'Huntstown TEG', 400324: 'Shellybanks (Poolbeg) A', 400325: 'Shellybanks (Poolbeg) B',
 401890: 'Grove Hill Wind Farm', 401930: 'Mulreavy Wind Farm', 401960: 'Uggool (Galway Wind Park)', 401990: 'Seecon (Galway Wind Park)', 403760: 'Oweninny Wind Farm (phase 1)',
 405130: 'Oweninny Wind Farm (phase 2)', 403880: 'Glenree wind', 403990: 'Glenree wind', 404210: 'Kilgarvan Wind Farm', 404270: 'Golagh Battery',
 405170: 'Moneypoint synchronous compensator', 405190: 'Gillinstown Solar Farm', 407320: 'Cloncreen BESS', 407550: 'Ballykilleen BESS',
 407780: 'Shannonbridge synchronous compensator', 408230: 'Ardderroo Wind Farm', 500010: 'Tappaghan Wind Farm',
}
BIO = {402030, 401230, 401860, 501350}      # waste-to-energy and biomass filed as multi-fuel
FU = {'WIND': 'Wind', 'MULTI_FUEL': 'Gas', 'GAS': 'Gas', 'HYDRO': 'Hydro', 'PUMP_STORAGE': 'Storage', 'BATTERY_STORAGE': 'Storage',
      'DISTILLATE': 'Oil', 'OIL': 'Oil', 'BIOMASS': 'Biomass', 'SYNC_CON': 'Other'}

where, missing = {}, []
for name, ids in OSM.items():
    if name.lower() not in osm:
        missing.append(name)
        continue
    for i in ids:
        where[i] = (name, *osm[name.lower()])
for name, lat, lon, ids in HAND:
    for i in ids:
        where[i] = (name, lat, lon)
out = {}
for uid, u in sorted(units.items()):
    i = int(uid[3:])
    f, s = FU.get(u['f'], 'Other'), met.get(uid)
    if i in BIO: f = 'Biomass'
    if i == 404270: f = 'Storage'
    solar_name = re.search(r'solar|\bPV\b|\bSF\b', u['n'] + ' ' + (where.get(i) or ('',))[0], re.I)
    if f == 'Wind' and (solar_name or (s and s['max'] > 0.5 and s['night'] < s['max'] * 0.02)): f = 'Solar'
    name, lat, lon = where.get(i, (None, None, None))
    name = RENAME.get(i) or name or (u['n'] if re.search(r'[A-Za-z]{4}', u['n']) else f'Unit {i}')
    out[uid] = [name, f, lat, lon]
print('not found in OSM:', missing)
print('unlocated', sum(v[2] is None for v in out.values()), 'of', len(out), dict(Counter(v[1] for v in out.values())))
OUT.write_text('{\n' + ',\n'.join(f' {json.dumps(k)}:{json.dumps(v, ensure_ascii=False)}' for k, v in out.items()) + '\n}\n', encoding='utf-8', newline='\n')
