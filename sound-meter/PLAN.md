# Sound Meter: plan

## Status (v0.1.0)

First version. Checked in headless Chromium with a WAV file as the
microphone; not yet tried on a phone.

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
- [ ] Is the default offset (+100 dB) roughly right before calibrating? Change
      `DEFAULT_OFFSET` if the phone says otherwise.
- [ ] Do the default spectrogram colours (fitted 3 s after Start) look good
      with real room noise?
- [ ] After a phone call, or switching apps and back, does measuring carry on?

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
