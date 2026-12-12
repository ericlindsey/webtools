// Scrolling spectrogram on a canvas: time runs right to left (newest column at
// the right edge), frequency bottom to top on a log or linear scale, level as
// colour. Columns arrive from the worklet, one per hop; each is drawn
// `colW` device pixels wide. The visible columns are kept so the picture can
// be redrawn when the canvas is resized or the scale or colours change.

// Heat colour map: black, indigo, purple, red, orange, yellow, near white.
const STOPS = [
  [0.00, [0, 0, 4]], [0.15, [29, 11, 69]], [0.35, [106, 26, 122]], [0.55, [199, 54, 74]],
  [0.75, [244, 128, 30]], [0.90, [251, 211, 74]], [1.00, [255, 251, 224]],
];

function colourAt(t) {
  let i = 1;
  while (i < STOPS.length - 1 && t > STOPS[i][0]) i++;
  const [t0, c0] = STOPS[i - 1], [t1, c1] = STOPS[i];
  const u = Math.min(1, Math.max(0, (t - t0) / (t1 - t0)));
  return c0.map((v, k) => Math.round(v + (c1[k] - v) * u));
}

export const LUT = Array.from({ length: 256 }, (_, i) => colourAt(i / 255));

// CSS gradient of the same map, for the legend.
export function cssGradient() {
  return `linear-gradient(to right, ${STOPS.map(([t, c]) => `rgb(${c.join(',')}) ${Math.round(t * 100)}%`).join(', ')})`;
}

const LUT32 = new Uint32Array(256);
{
  const bytes = new Uint8Array(LUT32.buffer);
  LUT.forEach(([r, g, b], i) => bytes.set([r, g, b, 255], i * 4)); // RGBA in memory order
}

export function niceHz(f) {
  if (f >= 1000) return `${+(f / 1000).toFixed(f >= 10000 ? 0 : 1)}k`;
  return `${Math.round(f)}`;
}

export class Spectrogram {
  constructor(canvas, axes) {
    this.canvas = canvas;
    this.axes = axes;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.actx = axes.getContext('2d');
    this.history = [];
    this.pending = 0;
    this.opts = { scale: 'log', colW: 2, floor: -110, ceil: -30, fmin: 20, fmax: 20000 };
    this.fs = 48000;
    this.fftSize = 4096;
    this.hop = 1024;
    this.W = 0;
    this.H = 0;
  }

  configure({ sampleRate, fftSize, hop }) {
    Object.assign(this, { fs: sampleRate, fftSize, hop });
    this.history = [];
    this.pending = 0;
    this.layout();
  }

  set(opts) {
    Object.assign(this.opts, opts);
    this.layout();
  }

  get top() { return Math.min(this.opts.fmax, this.fs / 2); }
  get bottom() { return this.opts.scale === 'log' ? Math.max(this.opts.fmin, this.fs / this.fftSize) : 0; }

  // Fraction of the height (0 = top) at frequency f, and back.
  yOf(f) {
    const { top, bottom } = this;
    return this.opts.scale === 'log' ? Math.log(top / f) / Math.log(top / bottom) : (top - f) / (top - bottom);
  }
  fAt(y) {
    const { top, bottom } = this;
    return this.opts.scale === 'log' ? top * Math.pow(bottom / top, y) : top - (top - bottom) * y;
  }

  get capacity() { return Math.ceil(this.W / this.opts.colW) + 1; }
  get secondsShown() { return this.W / this.opts.colW * this.hop / this.fs; }

  layout() {
    const dpr = window.devicePixelRatio || 1;
    const W = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const H = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    this.W = W; this.H = H;
    for (const c of [this.canvas, this.axes]) { c.width = W; c.height = H; }
    // Which bins feed each row: the loudest of the bins the row covers, or,
    // where rows are finer than bins (low frequencies on a log scale),
    // interpolated between the two nearest.
    const df = this.fs / this.fftSize, nb = this.fftSize / 2;
    this.lo = new Int32Array(H); this.hi = new Int32Array(H); this.frac = new Float32Array(H);
    for (let y = 0; y < H; y++) {
      const kT = this.fAt(y / H) / df, kB = this.fAt((y + 1) / H) / df;
      if (kT - kB < 1) {
        const kc = Math.min(nb - 1, (kT + kB) / 2);
        this.lo[y] = Math.floor(kc); this.hi[y] = -1; this.frac[y] = kc - Math.floor(kc);
      } else {
        this.lo[y] = Math.max(0, Math.round(kB)); this.hi[y] = Math.min(nb, Math.round(kT));
      }
    }
    this.img = null;
    if (this.history.length > this.capacity) this.history.splice(0, this.history.length - this.capacity);
    this.redraw();
    this.drawAxes();
  }

  push(spec) {
    this.history.push(spec);
    if (this.history.length > this.capacity) this.history.shift();
    this.pending = Math.min(this.pending + 1, this.history.length);
  }

  // Draws the columns that arrived since the last call.
  render() {
    const k = this.pending;
    if (!k) return;
    this.pending = 0;
    const w = this.opts.colW, shift = k * w, { W, H, ctx } = this;
    if (shift < W) {
      ctx.globalCompositeOperation = 'copy';
      ctx.drawImage(this.canvas, shift, 0, W - shift, H, 0, 0, W - shift, H);
      ctx.globalCompositeOperation = 'source-over';
    }
    this.paint(this.history.slice(-k), Math.max(0, W - shift));
  }

  redraw() {
    const { W, H, ctx } = this;
    ctx.fillStyle = 'rgb(0,0,4)';
    ctx.fillRect(0, 0, W, H);
    const n = Math.min(this.history.length, Math.ceil(W / this.opts.colW));
    if (n) this.paint(this.history.slice(-n), W - n * this.opts.colW);
    this.pending = 0;
  }

  // Paints columns side by side, the last one at the right edge.
  paint(cols, x0) {
    const w = this.opts.colW, H = this.H;
    const width = cols.length * w;
    if (!this.img || this.img.width !== width) this.img = this.ctx.createImageData(width, H);
    const px = new Uint32Array(this.img.data.buffer);
    const { lo, hi, frac } = this;
    const floor = this.opts.floor, scale = 255 / (this.opts.ceil - this.opts.floor);
    cols.forEach((spec, c) => {
      for (let y = 0; y < H; y++) {
        let v;
        if (hi[y] < 0) {
          const i = lo[y];
          v = spec[i] + (spec[i + 1] - spec[i]) * frac[y];
        } else {
          v = spec[lo[y]];
          for (let i = lo[y] + 1; i <= hi[y]; i++) if (spec[i] > v) v = spec[i];
        }
        let idx = (v - floor) * scale;
        idx = idx < 0 ? 0 : idx > 255 ? 255 : idx | 0;
        const colour = LUT32[idx], row = y * width + c * w;
        for (let j = 0; j < w; j++) px[row + j] = colour;
      }
    });
    // A first column that starts left of the canvas is clipped by putImageData.
    this.ctx.putImageData(this.img, Math.round(x0), 0);
  }

  drawAxes() {
    const { W, H, actx: g } = this;
    const dpr = window.devicePixelRatio || 1;
    g.clearRect(0, 0, W, H);
    g.font = `${12 * dpr}px system-ui, -apple-system, sans-serif`;
    g.textBaseline = 'middle';
    const ticks = this.opts.scale === 'log'
      ? [50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]
      : Array.from({ length: 12 }, (_, i) => (i + 1) * (this.top > 12000 ? 2000 : 1000));
    for (const f of ticks) {
      if (f <= this.bottom || f >= this.top) continue;
      const y = Math.round(this.yOf(f) * H) + 0.5;
      if (y < 10 * dpr || y > H - 22 * dpr) continue;
      g.strokeStyle = 'rgba(255,255,255,0.35)';
      g.lineWidth = 1;
      g.beginPath(); g.moveTo(0, y); g.lineTo(6 * dpr, y); g.stroke();
      const label = niceHz(f);
      g.fillStyle = 'rgba(0,0,0,0.55)';
      g.fillRect(7 * dpr, y - 8 * dpr, g.measureText(label).width + 6 * dpr, 16 * dpr);
      g.fillStyle = '#e6edf3';
      g.fillText(label, 10 * dpr, y);
    }
    // Seconds ago along the bottom, static: the picture moves under them.
    const pxPerS = this.opts.colW * this.fs / this.hop;
    const step = this.secondsShown > 40 ? 10 : this.secondsShown > 12 ? 5 : 2;
    g.textBaseline = 'bottom';
    g.textAlign = 'center';
    for (let s = step; s * pxPerS < W - 30 * dpr; s += step) {
      const x = Math.round(W - s * pxPerS) + 0.5;
      g.strokeStyle = 'rgba(255,255,255,0.35)';
      g.beginPath(); g.moveTo(x, H); g.lineTo(x, H - 6 * dpr); g.stroke();
      const label = `−${s} s`;
      const tw = g.measureText(label).width;
      g.fillStyle = 'rgba(0,0,0,0.55)';
      g.fillRect(x - tw / 2 - 3 * dpr, H - 23 * dpr, tw + 6 * dpr, 16 * dpr);
      g.fillStyle = '#e6edf3';
      g.fillText(label, x, H - 8 * dpr);
    }
    g.textAlign = 'start';
  }

  // A colour range that fits the last few seconds: from just under the
  // quiet bins to just over the loudest.
  fit(seconds = 5) {
    const n = Math.min(this.history.length, Math.ceil(seconds * this.fs / this.hop));
    if (n < 5) return null;
    const df = this.fs / this.fftSize;
    const k0 = Math.max(1, Math.ceil(this.bottom / df)), k1 = Math.min(this.fftSize / 2, Math.floor(this.top / df));
    const vals = [];
    for (const spec of this.history.slice(-n)) for (let k = k0; k <= k1; k += 2) vals.push(spec[k]);
    vals.sort((a, b) => a - b);
    const q = p => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))];
    const ceil = Math.round(q(0.999) + 3);
    // Not more than 90 dB of range (pure digital silence would stretch it), not less than 40.
    const floor = Math.round(Math.min(ceil - 40, Math.max(ceil - 90, q(0.05) - 3)));
    return { floor, ceil };
  }
}
