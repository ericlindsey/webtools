# Sound Meter: plan

## Status (v0.1.1)

Checked in headless Chromium with a WAV file as the microphone, and tried
on an iPhone 17 (see Measurements). v0.1.1 raised the default offset from
+100 to +120 dB after that comparison.

- Level in dB(A), dB(C) or dB(Z), Fast or Slow, with a bar (peak hold),
  Min / Leq / Max since Start or Reset, the raw dBFS, and OVERLOAD.
- Calibration: match a reference meter, or nudge the offset by hand; saved on
  the phone. Until then the reading says "not calibrated".
- Spectrogram: log or linear frequencies, three speeds, colour range by hand
  or fitted to the last 5 s; dominant frequency ("Peak 440 Hz") when there is
  a clear tone.
- Pause / Resume, screen kept on while measuring, works offline,
  landscape layout.

## Try on the phone

- [ ] Does Settings → Microphone say echo cancellation, noise suppression and
      auto gain are **off**? (iOS Safari and Android Chrome may differ.)
- [ ] Calibrate against a trusted meter (a dedicated sound level meter, or a
      well-regarded measuring app such as NIOSH SLM on iPhone) and note the
      offset here per phone. Then check a quiet room and a loud sound: does
      the phone agree within ~2 dB across the range?
- [x] Is the default offset roughly right before calibrating? No: +100 read
      about 20 dB low on an iPhone 17; now +120 (see Measurements).
- [ ] Check the +120 default with a louder steady sound (50–70 dB, e.g. the
      sound machine up close) against NIOSH SLM. The quiet-room comparison
      was near the bottom of what a phone microphone can hear, where its own
      hiss may set both readings.
- [ ] Do the default spectrogram colours (fitted 3 s after Start) look good
      with real room noise?
- [ ] After a phone call, or switching apps and back, does measuring carry on?

## Measurements

Comparisons with a trusted meter, to set and check `DEFAULT_OFFSET`.

| Date | Phone, browser | Sound | Reference | This app (offset) | Difference |
|---|---|---|---|---|---|
| Dec 2026 | iPhone 17 | quiet room | NIOSH SLM 26–27 dB | 6–7 dB (+100, v0.1.0) | +20 dB → default +120 in v0.1.1 |

Also seen with v0.1.0 on the same phone: a sound machine read 30 dB, and the
room with it off 5 dB, so the machine was about 25 dB above the floor and gave
nearly all of the 30 dB. With +120 that would read about 50 dB.

## Open questions

- Should Leq/Max keep running while paused or in the background? (Now: a
  pause stops everything; the browser may suspend audio in the background.)
- A level-history graph (last minute or so) above the spectrogram?
- Tap the spectrogram to read the frequency and level at a point?
- Calibration per microphone (built-in vs headset)? Now one offset.

## Ideas

- Export a session (Leq, Max, time) or a screenshot.
- Octave / third-octave band bars as an alternative view.
- Alarm when the level stays above a limit (e.g. 85 dB(A)).
