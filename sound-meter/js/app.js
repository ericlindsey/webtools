// Sound Meter: microphone -> audio worklet (weighting, averaging, FFT) -> this
// page (readout, statistics, spectrogram). See CLAUDE.md.

import { weightingSections } from './weighting.js';
import { Spectrogram, cssGradient } from './spectrogram.js';

const VERSION = '0.1.1';
const FFT_SIZE = 4096;
const HOP = 1024;
// dB from dBFS to dB SPL before calibration. From an iPhone 17 against NIOSH SLM
// (see PLAN.md); other phones may differ by several dB.
const DEFAULT_OFFSET = 120;
const BAR_MIN = 20, BAR_MAX = 120; // dB on the bar
const WARMUP_S = 0.5; // statistics skip the filters' start
const OVER_LEVEL = 0.98; // a sample this close to full scale: the input may be clipping
const WI = { A: 0, C: 1, Z: 2 };

const $ = id => document.getElementById(id);
const STORE = 'sound-meter-settings';

const settings = Object.assign({
  weighting: 'A', time: 'fast', offset: DEFAULT_OFFSET, calibrated: null,
  scale: 'log', colW: 2, floor: -110, ceil: -30, rangeSet: false,
}, JSON.parse(localStorage.getItem(STORE) || '{}'));
// An uncalibrated phone follows the current default (an older one was saved).
if (!settings.calibrated) settings.offset = DEFAULT_OFFSET;
const save = () => localStorage.setItem(STORE, JSON.stringify(settings));

const state = {
  running: false, paused: false, ctx: null, stream: null, node: null,
  last: null, // latest worklet message
  samples: 0, // since start
  stats: null,
  peakHold: { db: -Infinity, at: 0 },
  overUntil: 0,
  lastText: 0,
  fitTimer: 0,
  wakeLock: null,
};

const spectro = new Spectrogram($('spec'), $('axes'));

function newStats() {
  return { n: 0, sum: [0, 0, 0], max: { fast: [0, 0, 0], slow: [0, 0, 0] },
    min: { fast: [Infinity, Infinity, Infinity], slow: [Infinity, Infinity, Infinity] } };
}

// Mean square of raw samples -> displayed dB.
const dbfs = ms => 10 * Math.log10(2 * ms + 1e-20);
const toDb = ms => dbfs(ms) + settings.offset;
const fmt = v => (Number.isFinite(v) ? v.toFixed(1) : '–');

// ---------- audio ----------

async function start() {
  $('startError').hidden = true;
  $('btnStart').disabled = true;
  try {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw Object.assign(new Error('insecure'), { name: 'Insecure' });
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    await ctx.audioWorklet.addModule('js/meter-worklet.js');
    const fs = ctx.sampleRate;
    const node = new AudioWorkletNode(ctx, 'meter', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit',
      processorOptions: { sections: { A: weightingSections('A', fs), C: weightingSections('C', fs) }, fftSize: FFT_SIZE, hop: HOP },
    });
    // Silent path to the output so every browser keeps pulling the node.
    const mute = new GainNode(ctx, { gain: 0 });
    ctx.createMediaStreamSource(stream).connect(node).connect(mute).connect(ctx.destination);
    node.port.onmessage = e => onFrame(e.data);
    if (ctx.state !== 'running') await ctx.resume();

    const track = stream.getAudioTracks()[0];
    track.addEventListener('ended', () => stop('The microphone stopped (unplugged, or taken by another app). Tap Start to measure again.'));

    Object.assign(state, { running: true, paused: false, ctx, stream, node, last: null, samples: 0, stats: newStats() });
    spectro.configure({ sampleRate: fs, fftSize: FFT_SIZE, hop: HOP });
    describeMic(track, fs);
    $('cover').hidden = true;
    $('btnPause').hidden = false;
    $('btnPause').textContent = 'Pause';
    keepAwake();
    clearTimeout(state.fitTimer);
    if (!settings.rangeSet) state.fitTimer = setTimeout(() => fitColours(false), 3000);
  } catch (err) {
    console.warn('start failed', err);
    showStartError(err);
  } finally {
    $('btnStart').disabled = false;
  }
}

function showStartError(err) {
  const msg = {
    NotAllowedError: 'Microphone access was refused. Allow the microphone for this site in the browser\'s settings, then tap Start again.',
    SecurityError: 'Microphone access was refused. Allow the microphone for this site in the browser\'s settings, then tap Start again.',
    NotFoundError: 'No microphone was found.',
    NotReadableError: 'The microphone is in use by another app, or could not be opened.',
    Insecure: 'The microphone is only available over HTTPS (or on localhost).',
  }[err.name] || `Could not start: ${err.message || err}`;
  const el = $('startError');
  el.textContent = msg;
  el.hidden = false;
}

function stop(message) {
  if (!state.running) return;
  state.stream?.getTracks().forEach(t => t.stop());
  state.ctx?.close();
  Object.assign(state, { running: false, paused: false, ctx: null, stream: null, node: null });
  $('btnPause').hidden = true;
  $('cover').hidden = false;
  if (message) { $('startError').textContent = message; $('startError').hidden = false; }
  releaseWake();
}

async function togglePause() {
  if (!state.running) return;
  if (state.paused) { await state.ctx.resume(); state.paused = false; keepAwake(); }
  else { await state.ctx.suspend(); state.paused = true; releaseWake(); }
  $('btnPause').textContent = state.paused ? 'Resume' : 'Pause';
}

function describeMic(track, fs) {
  const s = track.getSettings ? track.getSettings() : {};
  const flag = (name, label) => s[name] === undefined ? `${label}: not reported` : `${label}: ${s[name] ? 'ON' : 'off'}`;
  const on = ['echoCancellation', 'noiseSuppression', 'autoGainControl'].filter(k => s[k] === true);
  $('micInfo').innerHTML = '';
  const lines = [
    track.label || 'Microphone',
    `${fs} Hz sampling`,
    [flag('echoCancellation', 'Echo cancellation'), flag('noiseSuppression', 'Noise suppression'), flag('autoGainControl', 'Auto gain')].join(' · '),
  ];
  if (on.length) lines.push('The browser kept some processing on, so levels may be off, especially for steady noise.');
  for (const l of lines) { const d = document.createElement('div'); d.textContent = l; $('micInfo').append(d); }
}

// ---------- measurement ----------

function onFrame(m) {
  state.last = m;
  state.samples += m.n;
  const st = state.stats;
  const t = state.samples / state.ctx.sampleRate;
  if (t > WARMUP_S) {
    st.n += m.n;
    for (let w = 0; w < 3; w++) {
      st.sum[w] += m.sum[w];
      for (const k of ['fast', 'slow']) {
        if (m[k][w] > st.max[k][w]) st.max[k][w] = m[k][w];
        if (m[k][w] < st.min[k][w]) st.min[k][w] = m[k][w];
      }
    }
  }
  if (m.peak >= OVER_LEVEL) state.overUntil = performance.now() + 1500;
  spectro.push(m.spec);
}

function resetStats() {
  state.stats = newStats();
  state.peakHold = { db: -Infinity, at: 0 };
}

function currentDb() {
  const m = state.last;
  return m ? toDb(m[settings.time][WI[settings.weighting]]) : NaN;
}

function peakFrequency(spec) {
  const df = state.ctx.sampleRate / FFT_SIZE;
  const k0 = Math.ceil(30 / df), k1 = Math.min(spec.length - 2, Math.floor(20000 / df));
  let best = k0, mean = 0;
  for (let k = k0; k <= k1; k++) { mean += spec[k]; if (spec[k] > spec[best]) best = k; }
  mean /= k1 - k0 + 1;
  if (spec[best] - mean < 25) return null; // no clear tone
  const a = spec[best - 1], b = spec[best], c = spec[best + 1];
  const d = a - 2 * b + c;
  return (best + (d ? 0.5 * (a - c) / d : 0)) * df;
}

// ---------- drawing ----------

function frame(now) {
  requestAnimationFrame(frame);
  if (!state.running || !state.last) return;
  spectro.render();
  const db = currentDb();
  const frac = Math.min(1, Math.max(0, (db - BAR_MIN) / (BAR_MAX - BAR_MIN)));
  const fill = $('barFill');
  fill.style.transform = `scaleX(${frac})`;
  fill.style.background = db >= 85 ? 'var(--bad)' : db >= 70 ? 'var(--warn)' : 'var(--ok)';
  const ph = state.peakHold;
  if (db >= ph.db || now - ph.at > 2000) { ph.db = db; ph.at = now; }
  $('barPeak').style.left = `calc(${Math.min(1, Math.max(0, (ph.db - BAR_MIN) / (BAR_MAX - BAR_MIN))) * 100}% - 1.5px)`;
  $('over').hidden = now > state.overUntil;
  if (now - state.lastText > 250) { // numbers change 4 times a second, so they can be read
    state.lastText = now;
    updateText();
  }
}

function updateText() {
  const w = WI[settings.weighting], st = state.stats;
  $('level').textContent = fmt(currentDb());
  $('sMin').textContent = fmt(toDb(st.min[settings.time][w]));
  $('sMax').textContent = st.max[settings.time][w] ? fmt(toDb(st.max[settings.time][w])) : '–';
  $('sLeq').textContent = st.n ? fmt(toDb(st.sum[w] / st.n)) : '–';
  const secs = Math.floor(st.n / state.ctx.sampleRate);
  $('sDur').textContent = st.n ? `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}` : '';
  const f = peakFrequency(state.last.spec);
  $('peakF').textContent = f ? `Peak ${f < 999.5 ? `${Math.round(f)} Hz` : `${(f / 1000).toFixed(2)} kHz`}` : 'Peak –';
  updateCalNote();
}

function updateCalNote() {
  const m = state.last;
  const raw = m && state.running ? `${fmt(dbfs(m[settings.time][WI[settings.weighting]]))} dBFS · ` : '';
  $('calNote').textContent = raw + (settings.calibrated ? `calibrated ${settings.calibrated}` : 'not calibrated: tap to calibrate');
}

function drawScale() {
  const el = $('barScale');
  el.innerHTML = '';
  for (let v = 30; v <= 110; v += 10) {
    const s = document.createElement('span');
    s.textContent = v;
    s.style.left = `${(v - BAR_MIN) / (BAR_MAX - BAR_MIN) * 100}%`;
    el.append(s);
  }
}

function applySettings() {
  for (const [id, key] of [['segWeight', 'weighting'], ['segTime', 'time'], ['segScale', 'scale'], ['segSpeed', 'colW']]) {
    for (const b of $(id).querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === String(settings[key])));
  }
  $('unit').textContent = `dB(${settings.weighting})`;
  const off = settings.offset;
  $('offVal').textContent = `${off >= 0 ? '+' : ''}${off.toFixed(1)} dB`;
  $('calState').textContent = settings.calibrated
    ? `Calibrated ${settings.calibrated}.`
    : `Default offset (+${DEFAULT_OFFSET} dB), not calibrated: readings are only a rough guess.`;
  $('loVal').textContent = `${Math.round(settings.floor + off)} dB`;
  $('hiVal').textContent = `${Math.round(settings.ceil + off)} dB`;
  $('legLo').textContent = Math.round(settings.floor + off);
  $('legHi').textContent = `${Math.round(settings.ceil + off)} dB`;
  spectro.set({ scale: settings.scale, colW: settings.colW, floor: settings.floor, ceil: settings.ceil });
  updateCalNote();
  if (state.running && state.last) updateText();
  save();
}

function fitColours(byUser) {
  const r = spectro.fit();
  if (!r) return false;
  settings.floor = r.floor;
  settings.ceil = r.ceil;
  if (byUser) settings.rangeSet = true;
  applySettings();
  return true;
}

// ---------- calibration ----------

function matchReference() {
  const ref = parseFloat($('refDb').value);
  const msg = $('matchMsg');
  msg.hidden = false;
  if (!state.running || !state.last) { msg.textContent = 'Start measuring first.'; return; }
  if (!Number.isFinite(ref) || ref < 0 || ref > 140) { msg.textContent = 'Enter the other meter\'s reading in dB.'; return; }
  const raw = dbfs(state.last[settings.time][WI[settings.weighting]]);
  settings.offset = Math.round((ref - raw) * 10) / 10;
  settings.calibrated = `${new Date().toLocaleDateString()} against a meter (${ref} dB(${settings.weighting}))`;
  msg.textContent = `Offset set to ${settings.offset.toFixed(1)} dB: this phone now reads ${ref.toFixed(1)} dB(${settings.weighting}) for this sound.`;
  applySettings();
}

function nudgeOffset(d) {
  settings.offset = Math.round((settings.offset + d) * 10) / 10;
  settings.calibrated = settings.offset === DEFAULT_OFFSET ? null : `${new Date().toLocaleDateString()} by hand`;
  applySettings();
}

// ---------- screen and lifecycle ----------

async function keepAwake() {
  try {
    if ('wakeLock' in navigator && !state.wakeLock && document.visibilityState === 'visible') {
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => { state.wakeLock = null; });
    }
  } catch { /* not allowed now; fine */ }
}
function releaseWake() { state.wakeLock?.release().catch(() => {}); state.wakeLock = null; }

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !state.running || state.paused) return;
  if (state.ctx.state !== 'running') { try { await state.ctx.resume(); } catch { /* resumes on next tap */ } }
  keepAwake();
});
// iOS can leave the context 'interrupted' after a call; a tap anywhere resumes it.
document.addEventListener('pointerdown', () => {
  if (state.running && !state.paused && state.ctx.state !== 'running') state.ctx.resume().catch(() => {});
});

// ---------- wiring ----------

function seg(id, key, parse = v => v) {
  $(id).addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    settings[key] = parse(b.dataset.v);
    applySettings();
  });
}
seg('segWeight', 'weighting');
seg('segTime', 'time');
seg('segScale', 'scale');
seg('segSpeed', 'colW', Number);

$('btnStart').addEventListener('click', start);
$('btnPause').addEventListener('click', togglePause);
$('btnReset').addEventListener('click', resetStats);
$('btnSettings').addEventListener('click', () => { $('matchMsg').hidden = true; $('settings').showModal(); });
$('calNote').addEventListener('click', () => { $('matchMsg').hidden = true; $('settings').showModal(); });
$('offDown').addEventListener('click', () => nudgeOffset(-0.5));
$('offUp').addEventListener('click', () => nudgeOffset(0.5));
$('btnMatch').addEventListener('click', matchReference);
$('refDb').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); matchReference(); } });
$('btnCalReset').addEventListener('click', () => { settings.offset = DEFAULT_OFFSET; settings.calibrated = null; applySettings(); });
const range = (key, d) => () => {
  settings[key] += d;
  if (settings.ceil - settings.floor < 20) settings[key === 'floor' ? 'ceil' : 'floor'] += d;
  settings.rangeSet = true;
  applySettings();
};
$('loDown').addEventListener('click', range('floor', -5));
$('loUp').addEventListener('click', range('floor', 5));
$('hiDown').addEventListener('click', range('ceil', -5));
$('hiUp').addEventListener('click', range('ceil', 5));
$('btnFit').addEventListener('click', () => { if (!fitColours(true)) alert('Start measuring first, and wait a few seconds.'); });
new ResizeObserver(() => spectro.layout()).observe($('specBox'));

$('ver').textContent = `v${VERSION}`;
$('legend').style.background = cssGradient();
drawScale();
applySettings();
requestAnimationFrame(frame);

// Offline copy. A new version that takes over reloads the page if it is not measuring.
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !state.running) location.reload();
  });
}

window.__soundMeter = { state, settings, spectro, VERSION, currentDb, dbfs };
