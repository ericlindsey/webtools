// Frequency weightings (IEC 61672-1) as cascades of digital biquads.
//
// The analog A weighting is
//   H(s) = k s^4 / ((s + w1)^2 (s + w2) (s + w3) (s + w4)^2)
// and C weighting is k s^2 / ((s + w1)^2 (s + w4)^2), with the pole
// frequencies below. Each real pole is mapped to the z-plane by the bilinear
// transform, pre-warped so that its corner lands at the right frequency (this
// matters only for the 12.2 kHz pole; the others are far below Nyquist). The
// zeros at s = 0 map to z = 1, and the bilinear transform puts the extra
// zeros at z = -1 (Nyquist). The gain is set so the response is 0 dB at 1 kHz.
//
// Pure: runs in the browser (the worklet gets the coefficients through its
// options) and in Node for the tests.

export const POLE_HZ = { f1: 20.598997, f2: 107.65265, f3: 737.86223, f4: 12194.217 };

function zPole(fHz, fs) {
  const w = 2 * fs * Math.tan(Math.PI * fHz / fs); // pre-warped analog radian frequency
  return (2 * fs - w) / (2 * fs + w);
}

// A biquad: y = (b0 + b1 z^-1 + b2 z^-2) / (1 + a1 z^-1 + a2 z^-2) x
function section(zeroAt, r1, r2) {
  const b = zeroAt === 1 ? [1, -2, 1] : [1, 2, 1];
  return { b, a: [1, -(r1 + r2), r1 * r2] };
}

// Magnitude of a cascade at frequency f (Hz).
export function magnitude(sections, f, fs) {
  const w = 2 * Math.PI * f / fs;
  const c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  let m = 1;
  for (const { b, a } of sections) {
    const nr = b[0] + b[1] * c1 + b[2] * c2, ni = -(b[1] * s1 + b[2] * s2);
    const dr = a[0] + a[1] * c1 + a[2] * c2, di = -(a[1] * s1 + a[2] * s2);
    m *= Math.hypot(nr, ni) / Math.hypot(dr, di);
  }
  return m;
}

export function weightingSections(kind, fs) {
  const p = {};
  for (const k in POLE_HZ) p[k] = zPole(POLE_HZ[k], fs);
  let secs;
  if (kind === 'A') {
    secs = [section(1, p.f1, p.f1), section(1, p.f2, p.f3), section(-1, p.f4, p.f4)];
  } else if (kind === 'C') {
    secs = [section(1, p.f1, p.f1), section(-1, p.f4, p.f4)];
  } else {
    return [];
  }
  const g = 1 / magnitude(secs, 1000, fs);
  secs[0].b = secs[0].b.map(v => v * g);
  return secs;
}

// The analog (ideal) weighting in dB, for comparison: IEC 61672-1 annex E.
export function idealDb(kind, f) {
  const { f1, f2, f3, f4 } = POLE_HZ;
  const f2s = f * f;
  if (kind === 'C') {
    const c = (f4 * f4 * f2s) / ((f2s + f1 * f1) * (f2s + f4 * f4));
    return 20 * Math.log10(c) + 0.0619;
  }
  if (kind === 'A') {
    const a = (f4 * f4 * f2s * f2s) /
      ((f2s + f1 * f1) * Math.sqrt((f2s + f2 * f2) * (f2s + f3 * f3)) * (f2s + f4 * f4));
    return 20 * Math.log10(a) + 2.0;
  }
  return 0;
}
