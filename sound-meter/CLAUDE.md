# Sound Meter

A phone web app: the sound level in decibels from the microphone, big and
readable, with Min / Leq / Max, and below it a spectrogram scrolling right to
left as a heat map. Nothing is recorded or sent anywhere.

**Read `PLAN.md` first** for what exists and the open questions.

## How it works

1. **Microphone.** `getUserMedia` with `echoCancellation`, `noiseSuppression`
   and `autoGainControl` all false (automatic gain would make the level
   meaningless). `track.getSettings()` is shown under Settings → Microphone,
   so the phone can tell us whether the browser obeyed.
2. **Worklet** (`js/meter-worklet.js`, on the audio thread). Per sample: A and
   C weighting (biquads from `weighting.js`, passed in `processorOptions`
   because worklets cannot be relied on to import), squares, exponential
   averages with Fast 125 ms and Slow 1 s time constants for A, C and Z, plain
   sums for Leq, and the peak sample. The averages start at the first block's
   own weighted level so the reading does not climb from silence. Every `HOP`
   (1024) samples it also takes a Hann-windowed FFT of the last `FFT_SIZE`
   (4096) samples (about 11 Hz per bin, a column every 21–23 ms) and posts
   everything in one message, the spectrum as a transferred Float32Array in dB.
3. **Page** (`js/app.js`). Accumulates Min/Max (of the time-weighted level) and
   Leq per weighting, skipping the first 0.5 s; draws the bar every frame and
   the numbers 4 times a second; hands each spectrum to `Spectrogram`.
4. **Spectrogram** (`js/spectrogram.js`). Each column is `colW` device pixels;
   each frame the canvas is shifted left by the new columns (`drawImage` onto
   itself with `copy`) and the new ones are painted with `putImageData`. Rows
   map to bins on a log (20 Hz–20 kHz) or linear scale: the loudest bin a row
   covers, or interpolated where rows are finer than bins. The visible columns
   are kept, so a resize or a scale/colour change redraws the picture. Axis
   labels are on a second canvas on top; the seconds along the bottom are
   static and the picture moves under them.

### Levels and calibration

- Mean squares are of raw samples; `dBFS = 10 log10(2 ms)`, so a full-scale
  sine is 0 dBFS (AES17). Spectrum bins are scaled so a full-scale sine on a
  bin reads 0 dB.
- Displayed dB = dBFS + `settings.offset`. The default offset is
  `DEFAULT_OFFSET` (120, from an iPhone 17 against NIOSH SLM; see PLAN.md),
  and the note under the number says "not calibrated" until the owner
  calibrates. An uncalibrated phone always uses the current default, even if
  an older one is saved in its settings. **Match** sets the offset so the
  current reading (the selected weighting and time weighting) equals what a
  reference meter shows; − / + nudge it by 0.5 dB.
- OVERLOAD shows for 1.5 s after a sample reaches 0.98 of full scale.
- The bar is 20–120 dB, green below 70, amber to 85, red above (85 dB(A) is
  the usual hearing-protection threshold).
- Spectrogram colours: `floor`/`ceil` are stored in dBFS and shown with the
  offset added. Until the owner sets them, they are fitted to the sound 3 s
  after Start (5th percentile − 3 dB to 99.9th + 3 dB, 40–90 dB wide).

## Files

```
index.html               the one screen, the start cover and the settings dialog
style.css                dark, large type, big tap targets; landscape puts the spectrogram on the right
js/app.js                microphone, statistics, readout, settings (localStorage), wake lock
js/meter-worklet.js      audio thread: weighting, averaging, FFT (no imports)
js/weighting.js          A and C weighting biquads, and the ideal curves (pure; runs in Node)
js/spectrogram.js        scrolling heat-map canvas and its colour map
sw.js                    offline copy, network-first (bump CACHE with VERSION)
manifest.webmanifest     add-to-home-screen
icon.svg, icon-*.png     icon (PNGs rendered from the SVG with Playwright)
test/meter.test.mjs      weighting vs IEC 61672-1; the worklet on synthetic signals
test/check.mjs           browser check with a WAV file as the microphone
```

## Conventions

- Static and build-free, no dependencies, no network services at all.
- `window.__soundMeter` exposes the state for the browser check.
- Bump `VERSION` in `app.js` and `CACHE` in `sw.js` together. A new service
  worker taking over reloads the page only when it is not measuring.
- Be honest about accuracy in the UI: an uncalibrated reading says so.

## Verifying changes

From this folder:

```
node --test test/meter.test.mjs   # weighting filters and the worklet's maths
node test/check.mjs               # browser check; screenshots in test/out/
```

`meter.test.mjs` checks A and C weighting at 44.1 and 48 kHz against the
standard's table and class 1 tolerances, and runs the worklet (with its
globals stood in) on sines: −20 dBFS reads −20 in every weighting, A takes
19.1 dB off 100 Hz, a full-scale sine on a bin reads 0 dB in the spectrum.

`check.mjs` serves the folder on port 8766 and starts Chromium with
`--use-file-for-fake-audio-capture`, writing the WAVs it needs into
`test/out/`. With a 1 kHz sine at −20 dBFS: the readout, Leq, Min and Max are
100.0 dB with the default offset in A and Z; the peak frequency is 1.00 kHz;
the Microphone section reports processing off; matching a reference of 74
gives an offset of 94 and a reading of 74.0, kept after a reload; Pause stops
the readings; the spectrogram settings redraw; the page loads offline. A
refused microphone is explained. Then a demo sound (chirp, hum with
harmonics, warbling whistle, noise bursts) for portrait and landscape
screenshots. It fails on any console error. Look at the screenshots too.

What the checks cannot show is a real phone microphone: after changing
anything about the audio path, try it on the phone (and say which phone and
browser in PLAN.md if something differs).
