// A stand-in for the Overpass API in tests. It lays out synthetic stops along
// the whole route once (every 8 km), then answers each query with the ones
// inside its boxes, by kind, as Overpass would. The layout exercises the trip
// builder: twin exit nodes on both carriageways, stations off the exits, rest
// areas on both sides of the road, stretches without gas, a station too far
// from the route to keep, and state highways with no exits at all.

import { pointAt } from '../js/geo.js';

const BRANDS = ["Love's", 'Shell', 'Chevron', 'Maverik', 'Circle K', 'Pilot'];

function offset(lat, lon, brg, m) {
  const R = 6371008.8, d = m / R, b = brg * Math.PI / 180;
  const p1 = lat * Math.PI / 180, l1 = lon * Math.PI / 180;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [p2 * 180 / Math.PI, l2 * 180 / Math.PI];
}

function hashId(lat, lon, salt) {
  let h = 2166136261 ^ salt;
  for (const ch of `${lat.toFixed(4)},${lon.toFixed(4)}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return (h >>> 0) % 1e9;
}

// Roughly the stretch of the default route on AZ-377, AZ-260 and AZ-87.
function twoLane(lat, lon) { return lon > -111.70 && lon < -110.20 && lat > 33.62; }

const layouts = new WeakMap();

function layout(route) {
  if (layouts.has(route)) return layouts.get(route);
  const els = [];
  const end = route.s[route.s.length - 1];
  for (let s = 2000; s < end; s += 8000) {
    const { lat, lon, heading: brg } = pointAt(route, s);
    const id = hashId(lat, lon, 0);
    const node = (salt, [y, x], tags) => els.push({ type: 'node', id: hashId(lat, lon, salt), lat: y, lon: x, tags });
    const way = (salt, [y, x], tags) => els.push({ type: 'way', id: hashId(lat, lon, salt), center: { lat: y, lon: x }, tags });
    if (twoLane(lat, lon)) {
      // State highways (Holbrook - Heber - Payson - Phoenix): no exits; gas in
      // the towns, on the road or just off it; now and then a rest area on
      // the left, which you can simply turn into.
      const k2 = id % 5;
      if (k2 !== 0) node(9, offset(lat, lon, brg + 90, k2 === 1 ? 20 : 300), { amenity: 'fuel', name: k2 === 1 ? 'Rim Country Fuel' : 'Payson Gas' });
      if (k2 === 3) way(10, offset(lat, lon, brg - 90, 70), { highway: 'rest_area', name: 'Tonto Rest Stop' });
      continue;
    }
    const ref = String(id % 400);
    const k = id % 12;
    node(1, [lat, lon], { highway: 'motorway_junction', ref });
    node(2, offset(lat, lon, brg - 90, 25), { highway: 'motorway_junction', ref, name: `Fake Rd ${ref}` });
    const gasless = (Math.floor(id / 7) % 9) === 0; // a few stretches with no gas
    if (!gasless) {
      node(3, offset(lat, lon, brg + 90, 350), { amenity: 'fuel', brand: BRANDS[k % BRANDS.length], name: BRANDS[k % BRANDS.length], opening_hours: k % 2 ? '24/7' : 'Mo-Su 06:00-22:00',
        'addr:housenumber': String(100 + k), 'addr:street': `Fake Rd ${ref}`, 'addr:city': 'Faketown', 'addr:state': 'AZ' });
      if (k % 2) node(4, offset(lat, lon, brg - 90, 500), { amenity: 'fuel', name: 'Corner Fuel' });
    }
    if (k % 3 === 0) node(5, offset(lat, lon, brg + 90, 420), { amenity: 'fast_food', brand: 'Burger Place', name: 'Burger Place' });
    if (k === 4 || k === 9) {
      // A rest area each side of the road, a little past the exit.
      const q = pointAt(route, s + 3000);
      way(6, offset(q.lat, q.lon, q.heading + 90, 90), { highway: 'rest_area', name: `Mesa Rest Area ${ref}`, toilets: 'yes' });
      way(7, offset(q.lat, q.lon, q.heading - 90, 90), { highway: 'rest_area', name: `Mesa Rest Area ${ref}` });
    }
    if (k === 7) node(8, offset(lat, lon, brg + 90, 5000), { amenity: 'fuel', name: 'Too Far Gas' });
  }
  layouts.set(route, els);
  return els;
}

// Which statement kind an element answers to.
function kindOf(tags) {
  if (tags.amenity === 'fuel') return 'amenity=fuel';
  if (tags.amenity === 'fast_food' && tags.brand) return 'amenity=fast_food';
  if (tags.highway === 'rest_area') return 'highway=rest_area';
  if (tags.highway === 'services') return 'highway=services';
  if (tags.highway === 'motorway_junction') return 'highway=motorway_junction';
  return null;
}

// Parse statements like nwr[amenity=fuel](s,w,n,e); into { kind: [boxes] }.
function parseBoxes(query) {
  const boxes = {};
  for (const m of query.matchAll(/^\s*(?:nwr|node)\[([a-z_]+=[a-z_]+)\](?:\[[a-z]+\])?\(([-\d.,]+)\);/gm)) {
    (boxes[m[1]] ||= []).push(m[2].split(',').map(Number));
  }
  return boxes;
}

const inBox = (lat, lon, [s, w, n, e]) => lat >= s && lat <= n && lon >= w && lon <= e;

export function fakeOverpass(query, route) {
  const boxes = parseBoxes(query);
  if (query.includes('stops near a point')) {
    // A ring of stops round the centre of the box.
    const [s, w, n, e] = boxes['amenity=fuel'][0];
    const lat = (s + n) / 2, lon = (w + e) / 2;
    const kinds = [{ amenity: 'fuel', brand: 'Shell', name: 'Shell' }, { highway: 'rest_area', name: 'Nearby Rest Area' },
      { amenity: 'fuel', name: 'Town Gas', opening_hours: '24/7' }, { amenity: 'fast_food', brand: 'Burger Place', name: 'Burger Place' },
      { amenity: 'fuel', name: 'Corner of the Box Gas' }];
    // The last one is inside the box but beyond the radius, so the app must drop it.
    const where = [[0, 1500], [95, 4000], [190, 6500], [285, 9000], [45, 21000]];
    const els = kinds.map((tags, i) => {
      const [y, x] = offset(lat, lon, where[i][0], where[i][1]);
      return { type: 'node', id: 900 + i, lat: y, lon: x, tags };
    });
    return { elements: els };
  }
  const elements = layout(route).filter(el => {
    const c = el.center || el;
    return (boxes[kindOf(el.tags)] || []).some(b => inBox(c.lat, c.lon, b));
  });
  return { elements };
}
