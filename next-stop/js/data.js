// Fetching the route and the stops along it, and turning them into the saved
// trip. Network: OSRM (route), Overpass (OpenStreetMap stops), Nominatim
// (place search). All are free public services with no API key.

import { buildRoute, simplifyIndices, corridorPieces, padBox, segmentIndex, locateNear, locate, haversine } from './geo.js';

const OSRM = 'https://router.project-osrm.org/route/v1/driving/';
const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

// How far from the route to keep stops, metres (measured on the precise route).
export const RADIUS = { fuel: 1600, food: 1600, rest: 600 };
const EXIT_KEEP_M = 60;

// Downloading: the simplified route is covered with small boxes, and each
// request asks for stops by tag inside a dozen of them. Tag-in-a-box lookups
// use Overpass's indexes and take well under a second; an "around a line"
// query had to measure every map point near the line and took 30 s or more
// per 100 km. The boxes are padded by the keep radius plus the
// simplification tolerance, and buildTrip drops what is too far off.
const COARSE_TOL_M = 150;     // simplification of the line the boxes follow
const PIECE_M = 10000;        // one box per 10 km of route
const BOXES_PER_REQUEST = 12; // about 120 km per request
const PARALLEL = 2;           // requests at once (Overpass allows a couple per user)
const PAD = { fuel: 1600 + COARSE_TOL_M + 100, rest: 600 + COARSE_TOL_M + 100, exit: COARSE_TOL_M + 50 };

export const TRIP_VERSION = 1;

// Places for the default trip, so it plans without a place search. With no
// via point the router takes I-40 to Holbrook, then AZ-377, AZ-260 through
// Payson and AZ-87 into Phoenix (419 mi). To go by Flagstaff and I-17 instead,
// add a stop at 34.72132, -111.72204 (on I-17 southbound, 40 mi south of
// Flagstaff; a point on the wrong carriageway would make the route U-turn).
export const PLACES = {
  abq: { name: 'Albuquerque, NM', lat: 35.0844, lon: -106.6504 },
  phx: { name: 'Phoenix, AZ', lat: 33.4484, lon: -112.0740 },
  la: { name: 'Los Angeles, CA', lat: 34.0522, lon: -118.2437 },
  sd: { name: 'San Diego, CA', lat: 32.7157, lon: -117.1611 },
  ps: { name: 'Palm Springs, CA', lat: 33.8303, lon: -116.5453 },
};
export const DEFAULT_STOPS = ['abq', 'phx', 'la'].map(k => ({ ...PLACES[k] }));

async function fetchTimeout(url, opts = {}, ms = 60000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function geocode(q) {
  const url = `${NOMINATIM}?format=jsonv2&limit=5&countrycodes=us&q=${encodeURIComponent(q)}`;
  const r = await fetchTimeout(url, { headers: { 'Accept-Language': 'en' } }, 20000);
  if (!r.ok) throw new Error(`Place search failed (${r.status})`);
  const list = await r.json();
  return list.map(p => ({ name: shortName(p.display_name), full: p.display_name, lat: +p.lat, lon: +p.lon }));
}

function shortName(display) {
  const parts = display.split(',').map(s => s.trim());
  return parts.slice(0, 3).join(', ');
}

export async function fetchRoute(stops) {
  const coords = stops.map(p => `${p.lon.toFixed(5)},${p.lat.toFixed(5)}`).join(';');
  const url = `${OSRM}${coords}?overview=full&geometries=geojson&annotations=duration`;
  const r = await fetchTimeout(url, {}, 60000);
  if (!r.ok) throw new Error(`Route request failed (${r.status})`);
  const j = await r.json();
  if (j.code !== 'Ok' || !j.routes || !j.routes.length) throw new Error(`No route found (${j.code || 'unknown'})`);
  return j.routes[0];
}

// Public Overpass servers are sometimes slow or busy. A request goes to the
// server that last worked; if it fails, straight on to the next; if it is
// merely slow, after hedgeMs the same request also goes to the next server,
// and the first good answer wins (the others are cancelled). Each attempt
// gives up after timeoutMs. Tests shorten these.
export const OVERPASS_TIMING = { hedgeMs: 12000, timeoutMs: 35000 };
let overpassStart = 0; // index of the server that last worked
export const hostOf = url => new URL(url).hostname.replace(/^overpass\./, ''); // overpass-api.de, private.coffee, kumi.systems

// Resolves to { elements, server }. onStatus(text) reports what it is waiting on.
export function overpass(query, onStatus = () => {}) {
  const order = OVERPASS.map((_, k) => (overpassStart + k) % OVERPASS.length);
  const maxAttempts = order.length * 2;
  return new Promise((resolve, reject) => {
    const live = new Set();
    let launched = 0, failed = 0, settled = false, hedge = null, lastErr = null;
    const waiting = () => [...live].map(a => a.host).join(' and ');
    const launch = () => {
      if (settled || launched >= maxAttempts) return;
      const idx = order[launched % order.length];
      launched++;
      const a = { host: hostOf(OVERPASS[idx]), ctl: new AbortController() };
      live.add(a);
      onStatus(`waiting on ${waiting()}${launched > 1 ? ` (try ${launched})` : ''}`);
      const timer = setTimeout(() => a.ctl.abort(), OVERPASS_TIMING.timeoutMs);
      fetch(OVERPASS[idx], {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(query),
        signal: a.ctl.signal,
      }).then(async r => {
        if (!r.ok) throw new Error(`${a.host} answered ${r.status}`);
        const j = await r.json();
        if (j.remark && /error|timed out|out of memory/i.test(j.remark)) throw new Error(`${a.host}: ${j.remark}`);
        return j;
      }).then(j => {
        if (settled) return;
        settled = true;
        clearTimeout(hedge);
        for (const o of live) if (o !== a) o.ctl.abort();
        overpassStart = idx;
        resolve({ elements: j.elements || [], server: a.host });
      }).catch(e => {
        live.delete(a);
        if (settled) return;
        failed++;
        lastErr = e.name === 'AbortError' ? new Error(`${a.host} did not answer in ${OVERPASS_TIMING.timeoutMs / 1000} s`) : e;
        if (launched < maxAttempts) launch();
        else if (failed >= launched) { settled = true; clearTimeout(hedge); reject(lastErr); }
      }).finally(() => clearTimeout(timer));
      clearTimeout(hedge);
      hedge = setTimeout(launch, OVERPASS_TIMING.hedgeMs);
    };
    launch();
  });
}

const bb = b => b.map(v => v.toFixed(5)).join(',');

// The requests that download the stops along a route ([lon, lat] pairs):
// [{ query, a, b }], a and b being the ends of the stretch each one covers.
export function corridorRequests(coords) {
  const coarse = simplifyIndices(coords, COARSE_TOL_M).map(i => coords[i]);
  const pieces = corridorPieces(coarse, PIECE_M);
  const out = [];
  for (let i = 0; i < pieces.length; i += BOXES_PER_REQUEST) {
    const group = pieces.slice(i, i + BOXES_PER_REQUEST);
    const lines = [];
    for (const { box } of group) {
      const f = bb(padBox(box, PAD.fuel)), r = bb(padBox(box, PAD.rest)), x = bb(padBox(box, PAD.exit));
      lines.push(
        `nwr[amenity=fuel](${f});`,
        `nwr[amenity=fast_food][brand](${f});`,
        `nwr[highway=rest_area](${r});`,
        `nwr[highway=services](${r});`,
        `node[highway=motorway_junction](${x});`,
      );
    }
    out.push({
      query: `[out:json][timeout:25][maxsize:67108864];\n(\n${lines.join('\n')}\n);\nout center tags qt;`,
      a: group[0].a, b: group[group.length - 1].b,
    });
  }
  return out;
}

// Stops in a box round a point; the caller sorts and trims by distance.
export function aroundQuery(lat, lon, radiusM) {
  const b = bb(padBox([lat, lon, lat, lon], radiusM));
  return `[out:json][timeout:25]; /* stops near a point */
(
  nwr[amenity=fuel](${b});
  nwr[highway=rest_area](${b});
  nwr[highway=services](${b});
  nwr[amenity=fast_food][brand](${b});
);
out center tags qt;`;
}

// Plan the whole trip: route, then stops along it, chunk by chunk.
export async function planTrip(stops, onProgress = () => {}) {
  onProgress('Finding the route…');
  const osrm = await fetchRoute(stops);
  const coords = osrm.geometry.coordinates;
  const durations = [];
  for (const leg of osrm.legs) {
    if (leg.annotation && leg.annotation.duration) durations.push(...leg.annotation.duration);
  }
  const route = buildRoute(coords, durations.length === coords.length - 1 ? durations : null);
  if (durations.length !== coords.length - 1) {
    // No per-segment times: spread the total evenly by distance.
    const total = osrm.duration, len = route.s[route.s.length - 1] || 1;
    route.t = route.s.map(s => Math.round(total * s / len));
  }

  const requests = corridorRequests(coords);
  const elements = new Map();
  const gaps = [];
  const servers = {};
  const errors = [];
  let next = 0, done = 0;
  const t0 = Date.now();
  const status = new Map(); // worker -> what it is waiting on
  const report = () => {
    const secs = Math.round((Date.now() - t0) / 1000);
    const lines = [`Downloading stops along the route… ${done} of ${requests.length} done · ${secs} s`];
    for (const v of status.values()) if (v) lines.push(v);
    if (errors.length) lines.push(`(${errors.length} server error${errors.length > 1 ? 's' : ''} so far; last: ${errors.at(-1)})`);
    onProgress(lines.join('\n'));
  };
  const ticker = setInterval(report, 1000);
  const worker = async w => {
    while (next < requests.length) {
      const n = next++;
      const req = requests[n];
      try {
        const res = await overpass(req.query, text => { status.set(w, `Part ${n + 1}: ${text}`); report(); });
        for (const el of res.elements) elements.set(el.type + el.id, el);
        servers[res.server] = (servers[res.server] || 0) + 1;
      } catch (e) {
        errors.push(e.message);
        const a = locate(route, req.a[1], req.a[0]);
        const b = locate(route, req.b[1], req.b[0]);
        gaps.push([Math.round(a.s), Math.round(b.s)]);
      }
      status.set(w, '');
      done++;
      report();
    }
  };
  report();
  try {
    await Promise.all(Array.from({ length: PARALLEL }, (_, w) => worker(w)));
  } finally {
    clearInterval(ticker);
  }
  if (gaps.length === requests.length) {
    throw new Error(`Could not download the stops from OpenStreetMap (${errors.at(-1)}).`);
  }
  gaps.sort((x, y) => x[0] - y[0]);
  const download = { seconds: Math.round((Date.now() - t0) / 1000), requests: requests.length, servers };
  onProgress('Sorting stops along the route…');
  const trip = buildTrip(stops, route, [...elements.values()], gaps);
  trip.download = download;
  return trip;
}

const BIG_STOP = /love'?s|pilot|flying ?j|petro|travel ?cent|^ta$|\bta express|buc-?ee|maverik|sapp bros|bosselman|road ranger|kwik ?trip/i;

export function classify(tags) {
  if (tags.amenity === 'fuel') return 'fuel';
  if (tags.highway === 'rest_area' || tags.highway === 'services') return 'rest';
  if (tags.amenity === 'fast_food') return 'food';
  if (tags.highway === 'motorway_junction') return 'exit';
  return null;
}

const DEFAULT_NAME = { fuel: 'Gas station', rest: 'Rest area', food: 'Fast food' };

export function poiFromElement(el) {
  const tags = el.tags || {};
  const cat = classify(tags);
  if (!cat || cat === 'exit') return null;
  const c = el.center || el;
  if (c.lat == null) return null;
  const brand = tags.brand || '';
  const name = tags.name || brand || (tags.highway === 'services' ? 'Travel plaza' : DEFAULT_NAME[cat]);
  const p = { id: el.type[0] + el.id, cat, name, lat: +c.lat.toFixed(6), lon: +c.lon.toFixed(6) };
  if (brand && brand !== name) p.brand = brand;
  if (tags.opening_hours === '24/7') p.h24 = 1;
  if (cat === 'fuel' && BIG_STOP.test(brand || name)) p.big = 1;
  if (tags.highway === 'services') p.big = 1;
  if (tags.changing_table === 'yes' || tags['toilets:changing_table'] === 'yes' ||
      tags['changing_table:location']) p.baby = 1;
  if (tags.toilets === 'no') p.noWC = 1;
  return p;
}

// Place every stop and exit along the route, drop what is too far off it,
// merge duplicate exits, and tie each gas or food stop to the exit you leave by.
export function buildTrip(stops, route, elements, gaps = []) {
  const exits = [];
  const pois = [];
  const cells = segmentIndex(route);
  for (const el of elements) {
    const tags = el.tags || {};
    const cat = classify(tags);
    if (!cat) continue;
    const c = el.center || el;
    if (c.lat == null) continue;
    const loc = locateNear(route, cells, c.lat, c.lon);
    if (!loc) continue; // nowhere near the route
    if (cat === 'exit') {
      if (loc.d > EXIT_KEEP_M) continue;
      exits.push({
        ref: tags.ref || '', name: tags.name || tags.exit_to || '',
        lat: +c.lat.toFixed(6), lon: +c.lon.toFixed(6), s: Math.round(loc.s), d: Math.round(loc.d),
      });
      continue;
    }
    if (loc.d > RADIUS[cat]) continue;
    const p = poiFromElement(el);
    p.s = Math.round(loc.s);
    p.d = Math.round(loc.d);
    p.side = loc.side;
    pois.push(p);
  }

  // Merge exits: both carriageways carry their own junction node with the same number.
  exits.sort((a, b) => a.s - b.s);
  const merged = [];
  for (const e of exits) {
    const twin = merged.find(m => Math.abs(m.s - e.s) < (e.ref || e.name ? 1500 : 400) &&
      (m.ref === e.ref && (e.ref || m.name === e.name)));
    if (twin) {
      if (!twin.name && e.name) twin.name = e.name;
      if (e.d < twin.d) Object.assign(twin, { lat: e.lat, lon: e.lon, s: e.s, d: e.d, name: twin.name || e.name });
    } else merged.push({ ...e });
  }
  merged.sort((a, b) => a.s - b.s);

  // Gas and food: if not right on the route, tie to the nearest exit nearby.
  for (const p of pois) {
    p.exit = -1;
    if (p.cat === 'rest' || p.d < 40) continue;
    let best = -1, bestD = 2500;
    for (let i = 0; i < merged.length; i++) {
      const e = merged[i];
      if (Math.abs(e.s - p.s) > 5000) continue;
      const dd = haversine(e.lat, e.lon, p.lat, p.lon);
      if (dd < bestD) { bestD = dd; best = i; }
    }
    if (best >= 0) { p.exit = best; p.off = Math.round(bestD); }
  }
  // On a freeway (an exit within 8 km), a rest area across the road is for the
  // other direction; on a two-lane highway you can just turn left into it.
  for (const p of pois) {
    if (p.cat === 'rest' && merged.some(e => Math.abs(e.s - p.s) < 8000)) p.fwy = 1;
  }
  pois.sort((a, b) => a.s - b.s);

  const counts = { fuel: 0, rest: 0, food: 0 };
  for (const p of pois) counts[p.cat]++;
  return {
    version: TRIP_VERSION,
    created: new Date().toISOString(),
    stops: stops.map(p => ({ name: p.name, lat: p.lat, lon: p.lon })),
    route,
    exits: merged,
    pois,
    counts,
    gaps,
  };
}

// --- storage -------------------------------------------------------------

const K_TRIP = 'nextstop.trip.v1';
const K_STOPS = 'nextstop.stops.v1';
const K_PREFS = 'nextstop.prefs.v1';

export function saveTrip(trip) { localStorage.setItem(K_TRIP, JSON.stringify(trip)); }
export function loadTrip() {
  try {
    const t = JSON.parse(localStorage.getItem(K_TRIP));
    return t && t.version === TRIP_VERSION ? t : null;
  } catch { return null; }
}
export function deleteTrip() { localStorage.removeItem(K_TRIP); }

export function saveStops(stops) { localStorage.setItem(K_STOPS, JSON.stringify(stops)); }
export function loadStops() {
  try {
    const s = JSON.parse(localStorage.getItem(K_STOPS));
    return Array.isArray(s) && s.length >= 2 ? s : DEFAULT_STOPS.map(p => ({ ...p }));
  } catch { return DEFAULT_STOPS.map(p => ({ ...p })); }
}

export function savePrefs(p) { localStorage.setItem(K_PREFS, JSON.stringify(p)); }
export function loadPrefs() {
  const def = { fuel: true, rest: true, food: false };
  try { return { ...def, ...JSON.parse(localStorage.getItem(K_PREFS)) }; } catch { return def; }
}

export function mapsUrl(lat, lon) {
  return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}&travelmode=driving&dir_action=navigate`;
}
