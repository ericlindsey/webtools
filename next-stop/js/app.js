// Next Stop: what is the next exit, gas station and rest area ahead on the route.

import * as geo from './geo.js';
import * as data from './data.js';

const VERSION = '0.1.7';
const MI = geo.M_PER_MI;
const $ = id => document.getElementById(id);

const OFF_ROUTE_M = 800;      // farther than this from the route (plus GPS error) = off route
const DIR_STEP_M = 400;       // movement along the route needed to (re)decide direction
const LONG_GAP_MI = 40;       // warn when gas stations are this far apart
const LIST_GROUPS = 8;        // exits / rest areas shown in the list
const LIST_RANGE_M = 250 * MI;
const STRIP_M = 50 * MI;
const HERO_EXIT_M = 10 * MI;  // next exit farther than this: show the next stop instead

const ICON = { fuel: '⛽', rest: '🚻', food: '🍔' };
const CAT_LABEL = { fuel: 'Gas', rest: 'Rest area', food: 'Food' };

const st = {
  trip: data.loadTrip(),
  stops: data.loadStops(),
  prefs: data.loadPrefs(),
  pos: null,         // last fix {lat, lon, acc, speed, heading, t}
  loc: null,         // where it sits on the route
  prevS: null,
  dir: 1, dirAuto: true, anchorS: null,
  speed: null,       // smoothed, m/s
  watchId: null,
  wake: null, wantWake: false,
  sim: null,
  expanded: new Set(),
  groupEls: new Map(),
  gpsError: null,
};
window.__nextStop = st; // for the checks in test/

// ---------------------------------------------------------------- formatting

function fmtMi(m, { now = false } = {}) {
  if (now && m < 160) return 'Now';
  const mi = m / MI;
  if (mi < 0.1) return '0.1 mi';
  if (mi < 10) return `${mi.toFixed(1)} mi`;
  return `${Math.round(mi)} mi`;
}
function fmtDistHtml(m) {
  if (m < 160) return 'Now';
  const t = fmtMi(m);
  const [n, u] = t.split(' ');
  return `${n}<small>${u}</small>`;
}
function fmtDur(sec) {
  const min = Math.max(1, Math.round(sec / 60));
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`;
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function exitTitle(e) {
  if (!e) return 'Exit';
  const ref = e.ref ? `Exit ${e.ref}` : 'Exit';
  return e.name ? `${ref} · ${e.name}` : ref;
}
function compass(deg) {
  return ['↑', '↗', '→', '↘', '↓', '↙', '←', '↖'][Math.round(((deg % 360) + 360) % 360 / 45) % 8];
}

// ---------------------------------------------------------------- setup screen

function renderStops() {
  const ol = $('stops');
  ol.innerHTML = '';
  st.stops.forEach((p, i) => {
    const li = document.createElement('li');
    const inp = document.createElement('input');
    inp.value = p.name || '';
    inp.placeholder = i === 0 ? 'Start' : i === st.stops.length - 1 ? 'Destination' : 'Stop on the way';
    inp.className = p.lat != null ? 'ok' : '';
    inp.enterKeyHint = 'search';
    inp.addEventListener('input', () => {
      p.name = inp.value; delete p.lat; delete p.lon;
      inp.className = '';
      data.saveStops(st.stops);
    });
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); searchStop(i, li); } });
    li.append(inp);
    const find = document.createElement('button');
    find.textContent = 'Find'; find.className = 'ghost';
    find.addEventListener('click', () => searchStop(i, li));
    li.append(find);
    if (st.stops.length > 2) {
      const rm = document.createElement('button');
      rm.textContent = '✕'; rm.className = 'ghost'; rm.title = 'Remove this stop';
      rm.addEventListener('click', () => { st.stops.splice(i, 1); data.saveStops(st.stops); renderStops(); });
      li.append(rm);
    }
    ol.append(li);
  });
}

async function searchStop(i, li) {
  const p = st.stops[i];
  if (!p.name || !p.name.trim()) return;
  li.querySelector('.suggest')?.remove();
  const box = document.createElement('div');
  box.className = 'suggest muted';
  box.textContent = 'Searching…';
  li.append(box);
  try {
    const found = await data.geocode(p.name);
    box.textContent = '';
    if (!found.length) { box.textContent = 'Nothing found. Try a city and state.'; return; }
    for (const f of found) {
      const b = document.createElement('button');
      b.textContent = f.full;
      b.addEventListener('click', () => {
        Object.assign(p, { name: f.name, lat: f.lat, lon: f.lon });
        data.saveStops(st.stops);
        renderStops();
      });
      box.append(b);
    }
  } catch (e) {
    box.textContent = `Search failed: ${e.message}`;
  }
}

function renderQuick() {
  const q = $('quick');
  for (const k of ['phx', 'la', 'sd', 'ps']) {
    const b = document.createElement('button');
    b.className = 'ghost';
    b.textContent = data.PLACES[k].name.replace(/, [A-Z]{2}$/, '');
    b.addEventListener('click', () => {
      st.stops[st.stops.length - 1] = { ...data.PLACES[k] };
      data.saveStops(st.stops);
      renderStops();
    });
    q.append(b);
  }
}

function renderTripCard() {
  const t = st.trip;
  $('tripCard').hidden = !t;
  if (!t) return;
  const R = t.route;
  const len = R.s[R.s.length - 1], dur = R.t[R.t.length - 1];
  const when = new Date(t.created).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  let html = `<div><b>${t.stops.map(p => esc(p.name)).join(' → ')}</b></div>
    <div class="muted">${Math.round(len / MI)} mi · about ${fmtDur(dur)} driving · saved ${esc(when)}</div>
    <div class="muted">${t.counts.fuel} gas stations · ${t.counts.rest} rest areas · ${t.exits.length} exits · ${t.counts.food} fast food</div>`;
  if (t.gaps && t.gaps.length) {
    const err = t.download && t.download.lastError ? ` Server problems: ${t.download.lastError}.` : '';
    html += `<div class="banner">Part of the route has no stop data: the download failed for ${t.gaps.map(g => `miles ${Math.round(g[0] / MI)}–${Math.round(g[1] / MI)}`).join(', ')}.${esc(err)}
      ${t.raw ? '<button id="btnRetry" class="primary big">Download missing parts</button><div id="retryLog" class="small"></div>' : ' Plan the trip again to retry.'}</div>`;
  }
  $('tripSummary').innerHTML = html;
  const retry = $('btnRetry');
  if (retry) retry.addEventListener('click', retryMissing);
}

function downloadSummary(dl) {
  const servers = Object.entries(dl.servers).map(([k, v]) => `${k} ×${v}`).join(', ');
  const b = dl.bundled;
  if (!b) return `Downloaded in ${dl.seconds} s (${dl.requests} parts, from ${servers || 'no server'}).`;
  const when = b.osmDate ? ` (OpenStreetMap of ${new Date(b.osmDate).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })})` : '';
  if (b.parts >= dl.requests) return `Stops for the whole route came with the app${when}: nothing to download.`;
  return `${b.parts} of ${dl.requests} parts came with the app${when}; the other ${dl.requests - b.parts} downloaded in ${dl.seconds} s${servers ? ` from ${servers}` : ''}.`;
}

async function retryMissing() {
  const btn = $('btnRetry'), log = $('retryLog');
  btn.disabled = true;
  planning = true;
  try {
    const trip = await data.retryGaps(st.trip, msg => { log.textContent = msg; });
    data.saveTrip(trip);
    st.trip = trip;
    renderTripCard();
    $('planLog').className = 'muted';
    const r = trip.download.retry;
    $('planLog').textContent = `${trip.gaps.length ? 'Some parts are still missing' : 'All parts downloaded'}: tried ${r.parts} missing part${r.parts > 1 ? 's' : ''} in ${r.seconds} s.`;
  } catch (e) {
    log.textContent = e.message;
    btn.disabled = false;
  } finally {
    planning = false;
  }
}

let planning = false;
async function plan() {
  planning = true;
  const log = $('planLog');
  const btn = $('btnPlan');
  log.className = 'muted';
  btn.disabled = true;
  try {
    const stops = st.stops.filter(p => (p.name && p.name.trim()) || p.lat != null);
    if (stops.length < 2) throw new Error('Enter a start and a destination.');
    for (const p of stops) {
      if (p.lat != null) continue;
      log.textContent = `Looking up “${p.name}”…`;
      const found = await data.geocode(p.name);
      if (!found.length) throw new Error(`Could not find “${p.name}”. Try a city and state.`);
      Object.assign(p, { name: found[0].name, lat: found[0].lat, lon: found[0].lon });
      await new Promise(r => setTimeout(r, 1100)); // Nominatim asks for at most one search a second
    }
    st.stops = stops;
    data.saveStops(st.stops);
    renderStops();
    const trip = await data.planTrip(stops, msg => { log.textContent = msg; });
    data.saveTrip(trip);
    st.trip = trip;
    const dl = trip.download;
    log.textContent = `Saved on this phone. It will work without signal.\n${downloadSummary(dl)}`;
    renderTripCard();
    $('tripCard').scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    log.className = 'err';
    // Servers that answered with the wrong thing are not a connection problem.
    const hint = /Server problems:/.test(e.message)
      ? '\nThe map servers are having trouble: try again in a few minutes, or on another connection (Wi-Fi or cellular).'
      : ' Check the connection and try again.';
    log.textContent = (e.name === 'AbortError' ? 'The request timed out.' : e.message) + hint;
  } finally {
    btn.disabled = false;
    planning = false;
  }
}

// ---------------------------------------------------------------- driving

function show(screen) {
  const driving = screen === 'drive';
  $('setup').hidden = driving;
  $('drive').hidden = !driving;
  $('btnTrip').hidden = !driving;
  $('gps').hidden = !driving;
  $('speed').hidden = !driving;
  $('btnWake').hidden = !driving || !('wakeLock' in navigator);
  $('title').style.visibility = driving ? 'hidden' : '';
  window.scrollTo(0, 0);
}

function resetTracking() {
  st.pos = null; st.loc = null; st.prevS = null; st.anchorS = null; st.speed = null;
  st.dirAuto = true; st.dir = 1;
  for (const el of st.groupEls.values()) el.remove();
  st.groupEls.clear();
}

function startDrive(demo) {
  if (!st.trip) return;
  resetTracking();
  show('drive');
  renderFilters();
  $('simPanel').hidden = !demo;
  setWake(true);
  if (demo) startSim();
  else startGps();
  update();
}

function stopDrive() {
  stopGps();
  stopSim();
  setWake(false);
  show('setup');
}

function startGps() {
  st.gpsError = null;
  if (!('geolocation' in navigator)) { st.gpsError = 'This browser has no GPS access.'; return; }
  st.watchId = navigator.geolocation.watchPosition(
    p => onFix({
      lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy,
      speed: p.coords.speed, heading: p.coords.heading, t: p.timestamp,
    }),
    err => {
      st.gpsError = err.code === 1
        ? 'Location permission is off. Allow location for this site in the browser settings.'
        : 'No GPS fix yet…';
      update();
    },
    { enableHighAccuracy: true, maximumAge: 2000, timeout: 30000 },
  );
}
function stopGps() {
  if (st.watchId != null) navigator.geolocation.clearWatch(st.watchId);
  st.watchId = null;
}

function onFix(fix) {
  st.gpsError = null;
  const prev = st.pos;
  let v = fix.speed;
  if ((v == null || Number.isNaN(v)) && prev) {
    const dt = (fix.t - prev.t) / 1000;
    if (dt > 0.5) v = geo.haversine(prev.lat, prev.lon, fix.lat, fix.lon) / dt;
    if (v > 60) v = null; // a jump in position, not driving (60 m/s is 134 mph)
  }
  if (v != null && !Number.isNaN(v)) st.speed = st.speed == null ? v : 0.6 * st.speed + 0.4 * v;
  if (fix.heading == null || Number.isNaN(fix.heading)) {
    fix.heading = prev && geo.haversine(prev.lat, prev.lon, fix.lat, fix.lon) > 15
      ? geo.bearing(prev.lat, prev.lon, fix.lat, fix.lon) : prev?.heading ?? null;
  }
  st.pos = fix;
  update();
}

// Distance ahead along the route to s, in the direction of travel.
const ahead = s => (s - st.loc.s) * st.dir;

function eta(dd, targetS) {
  if (st.speed != null && st.speed > 11) return dd / st.speed;
  return Math.abs(geo.timeAt(st.trip.route, targetS) - geo.timeAt(st.trip.route, st.loc.s));
}

function update() {
  if ($('drive').hidden) return;
  const t = st.trip;
  renderGpsPills();
  const banner = [];
  if (st.gpsError) banner.push(st.gpsError);
  if (!st.pos) {
    setBanner(banner);
    return;
  }
  const { lat, lon, acc } = st.pos;
  const loc = geo.locate(t.route, lat, lon, st.prevS);
  st.loc = loc;
  const offRoute = loc.d > OFF_ROUTE_M + Math.min(acc || 0, 1000);

  if (!offRoute) {
    st.prevS = loc.s;
    if (st.anchorS == null) st.anchorS = loc.s;
    const moved = loc.s - st.anchorS;
    if (Math.abs(moved) > DIR_STEP_M) {
      if (st.dirAuto) st.dir = Math.sign(moved);
      st.anchorS = loc.s;
    }
  }
  renderDir();

  if (offRoute) {
    banner.push(`You are ${fmtMi(loc.d)} from the planned route. Showing the nearest saved stops in a straight line.`);
    setBanner(banner);
    renderOffRoute();
    return;
  }
  const gap = (t.gaps || []).find(g => loc.s >= g[0] - 20 * MI && loc.s <= g[1]);
  if (gap) banner.push(`No stop data for miles ${Math.round(gap[0] / MI)}–${Math.round(gap[1] / MI)} of the route (the download failed). Plan the trip again with signal to fill it in.`);
  const endS = st.dir > 0 ? t.route.s[t.route.s.length - 1] : 0;
  if (Math.abs(endS - loc.s) < 300) banner.push('You have reached the end of the route.');
  setBanner(banner);
  renderOnRoute();
}

function setBanner(lines) {
  const b = $('banner');
  b.hidden = !lines.length;
  b.innerHTML = lines.map(esc).join('<br>');
}

function renderGpsPills() {
  const g = $('gps');
  if (st.sim) { g.textContent = 'Demo'; g.className = 'pill on'; }
  else if (!st.pos) { g.textContent = st.gpsError ? 'No GPS' : 'GPS…'; g.className = 'pill bad'; }
  else {
    const a = st.pos.acc;
    g.textContent = a == null ? 'GPS' : a < 1000 ? `GPS ±${Math.round(a * 3.281)} ft` : `GPS ±${(a / MI).toFixed(1)} mi`;
    g.className = a != null && a > 300 ? 'pill bad' : 'pill ok';
  }
  const sp = $('speed');
  sp.textContent = st.speed == null ? '– mph' : `${Math.round(st.speed * 2.23694)} mph`;
}

function renderDir() {
  const t = st.trip;
  const to = st.dir > 0 ? t.stops[t.stops.length - 1] : t.stops[0];
  $('dirTo').textContent = to.name;
  $('btnDir').textContent = st.dirAuto ? 'Reverse' : 'Auto';
  $('dirNote').textContent = st.dirAuto
    ? 'Worked out from which way you are moving along the route.'
    : 'Set by hand. Tap Auto to follow your movement again.';
}

// Every stop ahead, with the distance to where you leave the route for it.
function stopsAhead() {
  const t = st.trip;
  const out = [];
  for (const p of t.pois) {
    const e = p.exit >= 0 ? t.exits[p.exit] : null;
    const targetS = e ? e.s : p.s;
    const dd = ahead(targetS);
    if (dd < -100 || dd > LIST_RANGE_M + 50 * MI) continue;
    const other = p.cat === 'rest' && p.fwy && p.d > 40 && p.side * st.dir < 0;
    out.push({ p, e, targetS, dd, other });
  }
  out.sort((a, b) => a.dd - b.dd || (a.p.off || a.p.d) - (b.p.off || b.p.d));
  // A rest area across the road is noise when its twin on your side is there too.
  const mine = out.filter(a => a.p.cat === 'rest' && !a.other);
  return out.filter(a => !a.other || !mine.some(m => Math.abs(m.dd - a.dd) < 1500));
}

function renderOnRoute() {
  const t = st.trip;
  $('chips').hidden = false;
  $('strip').toggleAttribute('hidden', false);
  // Next exit
  let next = null, then = null;
  for (const e of t.exits) {
    const dd = ahead(e.s);
    if (dd <= 30) continue;
    if (!next || dd < next.dd) { then = next; next = { e, dd }; }
    else if (!then || dd < then.dd) then = { e, dd };
  }
  const all = stopsAhead();
  renderChips(all);
  renderStrip(all, t);

  // Off the freeways (no exit within 10 mi) the panel shows the next stop instead.
  const stop = (!next || next.dd > HERO_EXIT_M) &&
    (all.find(a => a.dd > 30 && st.prefs[a.p.cat] && !a.other) || all.find(a => a.dd > 30 && !a.other));
  if (next && !stop) {
    setText($('heroLabel'), 'Next exit');
    $('exitDist').innerHTML = fmtDistHtml(next.dd);
    setText($('exitName'), exitTitle(next.e));
    setText($('exitThen'), then ? `then ${exitTitle(then.e)} in ${fmtMi(then.dd)}` : `about ${fmtDur(eta(next.dd, next.e.s))}`);
  } else if (stop) {
    setText($('heroLabel'), `Next stop · ${CAT_LABEL[stop.p.cat]}`);
    $('exitDist').innerHTML = fmtDistHtml(stop.dd);
    setText($('exitName'), `${ICON[stop.p.cat]} ${stop.p.name}`);
    setText($('exitThen'), next ? `No freeway exits for ${fmtMi(next.dd)}` : 'No more freeway exits on the route');
  } else {
    setText($('heroLabel'), 'Next exit');
    $('exitDist').textContent = '–';
    setText($('exitName'), 'No more exits on the route');
    setText($('exitThen'), '');
  }

  // Group by exit (or by the stop itself for rest areas and stops right on the route).
  const groups = new Map();
  for (const a of all) {
    if (!st.prefs[a.p.cat]) continue;
    const key = a.e ? 'x' + a.p.exit : 'p' + a.p.id;
    let g = groups.get(key);
    if (!g) {
      if (groups.size >= LIST_GROUPS || a.dd > LIST_RANGE_M) continue;
      g = { key, e: a.e, dd: a.dd, targetS: a.targetS, items: [] };
      groups.set(key, g);
    }
    g.items.push(a);
  }
  renderGroups([...groups.values()], false);
}

function renderChips(all) {
  const html = [];
  for (const cat of ['fuel', 'rest', 'food']) {
    let first = all.find(a => a.p.cat === cat && a.dd > 0 && !a.other);
    const any = all.find(a => a.p.cat === cat && a.dd > 0);
    let note = '';
    let far = false;
    if (cat === 'fuel' && first) {
      const after = all.find(a => a.p.cat === 'fuel' && a.dd > first.dd + 1.5 * MI);
      const gapM = after ? after.dd - first.dd : null;
      if (gapM == null) note = 'last on the route';
      else if (gapM > LONG_GAP_MI * MI) { note = `then none for ${Math.round(gapM / MI)} mi`; far = true; }
    }
    if (cat === 'rest' && !first && any) { first = any; note = 'other side?'; }
    if (first && first.dd > LONG_GAP_MI * MI && cat === 'fuel') far = true;
    html.push(`<div class="chip ${cat}${far ? ' far' : ''}"><div class="k">${ICON[cat]} ${CAT_LABEL[cat]}</div>
      <div class="v">${first ? esc(fmtMi(first.dd, { now: true })) : '–'}</div>
      ${note ? `<div class="note">${esc(note)}</div>` : ''}</div>`);
  }
  const s = html.join('');
  const box = $('chips');
  if (box.dataset.h !== s) { box.innerHTML = s; box.dataset.h = s; }
}

function renderStrip(all, t) {
  const W = 360, x0 = 10, x1 = W - 10;
  const k = (x1 - x0) / STRIP_M;
  const parts = [`<line x1="${x0}" y1="38" x2="${x1}" y2="38" stroke="#3a4754" stroke-width="2"/>`];
  for (let mi = 10; mi <= 50; mi += 10) {
    const x = x0 + mi * MI * k;
    parts.push(`<line x1="${x}" y1="34" x2="${x}" y2="42" stroke="#3a4754"/><text x="${x}" y="58" text-anchor="middle">${mi} mi</text>`);
  }
  for (const e of t.exits) {
    const dd = ahead(e.s);
    if (dd < 0 || dd > STRIP_M) continue;
    const x = (x0 + dd * k).toFixed(1);
    parts.push(`<line x1="${x}" y1="32" x2="${x}" y2="44" stroke="#8796a5" stroke-width="1"/>`);
  }
  const Y = { rest: 14, fuel: 24, food: 50 };
  const C = { rest: '#5fd38a', fuel: '#ffb340', food: '#c18cff' };
  for (const a of all) {
    if (a.dd < 0 || a.dd > STRIP_M || !st.prefs[a.p.cat]) continue;
    const x = (x0 + a.dd * k).toFixed(1);
    parts.push(`<circle cx="${x}" cy="${Y[a.p.cat]}" r="${a.p.cat === 'rest' ? 6 : 4.5}" fill="${C[a.p.cat]}"${a.other ? ' fill-opacity="0.4"' : ''}/>`);
  }
  parts.push(`<path d="M${x0 - 6},31 L${x0 + 7},38 L${x0 - 6},45 Z" fill="#4fb3ff"/>`);
  const s = parts.join('');
  const svg = $('strip');
  if (svg.dataset.h !== s) { svg.innerHTML = s; svg.dataset.h = s; }
}

function renderOffRoute() {
  $('exitDist').textContent = '–';
  setText($('heroLabel'), 'Next exit');
  setText($('exitName'), 'Off the planned route');
  setText($('exitThen'), '');
  $('chips').hidden = true;
  $('strip').toggleAttribute('hidden', true); // an SVG element has no .hidden property
  const { lat, lon, heading } = st.pos;
  const near = st.trip.pois
    .filter(p => st.prefs[p.cat])
    .map(p => ({ p, d: geo.haversine(lat, lon, p.lat, p.lon), b: geo.bearing(lat, lon, p.lat, p.lon) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 10);
  const groups = near.map(n => ({ key: 'n' + n.p.id, e: null, dd: n.d, near: n, items: [{ p: n.p, e: null, dd: n.d }] }));
  renderGroups(groups, true, heading);
}

function setText(el, s) { if (el.textContent !== s) el.textContent = s; }

// The list is updated in place (not rebuilt every fix) so a tap on a row is
// never lost to a re-render while the car moves.
function renderGroups(groups, straight, heading) {
  const list = $('list');
  const seen = new Set();
  let prev = null;
  for (const g of groups) {
    let el = st.groupEls.get(g.key);
    if (!el) {
      el = document.createElement('div');
      el.className = 'group';
      el.innerHTML = '<div class="gHead"><div class="gTitle"></div><div class="gDist"></div></div><div class="gBody"></div>';
      st.groupEls.set(g.key, el);
    }
    const open = st.expanded.has(g.key);
    const sk = g.items.map(a => a.p.id + (a.other ? '!' : '')).join(',') + (open ? '+' : '');
    if (el.dataset.sk !== sk) { fillGroup(el, g, open, straight); el.dataset.sk = sk; }
    // Header
    const first = g.items[0];
    let title;
    if (straight) title = first.p.cat === 'rest' && first.p.big ? 'Travel plaza' : CAT_LABEL[first.p.cat];
    else if (g.e) title = exitTitle(g.e);
    else if (first.p.cat === 'rest') title = first.p.big ? 'Travel plaza' : 'Rest area';
    else title = first.p.d < 150 ? 'On the route' : 'Just off the route';
    setText(el.querySelector('.gTitle'), title);
    let dist;
    if (straight) {
      const rel = heading == null ? g.near.b : g.near.b - heading;
      dist = `${compass(rel)} ${fmtMi(g.dd)}`;
    } else {
      dist = `${g.dd < 160 ? 'Now' : fmtMi(g.dd)}<small>${g.dd < 160 ? '' : fmtDur(eta(g.dd, g.targetS))}</small>`;
    }
    const d = el.querySelector('.gDist');
    if (d.dataset.h !== dist) { d.innerHTML = dist; d.dataset.h = dist; }
    const want = prev ? prev.nextSibling : list.firstChild;
    if (el !== want) list.insertBefore(el, want);
    prev = el;
    seen.add(g.key);
  }
  for (const [k, el] of st.groupEls) if (!seen.has(k)) { el.remove(); st.groupEls.delete(k); }
  let empty = list.querySelector('.empty');
  if (!groups.length) {
    if (!empty) { empty = document.createElement('div'); empty.className = 'empty'; list.append(empty); }
    const on = ['fuel', 'rest', 'food'].filter(c => st.prefs[c]);
    empty.textContent = on.length ? 'Nothing more of these ahead on the route.' : 'Turn on Gas, Rest or Food above.';
  } else if (empty) empty.remove();
}

function fillGroup(el, g, open, straight) {
  const body = el.querySelector('.gBody');
  const shown = open ? g.items : g.items.slice(0, 4);
  body.innerHTML = shown.map(a => stopRow(a, straight)).join('') +
    (g.items.length > 4 ? `<button class="more" data-key="${esc(g.key)}">${open ? 'Show fewer' : `+ ${g.items.length - 4} more here`}</button>` : '');
}

function stopRow(a, straight) {
  const p = a.p;
  const badges = [];
  if (p.h24) badges.push('<span class="badge good">24h</span>');
  if (p.big && p.cat === 'fuel') badges.push('<span class="badge">truck stop</span>');
  if (p.baby) badges.push('<span class="badge good">changing table</span>');
  if (p.noWC) badges.push('<span class="badge warn">no restroom</span>');
  if (a.other) badges.push('<span class="badge warn">may be other direction</span>');
  let sub;
  if (straight) sub = p.brand || '';
  else if (a.e) sub = `${fmtMi(p.off)} from the exit`;
  else if (p.cat === 'rest') sub = a.other ? 'Across the road from you' : 'Beside the road';
  else sub = p.d < 150 ? 'On the route' : `${fmtMi(p.d)} off the route`;
  if (p.brand && !straight) sub += ` · ${p.brand}`;
  return `<a class="stop${a.other ? ' dim' : ''}" href="${data.mapsUrl(p.lat, p.lon)}" target="_blank" rel="noopener">
    <span class="ic">${ICON[p.cat]}</span>
    <span class="nm"><b>${esc(p.name)}</b>${badges.join('')}<div class="sub">${esc(sub)}</div></span>
    <span class="go">Go ›</span></a>`;
}

function renderFilters() {
  const f = $('filters');
  f.innerHTML = '';
  for (const cat of ['fuel', 'rest', 'food']) {
    const b = document.createElement('button');
    b.className = st.prefs[cat] ? 'on' : '';
    b.textContent = `${ICON[cat]} ${CAT_LABEL[cat]}`;
    b.setAttribute('aria-pressed', st.prefs[cat]);
    b.addEventListener('click', () => {
      st.prefs[cat] = !st.prefs[cat];
      data.savePrefs(st.prefs);
      renderFilters();
      update();
    });
    f.append(b);
  }
}

// ---------------------------------------------------------------- stops near me (live)

async function aroundSearch(box, btn) {
  btn.disabled = true;
  box.innerHTML = '<div class="muted">Finding your location…</div>';
  try {
    const here = st.pos && !st.sim ? st.pos : await new Promise((res, rej) =>
      navigator.geolocation.getCurrentPosition(
        p => res({ lat: p.coords.latitude, lon: p.coords.longitude, heading: p.coords.heading }),
        e => rej(new Error(e.code === 1 ? 'Location permission is off.' : 'No GPS fix.')),
        { enableHighAccuracy: true, timeout: 20000, maximumAge: 10000 }));
    box.innerHTML = '<div class="muted">Searching OpenStreetMap…</div>';
    const { elements: els } = await data.overpass(data.aroundQuery(here.lat, here.lon, 16000),
      text => { box.innerHTML = `<div class="muted">Searching OpenStreetMap… ${esc(text)}</div>`; });
    const near = els.map(data.poiFromElement).filter(Boolean)
      .map(p => ({ p, d: geo.haversine(here.lat, here.lon, p.lat, p.lon), b: geo.bearing(here.lat, here.lon, p.lat, p.lon) }))
      .filter(n => n.d <= 16000) // the query is a box; keep the circle
      .sort((a, b) => a.d - b.d);
    const cats = ['fuel', 'rest', 'food'];
    let rows = [];
    for (const c of cats) rows.push(...near.filter(n => n.p.cat === c).slice(0, c === 'food' ? 4 : 6));
    rows.sort((a, b) => a.d - b.d);
    if (!rows.length) { box.innerHTML = '<div class="muted">Nothing within 10 miles.</div>'; return; }
    const h = here.heading;
    box.innerHTML = '<div class="muted small">Straight-line distance; arrows are relative to your heading when known, else to north.</div>' +
      rows.map(n => {
        const rel = h == null || Number.isNaN(h) ? n.b : n.b - h;
        return stopRow({ p: n.p, e: null }, true).replace('<span class="go">Go ›</span>',
          `<span class="go">${compass(rel)} ${fmtMi(n.d)}</span>`);
      }).join('');
  } catch (e) {
    box.innerHTML = `<div class="muted">${esc(e.message)} Needs signal.</div>`;
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------- screen wake lock

async function setWake(on) {
  st.wantWake = on;
  if (!('wakeLock' in navigator)) return;
  if (on && !st.wake) {
    try {
      st.wake = await navigator.wakeLock.request('screen');
      st.wake.addEventListener('release', () => { st.wake = null; renderWake(); });
    } catch { st.wake = null; }
  } else if (!on && st.wake) {
    await st.wake.release().catch(() => {});
    st.wake = null;
  }
  renderWake();
}
function renderWake() {
  const b = $('btnWake');
  b.textContent = st.wake ? 'Screen on' : 'Screen';
  b.className = 'pill ghost' + (st.wake ? ' on' : '');
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && st.wantWake && !st.wake) setWake(true);
});

// ---------------------------------------------------------------- demo drive

function startSim() {
  const R = st.trip.route;
  st.sim = { s: 0, playing: true, rate: +$('simRate').value, rev: $('simRev').checked, timer: null, lastT: performance.now() };
  if (st.sim.rev) st.sim.s = R.s[R.s.length - 1];
  $('simPlay').textContent = 'Pause';
  st.sim.timer = setInterval(simTick, 250);
  simEmit();
}
function stopSim() {
  if (st.sim) clearInterval(st.sim.timer);
  st.sim = null;
}
function simSpeedAt(s) {
  const R = st.trip.route;
  const a = Math.max(0, s - 500), b = Math.min(R.s[R.s.length - 1], s + 500);
  const dt = geo.timeAt(R, b) - geo.timeAt(R, a);
  const v = dt > 0 ? (b - a) / dt : 29;
  return Math.max(4, Math.min(36, v)); // 9–80 mph
}
function simTick() {
  const sim = st.sim;
  const now = performance.now();
  const dt = (now - sim.lastT) / 1000;
  sim.lastT = now;
  if (!sim.playing) return;
  const R = st.trip.route;
  const end = R.s[R.s.length - 1];
  sim.s += (sim.rev ? -1 : 1) * simSpeedAt(sim.s) * dt * sim.rate;
  if (sim.s <= 0 || sim.s >= end) { sim.s = Math.max(0, Math.min(end, sim.s)); sim.playing = false; $('simPlay').textContent = 'Play'; }
  simEmit();
}
function simEmit() {
  const sim = st.sim, R = st.trip.route;
  const p = geo.pointAt(R, sim.s);
  const end = R.s[R.s.length - 1];
  $('simPos').value = Math.round(1000 * sim.s / end);
  $('simInfo').textContent = `Mile ${Math.round(sim.s / MI)} of ${Math.round(end / MI)}`;
  onFix({
    lat: p.lat, lon: p.lon, acc: 5, speed: sim.playing ? simSpeedAt(sim.s) : 0,
    heading: sim.rev ? (p.heading + 180) % 360 : p.heading, t: Date.now(),
  });
}

// ---------------------------------------------------------------- wiring

function wire() {
  $('btnAddStop').addEventListener('click', () => {
    st.stops.splice(st.stops.length - 1, 0, { name: '' });
    data.saveStops(st.stops);
    renderStops();
    $('stops').children[st.stops.length - 2].querySelector('input').focus();
  });
  $('btnHere').addEventListener('click', () => {
    const b = $('btnHere');
    b.disabled = true; b.textContent = 'Locating…';
    navigator.geolocation.getCurrentPosition(p => {
      st.stops[0] = { name: 'My location', lat: +p.coords.latitude.toFixed(5), lon: +p.coords.longitude.toFixed(5) };
      data.saveStops(st.stops); renderStops();
      b.disabled = false; b.textContent = 'Start from my location';
    }, () => { b.disabled = false; b.textContent = 'Location unavailable'; },
    { enableHighAccuracy: true, timeout: 20000 });
  });
  $('btnPlan').addEventListener('click', plan);
  $('btnDrive').addEventListener('click', () => startDrive(false));
  $('btnDemo').addEventListener('click', () => startDrive(true));
  $('btnDelete').addEventListener('click', () => {
    if (!confirm('Delete the saved trip from this phone?')) return;
    data.deleteTrip(); st.trip = null; renderTripCard();
  });
  $('btnTrip').addEventListener('click', stopDrive);
  $('btnWake').addEventListener('click', () => setWake(!st.wake));
  $('btnDir').addEventListener('click', () => {
    if (st.dirAuto) { st.dirAuto = false; st.dir = -st.dir; }
    else { st.dirAuto = true; st.anchorS = st.loc ? st.loc.s : null; }
    update();
  });
  $('list').addEventListener('click', e => {
    const m = e.target.closest('.more');
    if (!m) return;
    const k = m.dataset.key;
    if (st.expanded.has(k)) st.expanded.delete(k); else st.expanded.add(k);
    update();
  });
  $('btnAround').addEventListener('click', () => aroundSearch($('aroundList'), $('btnAround')));
  $('btnAroundSetup').addEventListener('click', () => aroundSearch($('aroundSetupList'), $('btnAroundSetup')));

  $('simPlay').addEventListener('click', () => {
    const sim = st.sim; if (!sim) return;
    sim.playing = !sim.playing; sim.lastT = performance.now();
    $('simPlay').textContent = sim.playing ? 'Pause' : 'Play';
  });
  $('simRate').addEventListener('change', () => { if (st.sim) st.sim.rate = +$('simRate').value; });
  $('simRev').addEventListener('change', () => { if (st.sim) st.sim.rev = $('simRev').checked; });
  $('simPos').addEventListener('input', () => {
    const sim = st.sim; if (!sim) return;
    const R = st.trip.route;
    sim.s = +$('simPos').value / 1000 * R.s[R.s.length - 1];
    st.prevS = null; st.anchorS = null;
    simEmit();
  });
}

function init() {
  $('version').textContent = `v${VERSION}`;
  $('titleVer').textContent = `v${VERSION}`;
  renderStops();
  renderQuick();
  renderTripCard();
  wire();
  const params = new URLSearchParams(location.search);
  if (st.trip && params.has('demo')) startDrive(true);
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    // When a new version's service worker takes over, reload once so the new
    // files are in use straight away, unless driving or planning.
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded || planning || $('setup').hidden) return;
      reloaded = true;
      location.reload();
    });
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

init();
