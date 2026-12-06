// A stand-in for the Overpass API in tests: answers a corridor query with
// synthetic stops along the line it was given, laid out to exercise the trip
// builder (twin exit nodes on both carriageways, stations off the exits, rest
// areas on both sides of the road, a long stretch without gas, and a station
// too far from the route to keep).

import { haversine, bearing, locate, pointAt } from '../js/geo.js';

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

// With route (from buildRoute), points are snapped onto the precise road, as
// real exits are; the query only carries the simplified line.
// Roughly the stretch of the default route on AZ-377, AZ-260 and AZ-87.
function twoLane(lat, lon) { return lon > -111.70 && lon < -110.20 && lat > 33.62; }

export function fakeOverpass(query, route = null) {
  const m = query.match(/around:\d+,([-\d.,]+)\)/);
  if (!m) return { elements: [] };
  const nums = m[1].split(',').map(Number);
  const line = [];
  for (let i = 0; i + 1 < nums.length; i += 2) line.push([nums[i], nums[i + 1]]); // [lat, lon]
  const els = [];
  if (line.length === 1) {
    // "Stops near me": a ring of stops round the point.
    const [lat, lon] = line[0];
    const kinds = [{ amenity: 'fuel', brand: 'Shell', name: 'Shell' }, { highway: 'rest_area', name: 'Nearby Rest Area' },
      { amenity: 'fuel', name: 'Town Gas', opening_hours: '24/7' }, { amenity: 'fast_food', brand: 'Burger Place', name: 'Burger Place' }];
    kinds.forEach((tags, i) => {
      const [y, x] = offset(lat, lon, i * 95, 1500 + i * 2500);
      els.push({ type: 'node', id: 900 + i, lat: y, lon: x, tags });
    });
    return { elements: els };
  }
  const STEP = 8000;
  let acc = 0, next = 2000;
  for (let i = 1; i < line.length; i++) {
    const [la, lo] = line[i - 1], [lb, lb2] = line[i];
    const seg = haversine(la, lo, lb, lb2);
    const brg0 = bearing(la, lo, lb, lb2);
    while (next <= acc + seg) {
      const f = (next - acc) / seg;
      let lat = la + f * (lb - la), lon = lo + f * (lb2 - lo);
      let brg = brg0;
      if (route) {
        const p = pointAt(route, locate(route, lat, lon).s);
        lat = p.lat; lon = p.lon; brg = p.heading;
      }
      const id = hashId(lat, lon, 0);
      const node = (salt, [y, x], tags) => els.push({ type: 'node', id: hashId(lat, lon, salt), lat: y, lon: x, tags });
      if (twoLane(lat, lon)) {
        // State highways (Holbrook - Heber - Payson - Phoenix): no exits; gas
        // in the towns, on the road or just off it; now and then a rest area
        // on the left, which you can simply turn into.
        const k2 = id % 5;
        if (k2 !== 0) node(9, offset(lat, lon, brg + 90, k2 === 1 ? 20 : 300), { amenity: 'fuel', name: k2 === 1 ? 'Rim Country Fuel' : 'Payson Gas' });
        if (k2 === 3) els.push({ type: 'way', id: hashId(lat, lon, 10), center: (([y, x]) => ({ lat: y, lon: x }))(offset(lat, lon, brg - 90, 70)), tags: { highway: 'rest_area', name: 'Tonto Rest Stop' } });
        next += STEP;
        continue;
      }
      const ref = String(id % 400);
      const k = id % 12;
      node(1, [lat, lon], { highway: 'motorway_junction', ref });
      node(2, offset(lat, lon, brg - 90, 25), { highway: 'motorway_junction', ref, name: `Fake Rd ${ref}` });
      const gasless = (Math.floor(id / 7) % 9) === 0; // a few stretches with no gas
      if (!gasless) {
        node(3, offset(lat, lon, brg + 90, 350), { amenity: 'fuel', brand: BRANDS[k % BRANDS.length], name: BRANDS[k % BRANDS.length], opening_hours: k % 2 ? '24/7' : 'Mo-Su 06:00-22:00' });
        if (k % 2) node(4, offset(lat, lon, brg - 90, 500), { amenity: 'fuel', name: 'Corner Fuel' });
      }
      if (k % 3 === 0) node(5, offset(lat, lon, brg + 90, 420), { amenity: 'fast_food', brand: 'Burger Place', name: 'Burger Place' });
      if (k === 4 || k === 9) {
        // A rest area each side of the road, a little past the exit.
        let at = offset(lat, lon, brg, 3000), rb = brg;
        if (route) {
          const q = pointAt(route, locate(route, lat, lon).s + 3000);
          at = [q.lat, q.lon]; rb = q.heading;
        }
        const r = offset(at[0], at[1], rb + 90, 90);
        els.push({ type: 'way', id: hashId(lat, lon, 6), center: { lat: r[0], lon: r[1] }, tags: { highway: 'rest_area', name: `Mesa Rest Area ${ref}`, toilets: 'yes' } });
        const o = offset(at[0], at[1], rb - 90, 90);
        els.push({ type: 'way', id: hashId(lat, lon, 7), center: { lat: o[0], lon: o[1] }, tags: { highway: 'rest_area', name: `Mesa Rest Area ${ref}` } });
      }
      if (k === 7) node(8, offset(lat, lon, brg + 90, 5000), { amenity: 'fuel', name: 'Too Far Gas' });
      next += STEP;
    }
    acc += seg;
  }
  return { elements: els };
}
