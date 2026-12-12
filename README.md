# webtools
Web-based tools co-created with AI.

- **[Next Stop](next-stop/)**: a phone app for road trips. Plan the route once while you have signal; then, from the GPS, it shows the next exit and how far it is (by road) to the next gas stations, rest areas and fast food ahead, in order, with minutes to each. Tap one to navigate there in Google Maps. Data from OpenStreetMap; works offline once planned, and on the way back too.
- **[Sound Meter](sound-meter/)**: sound level in decibels from the phone's microphone, with Fast/Slow, A/C/Z weighting, Min, Leq and Max, and a scrolling spectrogram heat map below. Calibrate against another meter for real dB SPL. Nothing is recorded or sent.

Each tool is a static folder with no build step. To run one locally:

```
cd next-stop
python3 -m http.server 8000   # then open http://localhost:8000
```
