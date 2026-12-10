# Next Stop

A phone web app for road trips: the next exit, and the gas stations, rest
areas and fast food ahead on a planned route, by road distance from the
phone's GPS. Tapping a stop opens its page in Google Maps (Directions is one
tap from there). Built for a
trip from Albuquerque to Phoenix and on to Southern California with a baby, so
"where can we stop in the next 20 minutes?" is always one glance away.

**Read `PLAN.md` first** for what exists, what is rough, and the open questions.

## How it works

1. **Plan (online, once).** The stops (default: Albuquerque → Phoenix → Los
   Angeles, which OSRM routes by I-40 to Holbrook, then AZ-377, AZ-260
   through Payson and AZ-87) go to OSRM for the route
   (`overview=full`, per-segment `annotations=duration`). The route is
   simplified to 8 m and stored as parallel arrays `lat`, `lon`, `s`
   (cumulative metres) and `t` (cumulative seconds).
   A coarser copy (150 m) is covered with boxes, one per 10–12.5 km
   (`corridorPieces`), and each Overpass request asks, inside a dozen boxes,
   for `amenity=fuel` and `amenity=fast_food` with a `brand` (boxes padded
   1850 m), `highway=rest_area` and `highway=services` (850 m) and
   `highway=motorway_junction` (200 m) (`corridorRequests`). About 10 requests
   for the default trip, two at a time. **Do not go back to `around:` with a
   line**: the server measures every map point near the line against it and
   took 30 s or more per 100 km on a phone; tag-in-a-box lookups use its
   indexes. Queries declare `[timeout:25][maxsize:67108864]`, as the server
   queues long or large ones. Public servers are often busy or down (from
   the owner's phone overpass-api.de answered 502 or nothing, and the other
   servers turned requests away once an early version retried with no pause
   and left abandoned requests running), so `overpass()` keeps a health score
   per server, saved in localStorage (`serverHealth()`): an answer raises it;
   an error or timeout lowers it and rests the server (15 s, 30 s after a
   timeout) so no part tries it meanwhile; needing a second server because
   one is slow lowers it a little. A request waits up to 75 s for an answer:
   when capacity is short the working servers queue requests, and answers
   after 40 s are common then. A server that answers with something other
   than JSON (Safari's own message for that is "The string did not match the
   expected pattern", which is what the owner saw), or with a refusal such as
   403, is *broken* rather than busy: it rests 10 minutes and loses more
   score, and the error says what it sent (`pageError`: the page's title,
   e.g. an anti-bot check). Overpass reports some errors itself as an HTML
   page titled "OSM3S Response", even for `[out:json]`; its "Error:" line is
   quoted and sorted: "open64: 2 No such file or directory …osm3s_osm_base"
   means that server's database is not running (private.coffee and
   kumi.systems in December 2026, even for `node(1)`), so it is broken;
   "too busy", "timeout" or "rate_limited" is only busy. When every server is resting longer than a request may still wait,
   the request fails at once rather than waiting out the 3 minutes. Each
   server's last problem (`serverProblems()`) is listed under the progress
   while downloading, in the error when planning fails, and in the gap banner
   (`trip.download.lastError`). A new tap on Plan or **Download missing parts**
   clears the rests. A request goes to the healthiest server
   that is not resting; if it is slow, after 12 s the same request also goes
   to the next and the first good answer wins; if all are resting it waits
   ("all servers busy; trying again in N s"); it gives up after 3 minutes
   (`OVERPASS_TIMING`). Failed parts are tried once more, one at a time, at
   the end. Parts that still fail are saved as `trip.gaps` (merged mile
   ranges), and **Download missing
   parts** (`retryGaps`) fetches only those and merges them in. That needs
   `trip.raw`: compact copies of the elements kept (only the tags used).
   The planning screen shows parts done, seconds, and which server each part
   is waiting on, and when done how long it took and which servers answered
   (`trip.download`), so a slow download can be diagnosed from the phone.
   **Stops that come with the app.** `data/stops.json` (about 750 KB, 120 KB
   as served) holds every stop the app would keep along the roads of the
   planned trip: the default route, Phoenix → San Diego, Phoenix → Palm
   Springs and the Flagstaff/I-17 alternative (`lines`). It is built from an
   OpenStreetMap extract by `tools/build-stops.py` (needs `osmium-tool`; see
   its docstring), with each kind taken out to its keep distance plus
   `maxOff` (1000 m). Stops whose address has no city get the nearest town
   (`town`: a city or town within 12 km before a village within 8 km or a
   hamlet within 4 km) and, if they have no state, that of the nearest stop
   with one (`state`), for the Google Maps link. Before downloading, `fetchParts` asks `bundleCovers`
   for each request whether its stretch of the route stays within `maxOff`
   of a bundled road; those parts take their stops from the file
   (`bundleElements`, by the request's boxes) and only the rest go to
   Overpass. So the default trip plans with no Overpass call at all, and a
   trip to an address off those roads downloads only the parts that leave
   them. The finish message says which ("Stops for the whole route came with
   the app (OpenStreetMap of …)"). Rebuild it before a trip so it is recent.
   The boxes over-fetch; `buildTrip` keeps stops within 1600 m (gas, food) or
   600 m (rest areas) of the precise route, and exits within 60 m.
2. **Build the trip** (`buildTrip` in `data.js`). Every stop and exit is
   placed along the route (`locateNear`, which uses a 0.04° grid of the
   route's segments, `segmentIndex`, so thousands of stops take milliseconds): its `s`, its distance `d` off the route,
   and its `side` (+1 right, −1 left of the forward direction). Exits on the
   two carriageways (same `ref`, within 1.5 km) are merged. Each gas or food
   stop more than 40 m off the route is tied to the nearest exit within 2.5 km
   (`exit` index, `off` metres from it). The trip (about 110 KB for the
   default route) is saved in `localStorage`; the app shell is cached by a
   service worker, so driving needs no signal at all.
3. **Drive.** Each GPS fix is placed on the route with `locate(route, lat, lon,
   prevS)`: the nearest segment, with a penalty of 0.02 m per metre away from
   the last position, so where the route passes near itself (into a city
   stop and back out) the match stays on the stretch being driven. Direction
   comes from movement: once `s` has moved 400 m one way, that is the
   direction, so the return trip works with the same saved trip. A stop is
   "ahead" by the `s` of the exit you leave by (or its own `s` for rest areas
   and stops right on the route); distances are along the route. A rest area
   on the left of the direction of travel, more than 40 m off, and on a
   freeway (`fwy`: an exit within 8 km) is marked "may be other direction",
   and hidden if a rest area on your side is within 1.5 km; on a two-lane
   highway you can turn left into it, so it is not marked. Where the next exit
   is more than 10 mi ahead (state highways), the big panel shows the next
   stop instead of the exit. More than 800 m (plus GPS error) off the route: the list switches
   to the nearest saved stops by straight-line distance with compass arrows.
4. **ETA**: distance ÷ current speed when moving over 25 mph, else the
   difference in OSRM route time (OSRM's demo server runs about 15% slow on
   interstates).

## Files

```
index.html             the two screens: planning and driving
style.css              dark, large type, big tap targets (used in a moving car)
js/geo.js              distances, Douglas-Peucker, locate/pointAt/timeAt, corridor boxes, segment grid (pure; runs in Node)
js/data.js             OSRM, Overpass (with mirrors), Nominatim; buildTrip; storage
js/app.js              UI, GPS, direction, rendering, demo drive, wake lock
sw.js                  offline copy of the app, network-first (bump CACHE with VERSION)
manifest.webmanifest   add-to-home-screen
icon.svg, icon-*.png   icon (PNGs rendered from the SVG with Playwright)
test/geo.test.mjs      unit tests on the real route fixture
test/check.mjs         browser check with the network stood in
test/fake-overpass.mjs synthetic stops along the route, answered by box like Overpass
data/stops.json        stops along the planned trip's roads, from OpenStreetMap (built, not hand-edited)
tools/build-stops.py   builds data/stops.json from an OSM extract (osmium-tool)
tools/routes/          OSRM routes of the other roads it covers
test/fixtures/         a real OSRM route ABQ → Payson → Phoenix → LA (simplified to 4 m),
                       and a real Overpass error page (database not running)
```

## Conventions

- Static and build-free: serve the folder and open `index.html`. No
  dependencies at all (no vendored libraries either). `data/stops.json` is
  built by a script, but it is committed, so using the app needs no build.
- Network services are free and keyless: OSRM demo server, Overpass
  (`private.coffee`, `z.overpass-api.de`, `lz4.overpass-api.de`,
  `kumi.systems`, `overpass-api.de`, reordered by health; z and lz4 are the two
  machines behind overpass-api.de, asked directly as the front door often
  answered 502),
  Nominatim (at most one search a second: `plan()` waits between look-ups).
  Credit OpenStreetMap on the planning screen.
- Units are US: miles, mph, feet for GPS accuracy.
- A stop links to its Google Maps page (`mapsUrl`): Google's search link with
  `query=NAME, ADDRESS` opens that place (a bare chain name gives a list), so
  `poiFromElement` builds `addr` from the `addr:*` tags, or the bundled
  `town`/`state`. A stop with a generic name ("Gas station") or no address
  gets a pin at its position instead (`query=LAT,LON`). Trips saved before
  v0.1.8 have no addresses: plan again.
- The driving list is updated in place (`renderGroups` keys groups by exit or
  stop and only touches text that changed), never rebuilt on every fix, so a
  tap is not lost to a re-render while the car moves. Keep it that way.
- `window.__nextStop` exposes the state for the browser check.
- Bump `VERSION` in `app.js` and `CACHE` in `sw.js` together. The service
  worker is network-first (fresh files, revalidated past GitHub Pages' 10-minute
  HTTP cache, with the saved copy after 4 s or offline), and when a new version
  takes over, the planning screen reloads itself once, so the owner gets a new
  version on the first open after it is published. The version shows beside
  the title: ask what it says before debugging a report from the phone.

## Verifying changes

From this folder:

```
node --test test/geo.test.mjs     # geometry and trip building
node test/check.mjs               # browser check; screenshots in test/out/
```

`check.mjs` serves the folder on port 8765, answers OSRM with the fixture and
Overpass with `fake-overpass.mjs` after a short delay. The stand-in servers
misbehave as the real ones did: overpass-api.de always answers 502,
private.coffee turns the first request away (429), z.overpass-api.de stalls
once (the hedge to another server must win), and lz4.overpass-api.de answers
with the real "database not running" error page, which the progress must
name and quote. It also checks two
requests run at once and none uses `around:` with a line. Then it plans the default trip, runs the demo drive forward and
back, checks the list order, filters, the Google Maps links (name and
address, or a pin; both kinds seen) and the new tab one opens, emulated GPS on and off the route, "stops near me", and an offline
reload, a newly published version taking over the open page (it rewrites
`sw.js` for a moment and restores it), that planning fails at once and lists
each server's problem when every server sends an anti-bot page. Until its
last step it serves an empty stand-in for `data/stops.json`, so the parts are
downloaded; the last step plans with the real file while every server is
down, checks no Overpass call is made and the counts are real, and takes a
demo-drive screenshot near Holbrook with the real stops, whose links must
read "…, Holbrook, AZ". And on the Payson stretch (where the stand-in has no exits) that the
panel shows the next stop and a rest area on the left is not flagged. It
fails on any console error. Look at the screenshots too.

The real services are not called by the checks. After changing anything in
`data.js` that touches a query, plan a real trip in a browser with signal
(or on the phone) and look at the counts on the saved-trip card.
