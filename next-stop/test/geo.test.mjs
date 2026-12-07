// Unit tests for the geometry and the trip builder. Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { haversine, buildRoute, locate, locateNear, segmentIndex, timeAt, pointAt, simplifyIndices, corridorPieces, M_PER_MI } from '../js/geo.js';
import { buildTrip, poiFromElement, corridorRequests, pageError, prepBundle, bundleCovers, bundleElements, routeRequests } from '../js/data.js';
import { fakeOverpass } from './fake-overpass.mjs';

const fx = JSON.parse(fs.readFileSync(new URL('./fixtures/route-abq-phx-la.json', import.meta.url)));
const osrm = fx.routes[0];
const coords = osrm.geometry.coordinates;
const route = buildRoute(coords, osrm.legs[0].annotation.duration);
const total = route.s.at(-1);

test('haversine: Albuquerque to Phoenix is about 330 mi in a straight line', () => {
  const d = haversine(35.0844, -106.6504, 33.4484, -112.0740) / M_PER_MI;
  assert.ok(d > 325 && d < 335, d);
});

test('route length and time match OSRM', () => {
  assert.ok(Math.abs(total - osrm.distance) / osrm.distance < 0.005, `${total} vs ${osrm.distance}`);
  // OSRM's per-segment times add up to a few minutes less than its total.
  assert.ok(Math.abs(route.t.at(-1) - osrm.duration) / osrm.duration < 0.01);
  for (let i = 1; i < route.s.length; i++) assert.ok(route.s[i] >= route.s[i - 1]);
});

test('locate puts known places at the right mile', () => {
    // Holbrook (leaving I-40) is about 230 mi in, Payson about 325 mi.
  const hol = locate(route, 34.9022, -110.1593);
  assert.ok(hol.d < 2000 && Math.abs(hol.s / M_PER_MI - 230) < 6, `Holbrook ${hol.d} m off, mile ${hol.s / M_PER_MI}`);
  const pay = locate(route, 34.2309, -111.3251);
  assert.ok(pay.d < 300 && Math.abs(pay.s / M_PER_MI - 325) < 8, `Payson ${pay.d} m off, mile ${pay.s / M_PER_MI}`);
  const q = locate(route, 33.6700, -114.2200);
  assert.ok(q.d < 3000, `Quartzsite ${q.d} m off`);
});

test('pointAt and locate are inverse along the route', () => {
  for (const frac of [0.01, 0.2, 0.5, 0.77, 0.99]) {
    const s = total * frac;
    const p = pointAt(route, s);
    const l = locate(route, p.lat, p.lon, s);
    assert.ok(Math.abs(l.s - s) < 5, `${frac}: ${l.s} vs ${s}`);
    assert.ok(l.d < 1);
  }
});

test('side: a point right of the direction of travel reads +1', () => {
  const s = total * 0.3;
  const p = pointAt(route, s);
  const h = (p.heading + 90) * Math.PI / 180;
  const lat = p.lat + Math.cos(h) * 0.001, lon = p.lon + Math.sin(h) * 0.001 / Math.cos(p.lat * Math.PI / 180);
  assert.equal(locate(route, lat, lon, s).side, 1);
});

test('timeAt interpolates monotonically', () => {
  assert.equal(timeAt(route, 0), 0);
  assert.ok(timeAt(route, total / 2) > 0 && timeAt(route, total / 2) < route.t.at(-1));
});

test('simplify keeps the ends; pieces join up end to end', () => {
  const idx = simplifyIndices(coords, 150);
  assert.equal(idx[0], 0); assert.equal(idx.at(-1), coords.length - 1);
  const coarse = idx.map(i => coords[i]);
  const pieces = corridorPieces(coarse, 10000);
  // Pieces end once they reach 10 km, so they run 10 to 12.5 km.
  assert.ok(pieces.length >= total / 12500 && pieces.length <= total / 10000 + 1, `${pieces.length} pieces for ${total / 1000} km`);
  assert.deepEqual(pieces[0].a, coarse[0]);
  assert.deepEqual(pieces.at(-1).b, coarse.at(-1));
  for (let i = 1; i < pieces.length; i++) assert.deepEqual(pieces[i].a, pieces[i - 1].b);
});

// Boxes per kind from the queries, as [s, w, n, e].
function boxesOf(requests, kind) {
  const out = [];
  for (const r of requests) {
    for (const m of r.query.matchAll(new RegExp(`\\[${kind}\\](?:\\[brand\\])?\\(([-\\d.,]+)\\)`, 'g'))) out.push(m[1].split(',').map(Number));
  }
  return out;
}

test('corridor requests: few, small, and covering every point near the route', () => {
  const reqs = corridorRequests(coords);
  assert.ok(reqs.length >= 8 && reqs.length <= 14, `${reqs.length} requests`);
  for (const r of reqs) {
    assert.ok(r.query.length < 8000, `query of ${r.query.length} chars`);
    assert.ok(!/around/.test(r.query), 'no slow around-a-line filters');
    assert.match(r.query, /\[timeout:25\]/);
  }
  const fuel = boxesOf(reqs, 'amenity=fuel'), rest = boxesOf(reqs, 'highway=rest_area'), exits = boxesOf(reqs, 'highway=motorway_junction');
  assert.equal(fuel.length, rest.length); assert.equal(fuel.length, exits.length);
  const inAny = (boxes, lat, lon) => boxes.some(([s, w, n, e]) => lat >= s && lat <= n && lon >= w && lon <= e);
  // Every point of the precise route, and points 1600 m (gas) / 600 m (rest
  // areas) either side of it, lie in some box.
  for (let sv = 0; sv <= total; sv += 400) {
    const p = pointAt(route, sv);
    assert.ok(inAny(exits, p.lat, p.lon), `exit boxes miss mile ${(sv / M_PER_MI).toFixed(1)}`);
    for (const [boxes, m] of [[fuel, 1600], [rest, 600]]) {
      for (const side of [-90, 90]) {
        const h = (p.heading + side) * Math.PI / 180;
        const lat = p.lat + Math.cos(h) * m / 111320, lon = p.lon + Math.sin(h) * m / (111320 * Math.cos(p.lat * Math.PI / 180));
        assert.ok(inAny(boxes, lat, lon), `boxes miss a point ${m} m off at mile ${(sv / M_PER_MI).toFixed(1)}`);
      }
    }
  }
});

test('locateNear matches locate near the route and gives up far from it', () => {
  const cells = segmentIndex(route);
  for (const frac of [0.05, 0.3, 0.52, 0.8]) {
    const p = pointAt(route, total * frac);
    for (const off of [0, 0.004, 0.012]) { // up to about 1.3 km
      const a = locate(route, p.lat + off, p.lon - off), b = locateNear(route, cells, p.lat + off, p.lon - off);
      assert.ok(b && Math.abs(a.d - b.d) < 1 && Math.abs(a.s - b.s) < 1, `${frac} ${off}`);
    }
  }
  const p = pointAt(route, total * 0.3);
  assert.equal(locateNear(route, cells, p.lat + 0.3, p.lon), null);
});

test('buildTrip: exits merged, stops tied to exits, far stops dropped', () => {
  const els = new Map();
  for (const r of corridorRequests(coords)) for (const el of fakeOverpass(r.query, route).elements) els.set(el.type + el.id, el);
  const all = [...els.values()];
  const juncs = all.filter(e => e.tags.highway === 'motorway_junction').length;
  const trip = buildTrip([{ name: 'A', lat: 0, lon: 0 }, { name: 'B', lat: 0, lon: 0 }], route, all);
  assert.ok(trip.exits.length > 100 && trip.exits.length <= juncs / 2 + 5, `${trip.exits.length} exits from ${juncs} nodes`);
  // Merged exits keep the name from the twin node (bar the odd one where the
  // route doubles back through a stop and the twin lands on the other pass).
  assert.ok(trip.exits.filter(e => e.name).length / trip.exits.length > 0.99);
  assert.ok(!trip.pois.some(p => p.name === 'Too Far Gas'));
  const fuel = trip.pois.filter(p => p.cat === 'fuel');
  assert.ok(fuel.length > 100);
  const tied = fuel.filter(p => p.exit >= 0);
  const fwyFuel = fuel.filter(p => p.name !== 'Rim Country Fuel' && p.name !== 'Payson Gas');
  assert.ok(tied.length / fwyFuel.length > 0.95, `${tied.length}/${fwyFuel.length} tied to exits`);
  for (const p of tied) assert.ok(p.off < 700, `${p.name} ${p.off} m from its exit`);
  const rest = trip.pois.filter(p => p.cat === 'rest');
  assert.ok(rest.some(p => p.side === 1) && rest.some(p => p.side === -1));
  assert.ok(fuel.some(p => p.h24) && fuel.some(p => p.big));
  // Off the freeways: stations not tied to exits, rest areas not marked as freeway ones.
  const lane = fuel.filter(p => p.name === 'Rim Country Fuel' || p.name === 'Payson Gas');
  assert.ok(lane.length > 5 && lane.every(p => p.exit === -1), 'two-lane stations stand alone');
  const tonto = rest.filter(p => p.name === 'Tonto Rest Stop');
  assert.ok(tonto.length > 0 && tonto.every(p => !p.fwy && p.side === -1));
  assert.ok(rest.filter(p => p.name.startsWith('Mesa')).every(p => p.fwy));
  for (let i = 1; i < trip.pois.length; i++) assert.ok(trip.pois[i].s >= trip.pois[i - 1].s);
});

test('poiFromElement names and flags', () => {
  assert.equal(poiFromElement({ type: 'node', id: 1, lat: 1, lon: 2, tags: { amenity: 'fuel' } }).name, 'Gas station');
  const p = poiFromElement({ type: 'way', id: 2, center: { lat: 1, lon: 2 }, tags: { amenity: 'fuel', brand: "Love's", opening_hours: '24/7' } });
  assert.equal(p.name, "Love's"); assert.equal(p.big, 1); assert.equal(p.h24, 1); assert.equal(p.id, 'w2');
  assert.equal(poiFromElement({ type: 'node', id: 3, lat: 1, lon: 2, tags: { highway: 'services' } }).name, 'Travel plaza');
  assert.equal(poiFromElement({ type: 'node', id: 4, lat: 1, lon: 2, tags: { highway: 'motorway_junction' } }), null);
});

test('pageError: reads Overpass error pages and sorts down from busy', () => {
  const down = fs.readFileSync(new URL('./fixtures/osm3s-db-down.html', import.meta.url), 'utf8'); // real, from kumi.systems
  const e1 = pageError('kumi.systems', down);
  assert.match(e1.message, /^kumi\.systems is down \(its database is not running\): “runtime error: open64: 2 No such file/);
  assert.equal(e1.broken, true);
  const busy = down.replace(/runtime error:[^<]*/, 'runtime error: open64: 0 Success /osm3s_osm_base Dispatcher_Client::request_read_and_idx::timeout. The server is probably too busy to handle your request.');
  const e2 = pageError('z.overpass-api.de', busy);
  assert.match(e2.message, /is too busy/);
  assert.equal(e2.broken, false);
  const syntax = down.replace(/runtime error:[^<]*/, 'line 3: parse error: Unknown type &quot;nwx&quot;');
  assert.match(pageError('x', syntax).message, /did not accept the query: “line 3: parse error: Unknown type "nwx"”/);
  const bot = pageError('y', '<html><head><title>Making sure you&#39;re not a bot!</title></head></html>');
  assert.match(bot.message, /y sent a web page, not map data: “Making sure you're not a bot!”/);
  assert.equal(bot.broken, true);
  assert.match(pageError('y', '').message, /an empty answer/);
});

test('bundled stops: cover the default trip, give real counts, and refuse a route off their roads', () => {
  const b = prepBundle(JSON.parse(fs.readFileSync(new URL('../data/stops.json', import.meta.url))));
  const reqs = routeRequests(route, coords);
  assert.ok(reqs.every(r => bundleCovers(b, route, r.range)), 'every part of the default trip is covered');
  const els = new Map();
  for (const r of reqs) for (const el of bundleElements(b, r.boxes)) els.set(el.type + el.id, el);
  const trip = buildTrip([], route, [...els.values()]);
  const c = trip.counts;
  assert.ok(c.fuel > 150 && c.rest > 15 && trip.exits.length > 150 && c.food > 100, JSON.stringify(c) + ` ${trip.exits.length} exits`);
  const near = (lat, lon) => trip.pois.filter(p => p.cat === 'fuel' && Math.abs(p.lat - lat) < 0.05 && Math.abs(p.lon - lon) < 0.06);
  for (const [town, lat, lon] of [['Holbrook', 34.90, -110.16], ['Heber', 34.43, -110.59], ['Payson', 34.23, -111.33]])
    assert.ok(near(lat, lon).length >= 2, `gas stations in ${town}`);
  // 3 km north of every road: not covered, so it would be downloaded.
  const moved = buildRoute(coords.map(([lon, lat]) => [lon, lat + 0.03]), osrm.legs[0].annotation.duration);
  assert.ok(routeRequests(moved, moved.lat.map((lat, i) => [moved.lon[i], lat])).every(r => !bundleCovers(b, moved, r.range)));
});
