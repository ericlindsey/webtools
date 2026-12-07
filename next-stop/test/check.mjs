// Browser check: serves the app, stands in for the network services (OSRM from
// a saved real route, Overpass from fake-overpass.mjs), and drives the app in
// headless Chromium. Fails on console errors or a broken step; writes
// screenshots to test/out/.
//
//   node test/check.mjs            (from the next-stop folder)

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRoute } from '../js/geo.js';
import { fakeOverpass } from './fake-overpass.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const out = path.join(here, 'out');
fs.mkdirSync(out, { recursive: true });
const PORT = 8765;
const BASE = `http://localhost:${PORT}/`;

const fixture = fs.readFileSync(path.join(here, 'fixtures/route-abq-phx-la.json'), 'utf8');
const fx = JSON.parse(fixture);
const route = buildRoute(fx.routes[0].geometry.coordinates, fx.routes[0].legs[0].annotation.duration);

let failures = 0;
function check(ok, msg) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`);
  if (!ok) failures++;
}

const server = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: root, stdio: 'ignore' });
await new Promise(r => setTimeout(r, 800));

const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
  permissions: ['geolocation'], geolocation: { latitude: route.lat[0], longitude: route.lon[0], accuracy: 10 },
});
const errors = [];
let overpassCalls = 0, stalls = 0, inFlight = 0, maxInFlight = 0, aroundQueries = 0;
const hostCalls = {};
// How the stand-in servers behave. 'normal' is what the owner's phone saw:
// overpass-api.de always answers 502; lz4.overpass-api.de answers with
// Overpass's own error page for a database that is not running (as
// private.coffee and kumi.systems did); private.coffee turns the first request
// away (429); z.overpass-api.de stalls on its first.  'outage': after two
// good answers, every server answers 502.  'pages': every server sends a page.
const DB_DOWN_PAGE = fs.readFileSync(new URL('./fixtures/osm3s-db-down.html', import.meta.url), 'utf8');
const BOT_PAGE = '<!doctype html><html><head><title>Making sure you&#39;re not a bot!</title></head><body>Checking…</body></html>';
let mode = 'normal', goodAnswers = 0;

await ctx.route('https://router.project-osrm.org/**', r => r.fulfill({ status: 200, contentType: 'application/json', body: fixture }));
await ctx.route(/overpass/, async r => {
  overpassCalls++;
  const host = new URL(r.request().url()).hostname.replace(/^overpass\./, '');
  const n = hostCalls[host] = (hostCalls[host] || 0) + 1;
  const fail = status => r.fulfill({ status, body: 'busy' }).catch(() => {});
  const sendPage = () => r.fulfill({ status: 200, contentType: 'text/html', body: BOT_PAGE }).catch(() => {});
  if (mode === 'pages') return sendPage();
  if (host === 'overpass-api.de') return fail(502);
  if (host === 'lz4.overpass-api.de') return r.fulfill({ status: 200, contentType: 'text/html', body: DB_DOWN_PAGE }).catch(() => {});
  if (mode === 'outage' && goodAnswers >= 2) return fail(502);
  if (mode === 'normal' && host === 'private.coffee' && n === 1) return fail(429);
  if (mode === 'normal' && host === 'z.overpass-api.de' && n === 1) {
    // Longer than the hedge delay: another server should be asked too and win.
    stalls++;
    await new Promise(res => setTimeout(res, 2500));
    return r.fulfill({ status: 200, contentType: 'application/json', body: '{"elements":[]}' }).catch(() => {}); // cancelled by then
  }
  const body = new URLSearchParams(r.request().postData() || '').get('data') || '';
  if (/around:/.test(body)) aroundQueries++;
  inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
  await new Promise(res => setTimeout(res, 150)); // a quick server
  inFlight--;
  goodAnswers++;
  return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fakeOverpass(body, route)) });
});
await ctx.route('https://nominatim.openstreetmap.org/**', r => r.fulfill({
  status: 200, contentType: 'application/json',
  body: JSON.stringify([{ display_name: 'San Diego, San Diego County, California, United States', lat: '32.7157', lon: '-117.1611' }]),
}));
// The stops that come with the app (data/stops.json) cover the default trip,
// so until step 9 an empty stand-in is served and everything is downloaded.
const emptyBundle = r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ maxOff: 1000, lines: [], elements: [] }) });
await ctx.route('**/data/stops.json', emptyBundle);
await ctx.route('https://www.google.com/**', r => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>maps</title>' }));

const page = await ctx.newPage();
// (429, 502 and 504 are the deliberate Overpass failures above.)
page.on('console', m => { if (m.type() === 'error' && !/status of (429|502|504)/.test(m.text())) errors.push(m.text()); });
page.on('pageerror', e => errors.push(String(e)));

const st = () => page.evaluate(() => {
  const s = window.__nextStop;
  return { dir: s.dir, dirAuto: s.dirAuto, s: s.loc && s.loc.s, d: s.loc && s.loc.d, trip: !!s.trip };
});

try {
  // 1. Planning screen
  await page.goto(BASE);
  await page.waitForSelector('#stops li');
  check(/^v\d+\.\d+\.\d+$/.test(await page.locator('#titleVer').innerText()), 'version beside the title: ' + await page.locator('#titleVer').innerText());
  // Short timings for the Overpass fallbacks (the same module instance the app uses).
  await page.evaluate(() => import('./js/data.js').then(m => Object.assign(m.OVERPASS_TIMING, { hedgeMs: 400, timeoutMs: 4000, restMs: 300, brokenMs: 60000, giveUpMs: 1500 })));
  await page.waitForSelector('#stops li');
  check(await page.locator('#stops li').count() === 3, 'default trip has three stops (ABQ, Phoenix, LA)');
  await page.screenshot({ path: path.join(out, '1-setup.png') });

  // Place search
  await page.locator('#btnAddStop').click();
  await page.locator('#stops li').nth(2).locator('input').fill('San Diego');
  await page.locator('#stops li').nth(2).locator('button', { hasText: 'Find' }).click();
  await page.waitForSelector('.suggest button');
  await page.locator('.suggest button').first().click();
  check(await page.locator('#stops li').nth(2).locator('input.ok').count() === 1, 'place search fills a stop');
  await page.locator('#stops li').nth(2).locator('button', { hasText: '✕' }).click();
  check(await page.locator('#stops li').count() === 3, 'stop removed');

  // 2. Plan and download
  await page.locator('#btnPlan').click();
  const seen = new Set();
  const t0 = Date.now();
  while (await page.locator('#tripCard').isHidden() && Date.now() - t0 < 60000) {
    const txt = await page.locator('#planLog').innerText();
    if (/done · \d+ s/.test(txt)) seen.add('count');
    if (/waiting on [a-z.-]+ and [a-z.-]+/.test(txt)) seen.add('hedge');
    if (/Server problems:[^]*lz4\.overpass-api\.de is down \(its database is not running\): “runtime error: open64/.test(txt)) seen.add('page');
    if (/expected pattern/.test(txt)) seen.add('safari');
    await page.waitForTimeout(50);
  }
  check(seen.has('count'), 'progress shows parts done and seconds');
  check(seen.has('hedge') && stalls === 1, 'a stalled server gets a second server asked in parallel');
  check(seen.has('page') && !seen.has('safari'), 'progress names the server whose database is down, and quotes its error');
  check(await page.locator('#btnRetry').count() === 0, 'no missing parts, with overpass-api.de down, lz4 down and private.coffee busy once');
  check((hostCalls['lz4.overpass-api.de'] || 0) <= 2, `lz4.overpass-api.de (down) tried only ${hostCalls['lz4.overpass-api.de'] || 0} times`);
  check((hostCalls['overpass-api.de'] || 0) <= 3, `overpass-api.de (always 502) tried only ${hostCalls['overpass-api.de'] || 0} times`);
  const ranking = await page.evaluate(() => import('./js/data.js').then(m => m.serverHealth().map(h => h.host)));
  check(ranking[0] !== 'overpass-api.de', 'servers ranked by how they did: ' + ranking.join(', '));
  const planLog = await page.locator('#planLog').innerText();
  check(/Downloaded in \d+ s \(\d+ parts, from .*×/.test(planLog), 'finish message: ' + planLog.split('\n').at(-1));
  check(Date.now() - t0 < 10000, `planned in ${((Date.now() - t0) / 1000).toFixed(1)} s despite the stall`);
  const summary = await page.locator('#tripSummary').innerText();
  console.log('     ' + summary.replace(/\n/g, '\n     '));
  check(/79[12] mi/.test(summary), 'trip length about 792 mi');
  check(overpassCalls >= 10 && overpassCalls <= 16, `Overpass: ${overpassCalls} calls (${JSON.stringify(hostCalls)})`);
  check(maxInFlight === 2, `two downloads at a time (max ${maxInFlight})`);
  check(aroundQueries === 0, 'no around-a-line queries');
  const saved = await page.evaluate(() => localStorage.getItem('nextstop.trip.v1').length);
  check(saved < 1_000_000, `saved trip is ${(saved / 1024).toFixed(0)} KB`);
  await page.screenshot({ path: path.join(out, '2-planned.png') });

  // 2b. An outage part way through: the trip is saved with gaps, then the missing parts download.
  const fullSummary = summary.split('\n').at(-1);
  mode = 'outage'; goodAnswers = 0;
  await page.locator('#btnPlan').click();
  await page.waitForSelector('#btnRetry', { timeout: 60000 });
  const gapText = await page.locator('#tripSummary .banner').innerText();
  check(/download failed for miles \d+–\d+/.test(gapText) && /Server problems: .*[a-z.-]+ answered 502/.test(gapText), 'outage: gaps and each server\'s problem shown');
  await page.locator('#tripCard').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(out, '2b-gaps.png') });
  const gappy = await page.evaluate(() => window.__nextStop.trip.counts.fuel);
  mode = 'normal'; hostCalls['private.coffee'] = hostCalls['z.overpass-api.de'] = 99; // past the scripted 429 and stall
  await page.locator('#btnRetry').click();
  await page.waitForFunction(() => !document.querySelector('#btnRetry'), null, { timeout: 60000 });
  const restored = (await page.locator('#tripSummary').innerText()).split('\n').at(-1);
  check(restored === fullSummary, `missing parts downloaded: ${gappy} gas stations back to "${restored}"`);
  check(/All parts downloaded: tried \d+ missing parts in \d+ s/.test(await page.locator('#planLog').innerText()), 'retry message: ' + await page.locator('#planLog').innerText());

  // 3. Demo drive, forward, paused part way along I-40
  await page.locator('#btnDemo').click();
  await page.waitForSelector('#drive:not([hidden])');
  await page.locator('#simPlay').click(); // pause
  await page.locator('#simPos').fill('150'); // mile 119, on I-40
  await page.waitForTimeout(300);
  await page.locator('#simPlay').click(); // play a moment so direction is known
  await page.waitForTimeout(1500);
  await page.locator('#simPlay').click();
  let s = await st();
  check(s.dir === 1, 'demo forward: heading to Los Angeles');
  check(/Exit \d+/.test(await page.locator('#exitName').innerText()), 'next exit shown: ' + await page.locator('#exitName').innerText());
  check(/mi|Now/.test(await page.locator('#exitDist').innerText()), 'next exit distance: ' + (await page.locator('#exitDist').innerText()).replace('\n', ' '));
  const groups = await page.locator('#list .group').count();
  check(groups >= 4, `${groups} upcoming groups listed`);
  const hrefs = await page.locator('#list a.stop').evaluateAll(as => as.map(a => a.getAttribute('href')));
  const queries = hrefs.map(h => /^https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=([^&]+)$/.exec(h)).map(m => m && decodeURIComponent(m[1]));
  check(queries.length && queries.every(q => q && (/^[^,]+, \d+ Fake Rd \d+, Faketown, AZ$/.test(q) || /^-?\d+\.\d+,-?\d+\.\d+$/.test(q))),
    'stops link to their Google Maps page by name and address, or a pin when they have neither: ' + queries.slice(0, 3).join(' | '));
  check(queries.some(q => /Faketown/.test(q)) && queries.some(q => /^-?\d/.test(q)), 'both kinds of link seen');
  const chips = await page.locator('#chips').innerText();
  check(/Gas\s+[\d.]+ mi/.test(chips) && /Rest area\s+[\d.]+ mi/.test(chips), 'chips: ' + chips.replace(/\n/g, ' '));
  // List distances increase down the page
  const dists = await page.locator('#list .gDist').evaluateAll(els => els.map(e => parseFloat(e.firstChild.textContent)));
  check(dists.every((d, i) => i === 0 || d >= dists[i - 1]), 'list in order of distance: ' + dists.join(', '));
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(out, '3-drive.png') });
  await page.screenshot({ path: path.join(out, '3-drive-full.png'), fullPage: true });

  // The Payson stretch (AZ-260, mile ~317): no exits, so the panel shows the next stop
  await page.locator('#simPos').fill('400');
  await page.locator('#simPlay').click();
  await page.waitForTimeout(1200);
  await page.locator('#simPlay').click();
  const label = await page.locator('#heroLabel').innerText();
  check(/^Next stop/i.test(label), 'two-lane highway: panel shows ' + label);
  check(/No freeway exits for \d+ mi/.test(await page.locator('#exitThen').innerText()), 'then: ' + await page.locator('#exitThen').innerText());
  const subs = (await page.locator('#list .stop .sub').allInnerTexts()).join(' | ');
  check(/On the route|off the route/.test(subs) && !/from the exit/.test(subs.split(' | ')[0]), 'stations on the highway: ' + subs.slice(0, 80));
  check(!(await page.locator('#list').innerText()).includes('may be other direction'), 'rest area on the left not flagged on a two-lane road');
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(out, '3b-payson.png') });
  await page.locator('#simPos').fill('150');
  await page.locator('#simPlay').click();
  await page.waitForTimeout(1200);
  await page.locator('#simPlay').click();

  // Filters: food on, gas off
  await page.locator('#filters button', { hasText: 'Food' }).click();
  await page.locator('#filters button', { hasText: 'Gas' }).click();
  await page.waitForTimeout(200);
  const icons = await page.locator('#list .stop .ic').allInnerTexts();
  check(!icons.includes('⛽') && icons.includes('🍔'), 'filters: no gas, food shown');
  await page.locator('#filters button', { hasText: 'Food' }).click();
  await page.locator('#filters button', { hasText: 'Gas' }).click();

  // 4. Return trip
  await page.locator('#simRev').check();
  await page.locator('#simPlay').click();
  await page.waitForTimeout(1500);
  await page.locator('#simPlay').click();
  s = await st();
  check(s.dir === -1, 'return trip detected from movement');
  check((await page.locator('#dirTo').innerText()).startsWith('Albuquerque'), 'heading to Albuquerque');
  const rdists = await page.locator('#list .gDist').evaluateAll(els => els.map(e => parseFloat(e.firstChild.textContent)));
  check(rdists.length >= 4 && rdists.every((d, i) => i === 0 || d >= rdists[i - 1]), 'return list in order: ' + rdists.join(', '));
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(out, '4-return.png') });

  // Tap a stop: opens Google Maps in a new tab
  const [popup] = await Promise.all([ctx.waitForEvent('page'), page.locator('#list a.stop').first().click()]);
  check(popup.url().startsWith('https://www.google.com/maps/search/?api=1&query='), 'tap opens ' + popup.url().slice(0, 70) + '…');
  await popup.close();

  // 5. Real GPS (emulated): drive a few hundred metres forward near Phoenix (I-10 west)
  await page.locator('#btnTrip').click();
  await page.locator('#btnDrive').click();
  const base = route.s.at(-1) * 0.58;
  const ptAt = sv => page.evaluate(([sv]) => import('./js/geo.js').then(g => g.pointAt(window.__nextStop.trip.route, sv)), [sv]);
  for (let k = 0; k < 8; k++) {
    const p = await ptAt(base + k * 120);
    await ctx.setGeolocation({ latitude: p.lat, longitude: p.lon, accuracy: 8 });
    await page.waitForTimeout(250);
  }
  s = await st();
  check(Math.abs(s.s - (base + 7 * 120)) < 30 && s.dir === 1, `GPS placed on route at mile ${(s.s / 1609.344).toFixed(1)}, forward`);
  check(/GPS ±\d+ ft/.test(await page.locator('#gps').innerText()), 'GPS pill: ' + await page.locator('#gps').innerText());
  await page.screenshot({ path: path.join(out, '5-gps.png') });

  // Off route: 10 km north of the route
  const p = await ptAt(base);
  await ctx.setGeolocation({ latitude: p.lat + 0.09, longitude: p.lon, accuracy: 8 });
  await page.waitForTimeout(500);
  const banner = await page.locator('#banner').innerText();
  check(/from the planned route/.test(banner), 'off-route banner: ' + banner.slice(0, 60));
  check(await page.locator('#list .group').count() > 0, 'off route: nearest stops listed');
  await page.screenshot({ path: path.join(out, '6-offroute.png') });

  // Stops near me (live search)
  await page.locator('#btnAround').click();
  await page.waitForSelector('#aroundList a.stop');
  check(await page.locator('#aroundList a.stop').count() === 4, 'stops near me listed');

  // 6. Offline: reload with no network; the service worker serves the app and the trip is still there
  await page.locator('#btnTrip').click();
  await page.waitForTimeout(1500); // let the service worker finish caching
  await ctx.setOffline(true);
  await page.reload();
  await page.waitForSelector('#tripCard:not([hidden])', { timeout: 10000 });
  check(true, 'reloads offline with the trip');
  await ctx.setOffline(false);

  // 7. A new version is published: the open page switches to it by itself.
  const swPath = path.join(root, 'sw.js');
  const swOrig = fs.readFileSync(swPath, 'utf8');
  try {
    await page.evaluate(() => { window.__oldPage = true; });
    fs.writeFileSync(swPath, swOrig.replace(/const CACHE = 'next-stop-[^']+'/, "const CACHE = 'next-stop-test-update'"));
    await page.evaluate(() => navigator.serviceWorker.getRegistration().then(r => r.update()));
    await page.waitForFunction(() => !window.__oldPage, null, { timeout: 15000 });
    await page.waitForSelector('#tripCard:not([hidden])');
    const caches = await page.evaluate(() => caches.keys());
    check(caches.includes('next-stop-test-update') && caches.length === 1, 'new version installed and page reloaded onto it: ' + caches.join(', '));
  } finally {
    fs.writeFileSync(swPath, swOrig);
  }

  // 8. Every server sends a web page: planning stops at once and says so (the reload above reset the timings).
  await page.evaluate(() => import('./js/data.js').then(m => Object.assign(m.OVERPASS_TIMING, { hedgeMs: 400, timeoutMs: 4000, restMs: 300, brokenMs: 60000, giveUpMs: 20000 })));
  mode = 'pages';
  const t8 = Date.now();
  await page.locator('#btnPlan').click();
  await page.waitForSelector('#planLog.err', { timeout: 30000 });
  const failText = await page.locator('#planLog').innerText();
  check(/sent a web page, not map data/.test(failText) && !/expected pattern/.test(failText) && Date.now() - t8 < 8000,
    `all servers sending pages: fails in ${((Date.now() - t8) / 1000).toFixed(1)} s, not after the 20 s wait: ${failText.replace(/\n/g, ' / ')}`);
  await page.screenshot({ path: path.join(out, '8-pages.png') });
  const before = overpassCalls;
  await page.locator('#btnPlan').click();
  await page.waitForFunction(() => !document.querySelector('#planLog.err'), null, { timeout: 5000 });
  await page.waitForSelector('#planLog.err', { timeout: 30000 });
  check(overpassCalls - before >= 5, `planning again asks every server afresh (${overpassCalls - before} calls)`);

  // 9. With the real data/stops.json, the default trip plans while every server is down, asking none of them.
  await ctx.unroute('**/data/stops.json', emptyBundle);
  await page.reload(); // a fresh copy of the module, which has kept the empty stand-in
  await page.waitForSelector('#stops li');
  const calls9 = overpassCalls, t9 = Date.now();
  await page.locator('#btnPlan').click();
  await page.waitForFunction(() => /came with the app/.test(document.querySelector('#planLog').textContent), null, { timeout: 30000 });
  const log9 = await page.locator('#planLog').innerText();
  const sum9 = (await page.locator('#tripSummary').innerText()).split('\n').at(-1);
  const n9 = sum9.match(/(\d+) gas stations · (\d+) rest areas · (\d+) exits/);
  check(overpassCalls === calls9 && /Stops for the whole route came with the app \(OpenStreetMap of Dec 7, 2026\)/.test(log9),
    `bundled stops: planned in ${((Date.now() - t9) / 1000).toFixed(1)} s with no Overpass call: ${log9}`);
  check(n9 && +n9[1] > 150 && +n9[2] > 15 && +n9[3] > 150 && await page.locator('#btnRetry').count() === 0, 'bundled stops: real counts, no gaps: ' + sum9);
  await page.locator('#tripCard').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(out, '9-bundled.png') });
  // Demo drive on the real stops, just west of Holbrook on I-40 (screenshot to look at).
  await page.locator('#btnDemo').click();
  await page.waitForSelector('#drive:not([hidden])');
  await page.locator('#simPlay').click(); // pause
  await page.locator('#simPos').fill('285');
  await page.locator('#simPlay').click();
  await page.waitForTimeout(1500);
  await page.locator('#simPlay').click();
  await page.waitForTimeout(300);
  const groups9 = await page.locator('.group .gTitle').allInnerTexts();
  check(groups9.length >= 3 && !groups9.some(t => /Fake/.test(t)), 'demo drive on real stops: ' + groups9.slice(0, 4).join(' | '));
  const q9 = (await page.locator('#list a.stop').evaluateAll(as => as.map(a => a.getAttribute('href'))))
    .map(h => decodeURIComponent(h.split('query=')[1]));
  check(q9.filter(q => /, Holbrook, AZ$/.test(q)).length >= 2, 'real stops link by name and address: ' + q9.slice(0, 3).join(' | '));
  await page.screenshot({ path: path.join(out, '9-bundled-drive.png') });
} catch (e) {
  check(false, 'exception: ' + e.message);
  await page.screenshot({ path: path.join(out, 'error.png') }).catch(() => {});
}

check(errors.length === 0, `console errors: ${errors.length ? errors.join(' | ') : 'none'}`);
await browser.close();
server.kill();
console.log(failures ? `\n${failures} failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
