#!/usr/bin/env python3
"""Build data/stops.json: the stops along the planned trip's roads, from an
OpenStreetMap extract, so planning works when the public Overpass servers
are down. The app uses it for the parts of a route it covers (see
`bundledFor` in js/data.js) and downloads only the rest.

Needs osmium-tool (apt-get install osmium-tool) and an extract covering
New Mexico, Arizona and Southern California, e.g. us-west from
https://download.openstreetmap.fr/extracts/north-america/ (Geofabrik's state
files work too). From the next-stop folder:

    python3 tools/build-stops.py /path/to/us-west.osm.pbf

The routes covered are test/fixtures/route-abq-phx-la.json (the default
trip) and tools/routes/*.json (OSRM answers for the other quick
destinations and the Flagstaff alternative). To cover another road, save its
OSRM route there:
    curl -o tools/routes/NAME.json 'https://router.project-osrm.org/route/v1/driving/LON,LAT;LON,LAT?overview=full&geometries=geojson'
"""
import glob, json, math, os, subprocess, sys, tempfile
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
OUT = os.path.join(ROOT, 'data', 'stops.json')

# The app keeps gas and food within 1600 m of the route, rest areas within
# 600 m and exits within 60 m. A route that strays up to MAX_OFF from a
# covered road still gets everything it would keep, so each kind is taken
# out to its keep distance plus MAX_OFF.
MAX_OFF = 1000
RADIUS = {'fuel': 1600 + MAX_OFF, 'food': 1600 + MAX_OFF, 'rest': 600 + MAX_OFF + 100, 'exit': 60 + MAX_OFF + 40}
# The same tags as the app's Overpass query (corridorRequests) and slim().
KEEP_TAGS = ['amenity', 'highway', 'name', 'brand', 'ref', 'exit_to', 'toilets', 'changing_table',
             'toilets:changing_table', 'changing_table:location',
             'addr:housenumber', 'addr:street', 'addr:city', 'addr:state']
# For stops with no city in their address, the nearest town (for the Google
# Maps link: "Chevron, Holbrook, AZ" opens the place; a name alone gives a list).
TOWN_KM = {'city': 12, 'town': 12, 'village': 8, 'hamlet': 4}
STATES = {'arizona': 'AZ', 'new mexico': 'NM', 'california': 'CA', 'nevada': 'NV', 'utah': 'UT', 'colorado': 'CO', 'texas': 'TX'}
LINE_TOL_M = 50      # corridor lines are stored simplified to this
STEP_M = 200         # corridor densified to a point every STEP_M for the distance test
CELL = 0.05          # degrees, grid for the distance test

R_EARTH = 6371008.8
def dist(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    return 2 * R_EARTH * math.asin(math.sqrt(a))

def simplify(pts, tol):
    """Douglas-Peucker on [lon, lat] with a local flat projection."""
    if len(pts) < 3:
        return pts
    lat0 = math.radians(sum(p[1] for p in pts) / len(pts))
    xy = [(p[0] * 111320 * math.cos(lat0), p[1] * 110540) for p in pts]
    keep = [False] * len(pts); keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        (ax, ay), (bx, by) = xy[a], xy[b]
        dx, dy = bx - ax, by - ay
        L2 = dx * dx + dy * dy or 1e-9
        best, bi = 0, -1
        for i in range(a + 1, b):
            px, py = xy[i]
            t = max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / L2))
            d = math.hypot(px - ax - t * dx, py - ay - t * dy)
            if d > best:
                best, bi = d, i
        if best > tol:
            keep[bi] = True
            stack += [(a, bi), (bi, b)]
    return [p for p, k in zip(pts, keep) if k]

def load_lines():
    files = [os.path.join(ROOT, 'test', 'fixtures', 'route-abq-phx-la.json')] + sorted(glob.glob(os.path.join(HERE, 'routes', '*.json')))
    lines = []
    for f in files:
        coords = json.load(open(f))['routes'][0]['geometry']['coordinates']
        lines.append((os.path.basename(f), simplify(coords, LINE_TOL_M)))
    return lines

def densify(line):
    out = []
    for (lon1, lat1), (lon2, lat2) in zip(line, line[1:]):
        n = max(1, math.ceil(dist(lat1, lon1, lat2, lon2) / STEP_M))
        out += [(lat1 + (lat2 - lat1) * k / n, lon1 + (lon2 - lon1) * k / n) for k in range(n)]
    out.append((line[-1][1], line[-1][0]))
    return out

def classify(tags):
    if tags.get('amenity') == 'fuel': return 'fuel'
    if tags.get('highway') in ('rest_area', 'services'): return 'rest'
    if tags.get('amenity') == 'fast_food' and tags.get('brand'): return 'food'
    if tags.get('highway') == 'motorway_junction': return 'exit'
    return None

def center(geom):
    """Overpass's `out center`: the middle of the bounding box."""
    xs, ys = [], []
    def walk(c):
        if isinstance(c[0], (int, float)):
            xs.append(c[0]); ys.append(c[1])
        else:
            for d in c: walk(d)
    walk(geom['coordinates'])
    return (min(ys) + max(ys)) / 2, (min(xs) + max(xs)) / 2

def state_code(v):
    v = (v or '').strip()
    return v.upper() if len(v) == 2 else STATES.get(v.lower(), '')

def add_towns(elements, towns):
    """Give each stop with no addr:city the nearest town as `town`, and each
    with no addr:state the state of the nearest stop that has one (towns
    carry no state in OSM here)."""
    def cells(items, size):
        g = {}
        for it in items:
            g.setdefault((math.floor(it[0] / size), math.floor(it[1] / size)), []).append(it)
        return g
    def nearest(g, size, lat, lon, ok):
        y, x = math.floor(lat / size), math.floor(lon / size)
        best = (1e18, None)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for it in g.get((y + dy, x + dx), ()):
                    d = dist(lat, lon, it[0], it[1])
                    if d < best[0] and ok(it, d):
                        best = (d, it)
        return best[1]
    tg = cells(towns, 0.15)
    stated = [(e['lat'], e['lon'], state_code(e['tags'].get('addr:state'))) for e in elements]
    sg = cells([s for s in stated if s[2]], 0.25)
    for e in elements:
        if classify(e['tags']) == 'exit':
            continue
        t = e['tags']
        if not t.get('addr:city'):
            # A city or town Google will know before a nearer hamlet or subdivision.
            for kinds in (('city', 'town'), ('village',), ('hamlet',)):
                town = nearest(tg, 0.15, e['lat'], e['lon'], lambda it, d: it[4] in kinds and d <= it[3])
                if town:
                    e['town'] = town[2]
                    break
        if not state_code(t.get('addr:state')):
            s = nearest(sg, 0.25, e['lat'], e['lon'], lambda it, d: d <= 25000)
            if s:
                e['state'] = s[2]
        elif len(t['addr:state']) != 2:
            t['addr:state'] = state_code(t['addr:state'])

def main(pbf):
    lines = load_lines()
    grid = {}
    for _, line in lines:
        for lat, lon in densify(line):
            grid.setdefault((math.floor(lat / CELL), math.floor(lon / CELL)), []).append((lat, lon))
    lats = [p[1] for _, l in lines for p in l]; lons = [p[0] for _, l in lines for p in l]
    pad = 0.05
    bbox = f'{min(lons) - pad},{min(lats) - pad},{max(lons) + pad},{max(lats) + pad}'

    with tempfile.TemporaryDirectory() as tmp:
        cut = os.path.join(tmp, 'cut.osm.pbf'); flt = os.path.join(tmp, 'stops.osm.pbf'); seq = os.path.join(tmp, 'stops.geojsonseq')
        subprocess.run(['osmium', 'extract', '-b', bbox, '-s', 'smart', pbf, '-o', cut, '--overwrite'], check=True)
        subprocess.run(['osmium', 'tags-filter', cut, 'nwr/amenity=fuel', 'nwr/amenity=fast_food',
                        'nwr/highway=rest_area', 'nwr/highway=services', 'n/highway=motorway_junction',
                        'n/place=city,town,village,hamlet',
                        '-o', flt, '--overwrite'], check=True)
        subprocess.run(['osmium', 'export', flt, '-f', 'geojsonseq', '-a', 'type,id', '-o', seq, '--overwrite'], check=True)
        stamp = subprocess.run(['osmium', 'fileinfo', '-g', 'header.option.osmosis_replication_timestamp', pbf],
                               capture_output=True, text=True).stdout.strip()
        elements, seen, towns = [], set(), []
        with open(seq) as fh:
            for raw in fh:
                f = json.loads(raw.lstrip('\x1e'))
                props = f['properties']
                cat = classify(props)
                if not cat:
                    if props.get('place') in TOWN_KM and props.get('name') and f['geometry']['type'] == 'Point':
                        lon, lat = f['geometry']['coordinates']
                        towns.append((lat, lon, props['name'], TOWN_KM[props['place']] * 1000, props['place']))
                    continue
                typ = {'n': 'node', 'w': 'way', 'r': 'relation'}[props['@type'][0]]
                key = typ + str(props['@id'])
                if key in seen:  # a multipolygon way can come out twice
                    continue
                lat, lon = center(f['geometry'])
                r = RADIUS[cat]
                cy, cx = math.floor(lat / CELL), math.floor(lon / CELL)
                near = min((dist(lat, lon, a, b) for dy in (-1, 0, 1) for dx in (-1, 0, 1)
                            for a, b in grid.get((cy + dy, cx + dx), ())), default=1e9)
                if near > r:
                    continue
                seen.add(key)
                tags = {k: props[k] for k in KEEP_TAGS if k in props}
                if props.get('opening_hours') == '24/7':
                    tags['opening_hours'] = '24/7'
                elements.append({'type': typ, 'id': props['@id'], 'lat': round(lat, 6), 'lon': round(lon, 6), 'tags': tags})

    add_towns(elements, towns)
    elements.sort(key=lambda e: (e['type'], e['id']))
    counts = {}
    for e in elements:
        c = classify(e['tags']); counts[c] = counts.get(c, 0) + 1
    data = {
        'about': 'Stops along the planned roads, from OpenStreetMap (© OpenStreetMap contributors, ODbL). Built by tools/build-stops.py.',
        'built': datetime.now(timezone.utc).strftime('%Y-%m-%d'),
        'osmDate': stamp.replace('\\', '') or None,
        'maxOff': MAX_OFF,
        'roads': [name.removesuffix('.json') for name, _ in lines],
        'lines': [[[round(lon, 5), round(lat, 5)] for lon, lat in line] for _, line in lines],
        'elements': elements,
    }
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'w') as fh:
        json.dump(data, fh, separators=(',', ':'), ensure_ascii=False)
    print(f'{OUT}: {len(elements)} elements {counts}, {os.path.getsize(OUT) // 1024} KB, OSM data of {data["osmDate"]}')

if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
