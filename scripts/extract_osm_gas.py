"""Pulls Europe's gas pipelines and compressor stations out of an OpenStreetMap extract, for scripts/build_osm_gas.mjs.

    python3 scripts/extract_osm_gas.py europe-latest.osm.pbf inputs/gas/osm/osm-gas-raw.json

The extract is Geofabrik's Europe file (https://download.geofabrik.de/europe-latest.osm.pbf, about 36 GB, ODbL). It needs
pyosmium (pip install osmium). Two passes, so memory stays small: the ways first (which nodes the pipelines and stations
use), then only those nodes' positions. A location index for every node in Europe needs over 110 GB; on evo-x on
2026-12-08 that pushed the kernel to kill its model server, so do not go back to with_locations() for the whole file.

Writes {date, ways: [{id, tags, coords: [[lon, lat], ...]}], stations: [{osm, tags, lon, lat}]}:
  ways      man_made=pipeline carrying gas (substance gas, natural_gas or cng, or the older type=gas)
  stations  compressor stations (pipeline=substation + substation=compression, or man_made=compressor_station), nodes
            and closed ways, placed at the mean of the way's nodes. Relations are skipped (rare for these).
Only the tags build_osm_gas.mjs reads are kept.
"""
import json
import sys

import osmium

KEEP = ('name', 'operator', 'usage', 'location', 'diameter', 'pressure', 'substance', 'type', 'lifecycle', 'disused', 'disused:man_made', 'man_made', 'pipeline', 'substation')
GAS = {'gas', 'natural_gas', 'cng'}


def tags(o):
    return {k: o.tags[k] for k in KEEP if k in o.tags}


def is_pipe(o):
    t = o.tags
    return t.get('man_made') == 'pipeline' and (t.get('substance') in GAS or t.get('type') == 'gas')


def is_station(o):
    t = o.tags
    return (t.get('pipeline') == 'substation' and t.get('substation') == 'compression') or t.get('man_made') == 'compressor_station'


def main(src, dst):
    pipes, wst, stations = [], [], []
    for o in osmium.FileProcessor(src, osmium.osm.NODE | osmium.osm.WAY).with_filter(osmium.filter.KeyFilter('man_made', 'pipeline')):
        if o.is_node():
            if is_station(o):
                stations.append({'osm': f'node/{o.id}', 'tags': tags(o), 'lon': round(o.location.lon, 6), 'lat': round(o.location.lat, 6)})
        elif is_pipe(o):
            pipes.append((o.id, tags(o), [n.ref for n in o.nodes]))
        elif is_station(o):
            wst.append((o.id, tags(o), [n.ref for n in o.nodes]))
    need = {r for _, _, refs in pipes + wst for r in refs}
    print(f'pass 1: {len(pipes)} pipelines, {len(wst)} station outlines, {len(need)} nodes to place', flush=True)
    loc = {}
    for n in osmium.FileProcessor(src, osmium.osm.NODE).with_filter(osmium.filter.IdFilter(need)):   # the filter runs in C++
        loc[n.id] = (round(n.location.lon, 6), round(n.location.lat, 6))
    ways = []
    for wid, t, refs in pipes:
        pts = [loc[r] for r in refs if r in loc]
        if len(pts) >= 2:
            ways.append({'id': wid, 'tags': t, 'coords': pts})
    for wid, t, refs in wst:
        pts = [loc[r] for r in refs if r in loc]
        if pts:
            stations.append({'osm': f'way/{wid}', 'tags': t, 'lon': round(sum(p[0] for p in pts) / len(pts), 6), 'lat': round(sum(p[1] for p in pts) / len(pts), 6)})
    date = osmium.io.Reader(src, osmium.osm.osm_entity_bits.NOTHING).header().get('osmosis_replication_timestamp', '')
    with open(dst, 'w', encoding='utf-8') as f:
        json.dump({'date': date, 'source': src.rsplit('/', 1)[-1], 'ways': ways, 'stations': stations}, f, separators=(',', ':'))
    print(f'{len(ways)} pipelines, {len(stations)} compressor stations -> {dst}')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
