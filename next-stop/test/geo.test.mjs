// Unit tests for the geometry and the trip builder. Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { haversine, buildRoute, locate, timeAt, pointAt, simplifyIndices, chunkLine, M_PER_MI } from '../js/geo.js';
import { buildTrip, poiFromElement } from '../js/data.js';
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

test('simplify and chunk keep the ends', () => {
  const idx = simplifyIndices(coords, 150);
  assert.equal(idx[0], 0); assert.equal(idx.at(-1), coords.length - 1);
  const coarse = idx.map(i => coords[i]);
  const chunks = chunkLine(coarse, 100000);
  assert.ok(chunks.length >= 12 && chunks.length <= 15, chunks.length);
  assert.deepEqual(chunks[0][0], coarse[0]);
  assert.deepEqual(chunks.at(-1).at(-1), coarse.at(-1));
});

test('buildTrip: exits merged, stops tied to exits, far stops dropped', () => {
  const coarse = simplifyIndices(coords, 150).map(i => coords[i]);
  const els = [];
  for (const ch of chunkLine(coarse, 100000)) {
    const ll = ch.map(([lon, lat]) => `${lat},${lon}`).join(',');
    els.push(...fakeOverpass(`nwr(around:1600,${ll})[amenity=fuel];`, route).elements);
  }
  const trip = buildTrip([{ name: 'A', lat: 0, lon: 0 }, { name: 'B', lat: 0, lon: 0 }], route, els);
  const juncs = els.filter(e => e.tags.highway === 'motorway_junction').length;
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
