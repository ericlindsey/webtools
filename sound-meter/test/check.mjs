// Browser check: serves the app and runs it in headless Chromium with a WAV
// file standing in for the microphone. Fails on console errors or a wrong
// reading; writes screenshots to test/out/.
//
//   node test/check.mjs            (from the sound-meter folder)
//
// 1. A 1 kHz sine at -20 dBFS: the reading must be -20 dBFS (100.0 dB with the
//    default offset of 120) in A, C and Z, Fast and Slow; the peak frequency
//    1.00 kHz; Leq the same. Calibrating against "74" must make it read 74.0,
//    and the offset must survive a reload. Pause stops the readings. Then the
//    settings, offline reload, and a refused microphone.
// 2. A demo sound (chirp, tones, noise) for screenshots, portrait and landscape.

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const out = path.join(here, 'out');
fs.mkdirSync(out, { recursive: true });
const PORT = 8766;
const BASE = `http://localhost:${PORT}/`;

let failures = 0;
function check(ok, msg) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`);
  if (!ok) failures++;
}
const near = (a, b, tol) => Number.isFinite(a) && Math.abs(a - b) <= tol;

// 16-bit mono WAV at 48 kHz.
function wav(file, seconds, fn) {
  const fs_ = 48000, n = seconds * fs_;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(fs_, 24); buf.writeUInt32LE(fs_ * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, fn(i / fs_, i)));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  fs.writeFileSync(file, buf);
}
const toneWav = path.join(out, 'tone-1k-20dbfs.wav');
wav(toneWav, 10, t => 0.1 * Math.sin(2 * Math.PI * 1000 * t));
// Demo: a rising chirp, a hum with harmonics, a whistle, bursts of noise.
const demoWav = path.join(out, 'demo.wav');
let seed = 1;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
let pink = 0;
wav(demoWav, 12, t => {
  const ph = t % 12;
  let v = 0.002 * rnd(); // room noise
  if (ph < 4) { const f0 = 200, f1 = 6000, T = 4; v += 0.08 * Math.sin(2 * Math.PI * f0 * T / Math.log(f1 / f0) * (Math.pow(f1 / f0, ph / T) - 1)); }
  for (let h = 1; h <= 6; h++) v += 0.03 / h * Math.sin(2 * Math.PI * 120 * h * t);
  if (ph > 5 && ph < 8) v += 0.05 * Math.sin(2 * Math.PI * (2500 + 300 * Math.sin(2 * Math.PI * 3 * t)) * t);
  pink = 0.97 * pink + 0.03 * rnd();
  if ((ph > 8.5 && ph < 9.5) || (ph > 10.2 && ph < 11)) v += 0.3 * rnd() * 0.5 + pink * 2;
  return v;
});

const server = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: root, stdio: 'ignore' });
await new Promise(r => setTimeout(r, 800));

async function launch(audioFile) {
  return chromium.launch({ args: [
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${audioFile}`, '--autoplay-policy=no-user-gesture-required',
  ] });
}
function watch(page, errors) {
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));
}
const S = page => page.evaluate(() => {
  const s = window.__soundMeter, m = s.state.last;
  return {
    running: s.state.running, samples: s.state.samples, offset: s.settings.offset, calibrated: s.settings.calibrated,
    fast: m && m.fast.map(s.dbfs), slow: m && m.slow.map(s.dbfs), sr: s.state.ctx?.sampleRate,
    level: document.getElementById('level').textContent, unit: document.getElementById('unit').textContent,
    leq: document.getElementById('sLeq').textContent, max: document.getElementById('sMax').textContent,
    min: document.getElementById('sMin').textContent, peak: document.getElementById('peakF').textContent,
    cal: document.getElementById('calNote').textContent, hist: s.spectro.history.length,
  };
});
const tap = (page, sel) => page.locator(sel).click();

try {
  // ---------- 1. calibrated tone ----------
  {
    const browser = await launch(toneWav);
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    const errors = [];
    watch(page, errors);
    await page.goto(BASE);
    check(await page.locator('#cover').isVisible(), 'start cover shown before measuring');
    check((await page.locator('#ver').textContent()).startsWith('v'), 'version beside the title');
    await tap(page, '#btnStart');
    await page.waitForFunction(() => window.__soundMeter.state.samples > 48000 * 4, null, { timeout: 15000 });
    let s = await S(page);
    check(s.running && !(await page.locator('#cover').isVisible()), 'measuring after Start');
    console.log(`     sample rate ${s.sr}; fast A/C/Z ${s.fast.map(v => v.toFixed(2))}; slow ${s.slow.map(v => v.toFixed(2))}`);
    check(s.fast.every(v => near(v, -20, 0.3)) && s.slow.every(v => near(v, -20, 0.3)), '1 kHz at -20 dBFS reads -20 dBFS in A, C, Z, fast and slow');
    check(near(parseFloat(s.level), 100, 0.3) && s.unit === 'dB(A)', `big number is 100.0 dB(A) with the default offset (${s.level} ${s.unit})`);
    check(near(parseFloat(s.leq), 100, 0.3) && near(parseFloat(s.max), 100, 0.5) && near(parseFloat(s.min), 100, 0.5), `Leq ${s.leq}, Min ${s.min}, Max ${s.max}`);
    check(s.peak === 'Peak 1.00 kHz', `peak frequency: ${s.peak}`);
    check(/not calibrated/.test(s.cal) && /-20\.0 dBFS/.test(s.cal.replace('−', '-')), `note under the number: ${s.cal}`);
    await tap(page, '#segWeight button[data-v="Z"]');
    await page.waitForTimeout(400);
    s = await S(page);
    check(s.unit === 'dB(Z)' && near(parseFloat(s.level), 100, 0.3), `Z weighting: ${s.level} ${s.unit}`);
    await tap(page, '#segTime button[data-v="slow"]');
    await tap(page, '#segWeight button[data-v="A"]');
    await page.screenshot({ path: path.join(out, 'tone.png') });

    // Calibrate against a reference meter reading 74.0 dB(A).
    await tap(page, '#btnSettings');
    check(await page.locator('#settings').isVisible(), 'settings open');
    const mic = await page.locator('#micInfo').textContent();
    check(/Echo cancellation: off/.test(mic) && /Auto gain: off/.test(mic) && /Noise suppression: off/.test(mic), `microphone processing reported off: ${mic}`);
    await page.locator('#refDb').fill('74');
    await tap(page, '#btnMatch');
    s = await S(page);
    check(near(s.offset, 94, 0.3), `offset after matching 74 dB: ${s.offset}`);
    check(/Offset set to/.test(await page.locator('#matchMsg').textContent()), 'match message shown');
    await page.screenshot({ path: path.join(out, 'settings.png') });
    await tap(page, '#settings button[value="close"]');
    await page.waitForTimeout(400);
    s = await S(page);
    check(near(parseFloat(s.level), 74, 0.3) && /calibrated/.test(s.cal) && !/not calibrated/.test(s.cal), `reads ${s.level} after calibrating; "${s.cal}"`);
    await tap(page, '#btnReset');
    await page.waitForTimeout(600);
    s = await S(page);
    check(near(parseFloat(s.leq), 74, 0.3), `Leq after reset: ${s.leq}`);

    // Pause stops the readings; resume restarts them.
    await tap(page, '#btnPause');
    await page.waitForTimeout(300);
    const before = (await S(page)).samples;
    await page.waitForTimeout(600);
    check((await S(page)).samples === before, 'no readings while paused');
    await tap(page, '#btnPause');
    await page.waitForTimeout(600);
    check((await S(page)).samples > before, 'readings again after resume');

    // Spectrogram settings redraw without errors.
    await tap(page, '#btnSettings');
    await tap(page, '#segScale button[data-v="linear"]');
    await tap(page, '#segSpeed button[data-v="4"]');
    await tap(page, '#btnFit');
    const span = await page.evaluate(() => window.__soundMeter.settings.ceil - window.__soundMeter.settings.floor);
    check(span >= 40 && span <= 90, `fitted colour range spans ${span} dB`);
    await tap(page, '#hiUp');
    await tap(page, '#settings button[value="close"]');
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(out, 'linear.png') });

    // Settings persist; the app loads offline from the service worker.
    await page.reload();
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 10000 });
    s = await S(page);
    check(near(s.offset, 94, 0.3) && s.calibrated, 'calibration kept after reload');
    const pressed = await page.locator('#segScale button[aria-pressed="true"]').getAttribute('data-v');
    check(pressed === 'linear', 'spectrogram setting kept after reload');
    await ctx.setOffline(true);
    await page.reload();
    check(await page.locator('#btnStart').isVisible(), 'loads offline');
    await ctx.setOffline(false);
    check(errors.length === 0, `no console errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
    await browser.close();
  }

  // ---------- refused microphone ----------
  {
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('denied', 'NotAllowedError'));
      // Settings saved by v0.1.0 on a phone that was never calibrated.
      localStorage.setItem('sound-meter-settings', JSON.stringify({ offset: 100, calibrated: null, weighting: 'C' }));
    });
    await page.goto(BASE);
    const kept = await page.evaluate(() => ({ o: window.__soundMeter.settings.offset, w: window.__soundMeter.settings.weighting }));
    check(kept.o === 120 && kept.w === 'C', `an uncalibrated phone moves to the new default offset (${kept.o}), keeping its other settings`);
    await tap(page, '#btnStart');
    await page.waitForSelector('#startError:not([hidden])');
    const msg = await page.locator('#startError').textContent();
    check(/refused/.test(msg), `refused microphone explained: ${msg}`);
    await browser.close();
  }

  // ---------- 2. demo screenshots ----------
  {
    const browser = await launch(demoWav);
    const errors = [];
    for (const [name, vp] of [['portrait', { width: 390, height: 844 }], ['landscape', { width: 844, height: 390 }]]) {
      const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      const page = await ctx.newPage();
      watch(page, errors);
      await page.goto(BASE);
      await tap(page, '#btnStart');
      await page.waitForTimeout(13000);
      const s = await S(page);
      check(s.hist > 100, `${name}: spectrogram has ${s.hist} columns`);
      await page.screenshot({ path: path.join(out, `demo-${name}.png`) });
      await ctx.close();
    }
    check(errors.length === 0, `no console errors in the demo${errors.length ? ': ' + errors.join(' | ') : ''}`);
    await browser.close();
  }
} finally {
  server.kill();
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
