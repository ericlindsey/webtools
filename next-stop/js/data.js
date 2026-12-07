// Fetching the route and the stops along it, and turning them into the saved
// trip. Network: OSRM (route), Overpass (OpenStreetMap stops), Nominatim
// (place search). All are free public services with no API key. Stops along
// the planned trip's roads also come with the app (data/stops.json, built by
// tools/build-stops.py), for when Overpass is down.

import { buildRoute, simplifyIndices, corridorPieces, padBox, segmentIndex, locateNear, locate, haversine } from './geo.js';

const OSRM = 'https://router.project-osrm.org/route/v1/driving/';
const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
// Public Overpass servers, in the order tried until they show how they do
// (see serverHealth). overpass-api.de is only a front door that hands each
// request to z or lz4 in turn; from the owner's phone it often answered 502 or
// not at all, so z and lz4 are also asked directly, and the front door is last.
const OVERPASS = [
  'https://overpass.private.coffee/api/interpreter',
  'https://z.overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass-api.de/api/interpreter',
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

// Public Overpass servers are sometimes slow, busy or down, and a busy one
// answers "429" or "502" at once, so retrying straight away only burns tries.
// Each server has a health score, saved between visits: an answer raises it;
// an error or a timeout lowers it and rests the server for restMs (twice that
// after a timeout), so no part tries it until then; being slow enough to need
// a second server lowers it a little. Requests go to the healthiest server
// that is not resting. If one is slow, after hedgeMs the same request also
// goes to the next, and the first good answer wins. If every server is
// resting, the request waits for the first to be free. A request gives up
// after giveUpMs. A server that answers with something other than map data
// (a web page: an error page or an anti-bot check) or a refusal like 403 is
// broken rather than busy, and rests for brokenMs; when every server is
// resting longer than a request may wait, the request fails at once. Tests
// shorten these timings. timeoutMs is long because, when the servers are
// short of capacity, the ones still working queue requests: an answer after
// 40 s or more is common then, and better than starting again elsewhere.
export const OVERPASS_TIMING = { hedgeMs: 12000, timeoutMs: 75000, restMs: 15000, brokenMs: 600000, giveUpMs: 180000 };
export const hostOf = url => new URL(url).hostname.replace(/^overpass\./, ''); // private.coffee, z.overpass-api.de, …
const BUSY = new Set([408, 425, 429, 500, 502, 503, 504]);

const K_SERVERS = 'nextstop.servers.v1';
const health = (() => {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(K_SERVERS)) || {}; } catch { /* first visit, or no storage */ }
  return Object.fromEntries(OVERPASS.map(u => [u, { score: +saved[hostOf(u)] || 0, restUntil: 0, problem: '' }]));
})();
function saveHealth() {
  try { localStorage.setItem(K_SERVERS, JSON.stringify(Object.fromEntries(OVERPASS.map(u => [hostOf(u), health[u].score])))); } catch { /* ignore */ }
}
function nudge(url, by) {
  health[url].score = Math.max(-10, Math.min(10, health[url].score + by));
  saveHealth();
}
// Servers best first, for the planning screen and tests.
export function serverHealth() {
  return ranked().map(u => ({ host: hostOf(u), score: health[u].score, restingFor: Math.max(0, health[u].restUntil - Date.now()), problem: health[u].problem }));
}
// Each server's last problem, one line each (only servers with one).
export function serverProblems() {
  return OVERPASS.filter(u => health[u].problem).map(u => health[u].problem);
}

const clip = (t, n) => t.length > n ? t.slice(0, n - 1) + '…' : t;
const unhtml = t => t.replace(/<[^>]*>/g, ' ').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

// The error for an answer that is not JSON. Overpass itself reports some
// errors as an HTML page titled "OSM3S Response" even for [out:json], with
// the reason in an "Error: …" line: "open64: 2 No such file or directory
// …/osm3s_osm_base" means the server's database is not running (seen on
// private.coffee and kumi.systems in December 2026, even for the smallest
// query); "too busy", "timeout" and "rate_limited" are only busy. Anything
// else (an anti-bot page, a proxy's page) is quoted by its title.
export function pageError(host, text) {
  const osm = /<title>\s*OSM3S Response/i.test(text);
  const line = osm && unhtml((text.match(/Error<\/strong>:([^]*?)<\/p>/i) || [])[1] || '');
  if (line) {
    const why = `“${clip(line, 90)}”`;
    if (/too busy|time ?out|timed out|rate_limited|out of memory/i.test(line))
      return Object.assign(new Error(`${host} is too busy: ${why}`), { broken: false });
    if (/open64|No such file|osm3s_osm_base|Unix_Socket/i.test(line))
      return Object.assign(new Error(`${host} is down (its database is not running): ${why}`), { broken: true });
    if (/static error|parse error/i.test(line))
      return Object.assign(new Error(`${host} did not accept the query: ${why}`), { broken: true });
    return Object.assign(new Error(`${host} reported an error: ${why}`), { broken: true });
  }
  const t = unhtml((text.match(/<title[^>]*>([^<]*)/i) || [])[1] || '') || unhtml(text);
  return Object.assign(new Error(`${host} sent a web page, not map data: ${t ? `“${clip(t, 70)}”` : 'an empty answer'}`), { broken: true });
}
function ranked() {
  return OVERPASS.slice().sort((a, b) => health[b].score - health[a].score || OVERPASS.indexOf(a) - OVERPASS.indexOf(b));
}

// Resolves to { elements, server }. onStatus(text) reports what it is waiting on.
export function overpass(query, onStatus = () => {}) {
  const T = OVERPASS_TIMING;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const live = new Map(); // url -> attempt
    let settled = false, lastErr = null, hedgeTimer = null, waitTimer = null;
    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(hedgeTimer); clearTimeout(waitTimer);
      for (const a of live.values()) a.ctl.abort();
      if (err) reject(err); else resolve(res);
    };
    const free = () => ranked().find(u => !live.has(u) && health[u].restUntil <= Date.now());
    const waiting = () => `waiting on ${[...live.values()].map(a => a.host).join(' and ')}`;
    // Keep one attempt going, or wait for a server to be free, or give up.
    const step = () => {
      if (settled || live.size) return;
      const u = free();
      if (u) return launch(u);
      const wake = Math.min(...OVERPASS.map(x => health[x].restUntil)) - Date.now();
      if (Date.now() + wake - started > T.giveUpMs) return finish(lastErr || new Error('no server answered'));
      onStatus(`all servers busy; trying again in ${Math.ceil(wake / 1000)} s`);
      waitTimer = setTimeout(step, Math.max(100, wake));
    };
    const launch = u => {
      const a = { host: hostOf(u), ctl: new AbortController(), timedOut: false };
      live.set(u, a);
      onStatus(waiting());
      const timer = setTimeout(() => { a.timedOut = true; a.ctl.abort(); }, T.timeoutMs);
      fetch(u, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(query),
        signal: a.ctl.signal,
      }).then(async r => {
        if (!r.ok) throw Object.assign(new Error(`${a.host} answered ${r.status}`), { broken: !BUSY.has(r.status) });
        // Read as text first: Safari's own message for a page that is not JSON
        // ("The string did not match the expected pattern") says nothing useful.
        const text = await r.text();
        let j;
        try { j = JSON.parse(text); } catch {
          throw pageError(a.host, text);
        }
        if (!j || !Array.isArray(j.elements)) throw Object.assign(new Error(`${a.host} sent something other than map data`), { broken: true });
        if (j.remark && /error|timed out|out of memory/i.test(j.remark)) throw new Error(`${a.host}: ${j.remark}`);
        return j;
      }).then(j => {
        live.delete(u);
        if (settled) return;
        nudge(u, +1);
        health[u].restUntil = 0;
        health[u].problem = '';
        finish(null, { elements: j.elements || [], server: a.host });
      }).catch(e => {
        live.delete(u);
        if (settled) return; // cancelled because another server answered first
        lastErr = a.timedOut ? new Error(`${a.host} did not answer in ${Math.round(T.timeoutMs / 1000)} s`)
          : e instanceof TypeError ? new Error(`${a.host} could not be reached`) : e;
        nudge(u, e.broken ? -4 : -2);
        health[u].restUntil = Date.now() + (e.broken ? T.brokenMs : (a.timedOut ? 2 : 1) * T.restMs);
        health[u].problem = lastErr.message;
        if (live.size) onStatus(waiting());
        step();
      }).finally(() => clearTimeout(timer));
      clearTimeout(hedgeTimer);
      hedgeTimer = setTimeout(() => {
        if (settled || live.size > 1) return;
        const v = free();
        if (!v) return;
        for (const slow of live.keys()) nudge(slow, -1); // slow: let the others go first next time
        launch(v);
      }, T.hedgeMs);
    };
    step();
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
      boxes: group.map(({ box }) => padBox(box, PAD.fuel)), // the widest of the boxes asked for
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

// Download a list of corridor requests, `parallel` at a time. Returns the
// elements found, the requests that failed, which servers answered, and errors.
async function download(requests, { parallel, label, onProgress }) {
  const elements = new Map();
  const failed = [];
  const servers = {};
  const errors = [];
  let next = 0, done = 0;
  const t0 = Date.now();
  const status = new Map(); // worker -> what it is waiting on
  const report = () => {
    const secs = Math.round((Date.now() - t0) / 1000);
    const lines = [`${label}… ${done} of ${requests.length} done · ${secs} s`];
    for (const v of status.values()) if (v) lines.push(v);
    if (errors.length) lines.push(`${errors.length} part${errors.length > 1 ? 's' : ''} failed so far.`);
    const problems = serverProblems();
    if (problems.length) lines.push('Server problems:', ...problems.map(p => `· ${p}`));
    onProgress(lines.join('\n'));
  };
  const ticker = setInterval(report, 1000);
  const worker = async w => {
    while (next < requests.length) {
      const req = requests[next++];
      try {
        const res = await overpass(req.query, text => { status.set(w, `Part ${req.n}: ${text}`); report(); });
        for (const el of res.elements) elements.set(el.type + el.id, el);
        servers[res.server] = (servers[res.server] || 0) + 1;
      } catch (e) {
        errors.push(e.message);
        failed.push(req);
      }
      status.set(w, '');
      done++;
      report();
    }
  };
  report();
  try {
    await Promise.all(Array.from({ length: Math.min(parallel, requests.length) }, (_, w) => worker(w)));
  } finally {
    clearInterval(ticker);
  }
  return { elements, failed, servers, errors, seconds: (Date.now() - t0) / 1000 };
}

// Download requests, then try the failed ones once more, one at a time.
async function downloadWithRetry(requests, onProgress) {
  // A new tap on Plan or Download missing parts gives every server a fresh chance.
  for (const u of OVERPASS) health[u].restUntil = 0;
  const first = await download(requests, { parallel: PARALLEL, label: 'Downloading stops along the route', onProgress });
  let { elements, failed, servers, errors, seconds } = first;
  if (failed.length) {
    const again = await download(failed, { parallel: 1, label: `Trying the ${failed.length} part${failed.length > 1 ? 's' : ''} that failed again`, onProgress });
    for (const [k, el] of again.elements) elements.set(k, el);
    for (const [k, v] of Object.entries(again.servers)) servers[k] = (servers[k] || 0) + v;
    failed = again.failed;
    errors = errors.concat(again.errors);
    seconds += again.seconds;
  }
  return { elements, failed, servers, errors, seconds };
}

// ---- Stops that come with the app ----
// data/stops.json: the stops near the planned trip's roads (`lines`), built
// from an OpenStreetMap extract by tools/build-stops.py, so that planning
// works when every Overpass server is down. It holds every stop the app would
// keep for a route up to `maxOff` metres from one of those roads. A part of a
// route that stays that close takes its stops from here; the rest downloads.
const BUNDLE_URL = new URL('../data/stops.json', import.meta.url);
const BUNDLE_CELL = 0.02;   // degrees; wider than maxOff, so a 3×3 look finds the nearest point
const BUNDLE_STEP_M = 200;  // roads are densified to a point every 200 m
let bundleCache = null;

export async function loadBundle() {
  if (bundleCache) return bundleCache;
  try {
    const r = await fetchTimeout(BUNDLE_URL, {}, 20000);
    if (!r.ok) return null;
    return (bundleCache = prepBundle(await r.json()));
  } catch { return null; } // tried again next time
}

export function prepBundle(data) {
  const grid = new Map();
  const add = (lat, lon) => {
    const k = Math.floor(lat / BUNDLE_CELL) * 100000 + Math.floor(lon / BUNDLE_CELL);
    (grid.get(k) || grid.set(k, []).get(k)).push(lat, lon);
  };
  for (const line of data.lines || []) {
    for (let i = 1; i < line.length; i++) {
      const [lon1, lat1] = line[i - 1], [lon2, lat2] = line[i];
      const n = Math.max(1, Math.ceil(haversine(lat1, lon1, lat2, lon2) / BUNDLE_STEP_M));
      for (let k = 0; k < n; k++) add(lat1 + (lat2 - lat1) * k / n, lon1 + (lon2 - lon1) * k / n);
    }
    if (line.length) add(line.at(-1)[1], line.at(-1)[0]);
  }
  return { ...data, grid };
}

// Distance in metres from a point to the nearest bundled road (Infinity if over a cell away).
function bundleDistance(b, lat, lon) {
  const y = Math.floor(lat / BUNDLE_CELL), x = Math.floor(lon / BUNDLE_CELL);
  let best = Infinity;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const pts = b.grid.get((y + dy) * 100000 + x + dx);
    if (pts) for (let i = 0; i < pts.length; i += 2) best = Math.min(best, haversine(lat, lon, pts[i], pts[i + 1]));
  }
  return best;
}

// Does the bundle hold every stop for the stretch [s0, s1] of the route?
export function bundleCovers(b, route, [s0, s1]) {
  const lo = Math.min(s0, s1), hi = Math.max(s0, s1);
  const limit = b.maxOff - 100; // points are checked about every 150 m
  let lastS = -Infinity;
  for (let i = 0; i < route.s.length; i++) {
    const s = route.s[i];
    if (s < lo) continue;
    if (s > hi) break;
    if (s - lastS < 150 && route.s[i + 1] <= hi) continue;
    lastS = s;
    if (bundleDistance(b, route.lat[i], route.lon[i]) > limit) return false;
  }
  return true;
}

export function bundleElements(b, boxes) {
  return b.elements.filter(el => boxes.some(([s, w, n, e]) => el.lat >= s && el.lat <= n && el.lon >= w && el.lon <= e));
}

// The stops for some requests: from the bundle where it covers the route,
// downloaded for the rest.
async function fetchParts(route, requests, onProgress) {
  const b = await loadBundle();
  const local = b ? requests.filter(r => bundleCovers(b, route, r.range)) : [];
  const remote = requests.filter(r => !local.includes(r));
  const res = remote.length ? await downloadWithRetry(remote, onProgress)
    : { elements: new Map(), failed: [], servers: {}, errors: [], seconds: 0 };
  for (const r of local) for (const el of bundleElements(b, r.boxes)) {
    const k = el.type + el.id;
    if (!res.elements.has(k)) res.elements.set(k, el);
  }
  res.bundled = local.length ? { parts: local.length, osmDate: b.osmDate } : null;
  return res;
}

// The corridor requests for a route, numbered, each with the stretch of the
// route it covers (metres along it).
export function routeRequests(route, coords) {
  return corridorRequests(coords).map((r, k) => ({
    ...r, n: k + 1,
    range: [Math.round(locate(route, r.a[1], r.a[0]).s), Math.round(locate(route, r.b[1], r.b[0]).s)],
  }));
}

function downloadInfo(res, requests, previous) {
  const servers = { ...(previous ? previous.servers : {}) };
  for (const [k, v] of Object.entries(res.servers)) servers[k] = (servers[k] || 0) + v;
  return {
    seconds: Math.round(res.seconds + (previous ? previous.seconds : 0)),
    requests: requests + (previous ? previous.requests : 0),
    servers,
    lastError: res.failed.length ? (serverProblems().join('; ') || res.errors.at(-1) || null) : null,
    bundled: res.bundled || (previous && previous.bundled) || null,
  };
}

// Plan the whole trip: route, then stops along it.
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

  const requests = routeRequests(route, coords);
  const res = await fetchParts(route, requests, onProgress);
  if (res.failed.length === requests.length) {
    const problems = serverProblems();
    throw new Error('Could not download the stops from OpenStreetMap. ' +
      (problems.length ? 'Server problems:\n' + problems.map(p => `· ${p}`).join('\n') : `${res.errors.at(-1)}.`));
  }
  onProgress('Sorting stops along the route…');
  const trip = buildTrip(stops, route, [...res.elements.values()], mergeRanges(res.failed.map(r => r.range)));
  trip.download = downloadInfo(res, requests.length);
  return trip;
}

// Download again only the parts of a saved trip that failed, and merge them in.
export async function retryGaps(trip, onProgress = () => {}) {
  if (!trip.raw) throw new Error('This trip was saved by an older version. Plan it again.');
  const R = trip.route;
  const coords = R.lat.map((lat, i) => [R.lon[i], lat]);
  const requests = routeRequests(R, coords)
    .filter(r => trip.gaps.some(([g0, g1]) => r.range[0] < g1 && r.range[1] > g0));
  const res = await fetchParts(R, requests, onProgress);
  onProgress('Sorting stops along the route…');
  const elements = new Map(trip.raw.map(el => [el.type + el.id, el]));
  for (const [k, el] of res.elements) elements.set(k, el);
  const fresh = buildTrip(trip.stops, R, [...elements.values()], mergeRanges(res.failed.map(r => r.range)));
  fresh.created = trip.created;
  fresh.download = downloadInfo(res, requests.length, trip.download);
  fresh.download.retry = { parts: requests.length, seconds: Math.round(res.seconds) };
  return fresh;
}

function mergeRanges(ranges) {
  const out = [];
  for (const [a, b] of ranges.map(([x, y]) => [Math.min(x, y), Math.max(x, y)]).sort((x, y) => x[0] - y[0])) {
    if (out.length && a <= out.at(-1)[1] + 1) out.at(-1)[1] = Math.max(out.at(-1)[1], b);
    else out.push([a, b]);
  }
  return out;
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
  // Address for the Google Maps link: "1101 W Hopi Dr, Holbrook, AZ", or at
  // least "Holbrook, AZ" (the bundled stops carry the nearest town and state).
  const street = [tags['addr:housenumber'], tags['addr:street']].filter(Boolean).join(' ');
  const city = tags['addr:city'] || el.town;
  if (street || city) p.addr = [street, city, tags['addr:state'] || el.state].filter(Boolean).join(', ');
  return p;
}

const KEEP_TAGS = ['amenity', 'highway', 'name', 'brand', 'ref', 'exit_to', 'toilets', 'changing_table',
  'toilets:changing_table', 'changing_table:location',
  'addr:housenumber', 'addr:street', 'addr:city', 'addr:state'];
function slim(el) {
  const c = el.center || el;
  const tags = {};
  for (const k of KEEP_TAGS) if (el.tags[k] != null) tags[k] = el.tags[k];
  if (el.tags.opening_hours === '24/7') tags.opening_hours = '24/7';
  const out = { type: el.type, id: el.id, lat: +c.lat.toFixed(6), lon: +c.lon.toFixed(6), tags };
  if (el.town) out.town = el.town;   // added by tools/build-stops.py where the address has no city
  if (el.state) out.state = el.state;
  return out;
}

// Place every stop and exit along the route, drop what is too far off it,
// merge duplicate exits, and tie each gas or food stop to the exit you leave by.
export function buildTrip(stops, route, elements, gaps = []) {
  const exits = [];
  const pois = [];
  const raw = []; // compact copies of the elements kept, so missing parts can be merged in later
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
      raw.push(slim(el));
      exits.push({
        ref: tags.ref || '', name: tags.name || tags.exit_to || '',
        lat: +c.lat.toFixed(6), lon: +c.lon.toFixed(6), s: Math.round(loc.s), d: Math.round(loc.d),
      });
      continue;
    }
    if (loc.d > RADIUS[cat]) continue;
    raw.push(slim(el));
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
    raw,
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

// The stop's own page in Google Maps (hours, reviews, photos; Directions is
// one tap from there). Google's search link opens a place's page when the
// query is "name, address"; a name alone gives a list of matches, so a stop
// with no name of its own or no address gets a pin at its position instead.
const GENERIC_NAMES = new Set([...Object.values(DEFAULT_NAME), 'Travel plaza']);
export function mapsUrl(p) {
  const q = p.addr && !GENERIC_NAMES.has(p.name) ? `${p.name}, ${p.addr}` : `${p.lat},${p.lon}`;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
}
