// Audio worklet: runs on the audio thread, sample by sample.
//
// For each block of `hop` samples it posts one message with
//   fast, slow  time-weighted mean squares (125 ms, 1 s), for A, C and Z
//   sum, n      the plain sum of squares over the hop (for Leq), A, C, Z
//   peak        the largest absolute sample in the hop (to flag overload)
//   spec        Float32Array of fftSize/2+1 levels in dBFS: the spectrum of the
//               last fftSize samples, Hann windowed, scaled so that a
//               full-scale sine centred on a bin reads 0 dB
// Mean squares are of the raw samples, where a full-scale sine has a mean
// square of 0.5; the page converts with dBFS = 10 log10(2 ms).
//
// Options (processorOptions): { sections: { A: [...], C: [...] }, fftSize, hop }
// with biquads from weighting.js. Kept free of imports so it loads everywhere.

class Biquads {
  constructor(sections) {
    this.s = sections.map(({ b, a }) => ({ b0: b[0], b1: b[1], b2: b[2], a1: a[1], a2: a[2], z1: 0, z2: 0 }));
  }
  step(x) {
    for (const q of this.s) { // transposed direct form II, in doubles
      const y = q.b0 * x + q.z1;
      q.z1 = q.b1 * x - q.a1 * y + q.z2;
      q.z2 = q.b2 * x - q.a2 * y;
      x = y;
    }
    return x;
  }
}

class FFT {
  constructor(n) {
    this.n = n;
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos(2 * Math.PI * i / n);
      this.sin[i] = -Math.sin(2 * Math.PI * i / n);
    }
    this.re = new Float64Array(n);
    this.im = new Float64Array(n);
  }
  // In: real samples (already windowed). Out: this.re, this.im.
  run(input) {
    const { n, rev, re, im } = this;
    for (let i = 0; i < n; i++) { re[rev[i]] = input[i]; im[rev[i]] = 0; }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = start + j, b = a + half;
          const tr = re[b] * this.cos[k] - im[b] * this.sin[k];
          const ti = re[b] * this.sin[k] + im[b] * this.cos[k];
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  }
}

const W = ['A', 'C', 'Z'];

class MeterProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions;
    this.filters = { A: new Biquads(o.sections.A), C: new Biquads(o.sections.C) };
    this.fftSize = o.fftSize;
    this.hop = o.hop;
    this.ring = new Float32Array(this.fftSize);
    this.pos = 0;
    this.count = 0;
    this.frame = new Float64Array(this.fftSize);
    this.win = new Float64Array(this.fftSize);
    let wsum = 0;
    for (let i = 0; i < this.fftSize; i++) {
      this.win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / this.fftSize);
      wsum += this.win[i];
    }
    this.specNorm = 20 * Math.log10(2 / wsum); // full-scale sine on a bin -> 0 dB
    this.fft = new FFT(this.fftSize);
    this.kFast = Math.exp(-1 / (0.125 * sampleRate));
    this.kSlow = Math.exp(-1 / (1.0 * sampleRate));
    this.fast = [0, 0, 0];
    this.slow = [0, 0, 0];
    this.sum = [0, 0, 0];
    this.n = 0;
    this.peak = 0;
    this.primed = false;
  }

  process(inputs) {
    const input = inputs[0];
    const x = input && input[0];
    if (!x) return true;
    const fa = this.filters.A, fc = this.filters.C;
    const kF = this.kFast, kS = this.kSlow;
    const fast = this.fast, slow = this.slow, sum = this.sum;
    if (!this.primed) {
      // Start each average at this block's own (weighted) level rather than at
      // silence, so the reading does not climb for the first second.
      const ms = [0, 0, 0];
      for (let i = 0; i < x.length; i++) {
        const z = x[i], a = fa.step(z), c = fc.step(z);
        ms[0] += a * a; ms[1] += c * c; ms[2] += z * z;
        this.ring[this.pos] = z;
        this.pos = (this.pos + 1) % this.fftSize;
      }
      for (let w = 0; w < 3; w++) { fast[w] = slow[w] = ms[w] / x.length; }
      this.primed = true;
      return true;
    }
    for (let i = 0; i < x.length; i++) {
      const z = x[i];
      const a = fa.step(z), c = fc.step(z);
      const sa = a * a, sc = c * c, sz = z * z;
      fast[0] = sa + kF * (fast[0] - sa); slow[0] = sa + kS * (slow[0] - sa); sum[0] += sa;
      fast[1] = sc + kF * (fast[1] - sc); slow[1] = sc + kS * (slow[1] - sc); sum[1] += sc;
      fast[2] = sz + kF * (fast[2] - sz); slow[2] = sz + kS * (slow[2] - sz); sum[2] += sz;
      const m = z < 0 ? -z : z;
      if (m > this.peak) this.peak = m;
      this.ring[this.pos] = z;
      this.pos = (this.pos + 1) % this.fftSize;
      this.n++;
      if (++this.count >= this.hop) { this.count = 0; this.emit(); }
    }
    return true;
  }

  emit() {
    const N = this.fftSize, frame = this.frame;
    for (let i = 0; i < N; i++) frame[i] = this.ring[(this.pos + i) % N] * this.win[i];
    this.fft.run(frame);
    const spec = new Float32Array(N / 2 + 1);
    const { re, im } = this.fft;
    for (let k = 0; k <= N / 2; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      spec[k] = p > 1e-30 ? 10 * Math.log10(p) + this.specNorm : -300 + this.specNorm;
    }
    this.port.postMessage({
      fast: this.fast.slice(), slow: this.slow.slice(), sum: this.sum.slice(),
      n: this.n, peak: this.peak, spec,
    }, [spec.buffer]);
    this.sum.fill(0); // in place: process() holds a reference to it
    this.n = 0;
    this.peak = 0;
  }
}

registerProcessor('meter', MeterProcessor);
