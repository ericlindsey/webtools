// Geometry on the route: distances, simplification, and placing a point along
// the route. Pure functions, no DOM, so they run in Node for tests too.

const R = 6371008.8; // mean Earth radius, metres
const D2R = Math.PI / 180;

export const M_PER_MI = 1609.344;

export function haversine(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * D2R;
  const dLon = (lon2 - lon1) * D2R;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * D2R) * Math.cos(lat2 * D2R) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Initial bearing from point 1 to point 2, degrees clockwise from north.
export function bearing(lat1, lon1, lat2, lon2) {
  const p1 = lat1 * D2R, p2 = lat2 * D2R, dl = (lon2 - lon1) * D2R;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (Math.atan2(y, x) / D2R + 360) % 360;
}

// Douglas-Peucker on [lon, lat] pairs; returns the indices kept (always the
// first and last). Tolerance in metres, measured in a local flat projection.
export function simplifyIndices(coords, tolM) {
  const n = coords.length;
  if (n <= 2) return coords.map((_, i) => i);
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const k = Math.cos(coords[a][1] * D2R) * R * D2R;
    const ax = coords[a][0] * k, ay = coords[a][1] * R * D2R;
    const bx = coords[b][0] * k - ax, by = coords[b][1] * R * D2R - ay;
    const len2 = bx * bx + by * by;
    let worst = -1, wi = -1;
    for (let i = a + 1; i < b; i++) {
      const px = coords[i][0] * k - ax, py = coords[i][1] * R * D2R - ay;
      let t = len2 > 0 ? (px * bx + py * by) / len2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const dx = px - t * bx, dy = py - t * by;
      const d = dx * dx + dy * dy;
      if (d > worst) { worst = d; wi = i; }
    }
    if (wi >= 0 && worst > tolM * tolM) {
      keep[wi] = 1;
      stack.push([a, wi], [wi, b]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(i);
  return out;
}

// Build the route table from OSRM output: coords [[lon, lat], ...] and the
// per-segment durations (seconds) from annotations. Simplified to tolM so the
// saved trip stays small; s is cumulative metres, t cumulative seconds.
export function buildRoute(coords, segDurations, tolM = 8) {
  const tFull = new Float64Array(coords.length);
  for (let i = 1; i < coords.length; i++) {
    tFull[i] = tFull[i - 1] + (segDurations && segDurations[i - 1] != null ? segDurations[i - 1] : 0);
  }
  const idx = simplifyIndices(coords, tolM);
  const lat = [], lon = [], s = [], t = [];
  let acc = 0;
  idx.forEach((i, j) => {
    const [x, y] = coords[i];
    if (j > 0) acc += haversine(lat[j - 1], lon[j - 1], y, x);
    lat.push(round(y, 6)); lon.push(round(x, 6));
    s.push(Math.round(acc)); t.push(Math.round(tFull[i]));
  });
  return { lat, lon, s, t };
}

function round(v, d) { const f = 10 ** d; return Math.round(v * f) / f; }

// Project a point onto segment i of the route. Returns the fraction along the
// segment, the distance from the segment in metres, and which side the point
// is on when travelling in the route's forward direction (+1 right, -1 left).
export function projectOnSegment(route, i, lat, lon) {
  const k = Math.cos(route.lat[i] * D2R) * R * D2R;
  const m = R * D2R;
  const ax = route.lon[i] * k, ay = route.lat[i] * m;
  const bx = route.lon[i + 1] * k - ax, by = route.lat[i + 1] * m - ay;
  const px = lon * k - ax, py = lat * m - ay;
  const len2 = bx * bx + by * by;
  let f = len2 > 0 ? (px * bx + py * by) / len2 : 0;
  f = f < 0 ? 0 : f > 1 ? 1 : f;
  const dx = px - f * bx, dy = py - f * by;
  const cross = bx * py - by * px; // > 0: point is left of the direction of travel
  return { f, d: Math.sqrt(dx * dx + dy * dy), side: cross > 0 ? -1 : 1 };
}

// Find where a point sits along the route. With prevS (the last known s), a
// small penalty per metre away from it keeps the match on the stretch you are
// driving where the route passes near itself (into a city and back out).
export function locate(route, lat, lon, prevS = null) {
  const n = route.lat.length;
  let best = null, bestScore = Infinity;
  for (let i = 0; i < n - 1; i++) {
    // Quick reject: both ends lie far to the north (or both far to the south)
    // of the point, further than the best score so far (a score is never less
    // than the distance), so the segment cannot win.
    if (best) {
      const lim = (bestScore + 200) / 111320;
      const a = route.lat[i] - lat, b = route.lat[i + 1] - lat;
      if ((a > lim && b > lim) || (a < -lim && b < -lim)) continue;
    }
    const p = projectOnSegment(route, i, lat, lon);
    const s = route.s[i] + p.f * (route.s[i + 1] - route.s[i]);
    const score = prevS == null ? p.d : p.d + 0.02 * Math.abs(s - prevS);
    if (score < bestScore) {
      bestScore = score;
      best = { i, f: p.f, d: p.d, side: p.side, s };
    }
  }
  return best;
}

// Route time (seconds from start) at distance s, interpolated.
export function timeAt(route, s) {
  const S = route.s, T = route.t;
  if (s <= 0) return T[0];
  if (s >= S[S.length - 1]) return T[T.length - 1];
  let lo = 0, hi = S.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (S[mid] <= s) lo = mid; else hi = mid; }
  const span = S[hi] - S[lo];
  return T[lo] + (span > 0 ? (s - S[lo]) / span : 0) * (T[hi] - T[lo]);
}

// The point at distance s along the route, and the bearing of travel there.
export function pointAt(route, s) {
  const S = route.s;
  const last = S.length - 1;
  s = Math.max(0, Math.min(S[last], s));
  let lo = 0, hi = last;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (S[mid] <= s) lo = mid; else hi = mid; }
  const span = S[hi] - S[lo];
  const f = span > 0 ? (s - S[lo]) / span : 0;
  return {
    lat: route.lat[lo] + f * (route.lat[hi] - route.lat[lo]),
    lon: route.lon[lo] + f * (route.lon[hi] - route.lon[lo]),
    heading: bearing(route.lat[lo], route.lon[lo], route.lat[hi], route.lon[hi]),
  };
}

// Cover a line ([lon, lat] pairs) with small boxes for fast bounding-box
// queries: pieces of at most pieceM metres, each { box: [south, west, north,
// east], a, b } where a and b are the piece's end points. Pad boxes with padBox.
export function corridorPieces(coords, pieceM) {
  const pieces = [];
  let cur = [coords[0]], acc = 0;
  const close = () => {
    let s = 90, w = 180, n = -90, e = -180;
    for (const [lon, lat] of cur) { s = Math.min(s, lat); n = Math.max(n, lat); w = Math.min(w, lon); e = Math.max(e, lon); }
    pieces.push({ box: [s, w, n, e], a: cur[0], b: cur[cur.length - 1] });
  };
  for (let i = 1; i < coords.length; i++) {
    const [x0, y0] = coords[i - 1], [x1, y1] = coords[i];
    const seg = haversine(y0, x0, y1, x1);
    const steps = Math.max(1, Math.ceil(seg / (pieceM / 4))); // pieces end within a quarter of pieceM
    for (let k = 1; k <= steps; k++) {
      const f = k / steps;
      cur.push([x0 + f * (x1 - x0), y0 + f * (y1 - y0)]);
      acc += seg / steps;
      if (acc >= pieceM) { close(); cur = [cur[cur.length - 1]]; acc = 0; }
    }
  }
  if (cur.length > 1) close();
  return pieces;
}

export function padBox([s, w, n, e], m) {
  const dLat = m / 111320;
  const dLon = m / (111320 * Math.cos(((s + n) / 2) * D2R));
  return [s - dLat, w - dLon, n + dLat, e + dLon];
}

// A grid over the route's segments, so placing thousands of stops on the
// route only looks at the segments near each one.
const CELL_DEG = 0.04; // about 4.4 km north-south, 3.3 km east-west here

export function segmentIndex(route) {
  const cells = new Map();
  for (let i = 0; i < route.lat.length - 1; i++) {
    const y0 = Math.floor(Math.min(route.lat[i], route.lat[i + 1]) / CELL_DEG);
    const y1 = Math.floor(Math.max(route.lat[i], route.lat[i + 1]) / CELL_DEG);
    const x0 = Math.floor(Math.min(route.lon[i], route.lon[i + 1]) / CELL_DEG);
    const x1 = Math.floor(Math.max(route.lon[i], route.lon[i + 1]) / CELL_DEG);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const k = y * 100000 + x;
      let list = cells.get(k);
      if (!list) cells.set(k, list = []);
      list.push(i);
    }
  }
  return cells;
}

// Like locate (without prevS), but only for points within about 3 km of the
// route: returns null for anything farther.
export function locateNear(route, cells, lat, lon) {
  const cy = Math.floor(lat / CELL_DEG), cx = Math.floor(lon / CELL_DEG);
  let best = null;
  for (let y = cy - 1; y <= cy + 1; y++) for (let x = cx - 1; x <= cx + 1; x++) {
    const list = cells.get(y * 100000 + x);
    if (!list) continue;
    for (const i of list) {
      const p = projectOnSegment(route, i, lat, lon);
      if (!best || p.d < best.d) best = { i, f: p.f, d: p.d, side: p.side };
    }
  }
  if (!best) return null;
  best.s = route.s[best.i] + best.f * (route.s[best.i + 1] - route.s[best.i]);
  return best;
}
