// Unit tests: the weighting filters against IEC 61672-1, and the worklet's
// levels and spectrum on synthetic signals (the worklet runs here with the
// few AudioWorkletGlobalScope names it uses stood in).
//
//   node --test test/meter.test.mjs   (from the sound-meter folder)

import test from 'node:test';
import assert from 'node:assert/strict';
import { weightingSections, magnitude, idealDb } from '../js/weighting.js';

// IEC 61672-1 class 1 tolerances (dB, +/-) at the nominal frequencies used.
const CLASS1 = { 31.5: [1.5, 1.5], 63: [1, 1], 125: [1, 1], 250: [1, 1], 500: [1, 1], 1000: [0.7, 0.7],
  2000: [1, 1], 4000: [1, 1], 8000: [1.5, 2.5], 10000: [2, 3], 12500: [3, 6], 16000: [3.5, 17] };
// Nominal A and C weightings from the standard's table (dB).
const TABLE_A = { 31.5: -39.4, 63: -26.2, 125: -16.1, 250: -8.6, 500: -3.2, 1000: 0, 2000: 1.2, 4000: 1.0, 8000: -1.1, 10000: -2.5, 12500: -4.3, 16000: -6.6 };
const TABLE_C = { 31.5: -3.0, 63: -0.8, 125: -0.2, 250: 0, 500: 0, 1000: 0, 2000: -0.2, 4000: -0.8, 8000: -3.0, 10000: -4.4, 12500: -6.2, 16000: -8.5 };

for (const fs of [44100, 48000]) {
  for (const [kind, table] of [['A', TABLE_A], ['C', TABLE_C]]) {
    test(`${kind} weighting at ${fs} Hz is within class 1`, () => {
      const s = weightingSections(kind, fs);
      for (const f in table) {
        const got = 20 * Math.log10(magnitude(s, +f, fs));
        const [up, down] = CLASS1[f];
        assert.ok(got - table[f] <= up && table[f] - got <= down, `${f} Hz: ${got.toFixed(2)} vs ${table[f]}`);
        if (+f <= 4000) assert.ok(Math.abs(got - idealDb(kind, +f)) < 0.4, `${f} Hz close to ideal`);
      }
    });
  }
}

// Load the worklet with stand-ins.
let Processor;
globalThis.sampleRate = 48000;
globalThis.AudioWorkletProcessor = class { constructor() { this.port = { postMessage: m => this.messages.push(m) }; this.messages = []; } };
globalThis.registerProcessor = (name, cls) => { Processor = cls; };
await import('../js/meter-worklet.js');

function run(signal, fs = 48000) {
  globalThis.sampleRate = fs;
  const p = new Processor({ processorOptions: {
    sections: { A: weightingSections('A', fs), C: weightingSections('C', fs) }, fftSize: 4096, hop: 1024 } });
  for (let i = 0; i < signal.length; i += 128) p.process([[signal.subarray(i, i + 128)]]);
  return p.messages;
}
const sine = (f, amp, seconds, fs = 48000) => Float32Array.from({ length: seconds * fs }, (_, i) => amp * Math.sin(2 * Math.PI * f * i / fs));
const db = ms => 10 * Math.log10(2 * ms);

test('a -20 dBFS sine at 1 kHz reads -20 dBFS in A, C and Z', () => {
  const m = run(sine(1000, 0.1, 3)).at(-1);
  for (let w = 0; w < 3; w++) {
    assert.ok(Math.abs(db(m.fast[w]) + 20) < 0.05, `fast ${w}: ${db(m.fast[w])}`);
    assert.ok(Math.abs(db(m.slow[w]) + 20) < 0.05, `slow ${w}: ${db(m.slow[w])}`);
    assert.ok(Math.abs(db(m.sum[w] / m.n) + 20) < 0.05, `leq ${w}`);
  }
  assert.ok(Math.abs(m.peak - 0.1) < 1e-3);
});

test('A weighting takes 19.1 dB off 100 Hz, C takes 0.3', () => {
  const m = run(sine(100, 0.5, 4)).at(-1);
  const z = db(m.slow[2]);
  assert.ok(Math.abs(z - db(0.125)) < 0.05);
  assert.ok(Math.abs(db(m.slow[0]) - z + 19.1) < 0.2, `A: ${db(m.slow[0]) - z}`);
  assert.ok(Math.abs(db(m.slow[1]) - z + 0.3) < 0.2, `C: ${db(m.slow[1]) - z}`);
});

test('the spectrum puts a full-scale sine on its bin at 0 dB', () => {
  const fs = 48000, k = 85; // bin 85 = 996.1 Hz
  const m = run(sine(k * fs / 4096, 1, 1)).at(-1);
  let best = 0;
  for (let i = 1; i < m.spec.length; i++) if (m.spec[i] > m.spec[best]) best = i;
  assert.equal(best, k);
  assert.ok(Math.abs(m.spec[k]) < 0.05, `peak ${m.spec[k]}`);
  assert.ok(m.spec[k + 10] < -100, 'leakage far from the tone is low');
});

test('a message every hop, at 44.1 kHz too', () => {
  const msgs = run(sine(1000, 0.1, 2, 44100), 44100);
  assert.equal(msgs.length, Math.floor(2 * 44100 / 1024));
  assert.ok(Math.abs(db(msgs.at(-1).fast[0]) + 20) < 0.05);
});
