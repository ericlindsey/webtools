# Next Stop: plan

## Status (v0.1.8)

Works end to end against the real OSRM route and synthetic stops; not yet
tried against live Overpass data or on a phone in a car.

- Planning: editable stops with place search (Nominatim), "start from my
  location", quick destinations (Phoenix, Los Angeles, San Diego, Palm
  Springs), plan & download with progress, saved-trip card with counts.
- Driving: next exit and the one after; chips for the next gas, rest area and
  food (gas warns of a gap over 40 mi after the next station); a strip of the
  next 50 miles; the list of upcoming exits and rest areas with their stops,
  distance and minutes, tap to open the place in Google Maps; Gas / Rest / Food
  filters; direction worked out from movement, with a manual override.
- Off route: banner and nearest saved stops by straight line. "Stops near me"
  queries Overpass live round the current position (also on the planning
  screen, without a trip).
- Keeps the screen on (Screen Wake Lock) while driving; works offline once
  planned; demo drive along the route at 1–120× for trying it at home.

## Before the trip

- [ ] Plan the trip with v0.1.7: it should say "Stops for the whole route came
      with the app" and need no download. Planning to a different address
      still downloads the parts off the bundled roads; if that fails, the
      "Server problems" lines say what each server sent. (History: v0.1.3 got
      only the first 164 miles as overpass-api.de gave 502s; v0.1.4 showed
      Safari's "The string did not match the expected pattern", a server
      sending a page instead of data; v0.1.5 named it: private.coffee and
      kumi.systems sent Overpass's own error page as their databases were
      down, confirmed on 7 Dec 2026 even for the smallest query.)
- [ ] Time the download on the phone (v0.1.2 changed it from 12 slow
      around-the-line queries, 30 s+ each, to about 10 quick box queries
      two at a time; v0.1.3 asks a mirror when a server is slow). It should
      take well under a minute; the message at the end says how long and
      which servers answered. Still "hanging at 1 of 12" was the old version
      (the new one counts parts *done* from 0), kept by the offline copy;
      v0.1.3 fixes updating, but v0.1.2 and older need opening twice.
- [ ] A few days before leaving, rebuild `data/stops.json`
      (`python3 tools/build-stops.py <extract>`) so it is recent, and add
      routes to `tools/routes/` for any other road you might take.
- [ ] Open it on the phone at home, plan the trip, and check the counts on the
      trip card look sensible (a few hundred gas stations, a few dozen rest
      areas, a few hundred exits).
- [ ] Run the demo drive and check real exits and stations by name on the
      stretches you know (I-40 west of Albuquerque, Payson, AZ-87 into Phoenix).
      Check the stations in Holbrook, Heber and Payson appear.
- [ ] Add it to the home screen; turn off signal and reopen it.
- [ ] Tap a few stops (v0.1.8, after planning again) and check Google Maps
      opens the right business page, not a list; stops with no name or
      address open a pin. If chain stops open lists, the address is not
      enough and the link could add the place's coordinates some other way.

## Open questions

- **When public Overpass is down.** Decided (v0.1.7): the stops along the
  planned roads come with the app (`data/stops.json`, from OpenStreetMap of
  7 Dec 2026), and only parts of a route off those roads are downloaded. In
  December 2026 two of the three Overpass operators were down and
  overpass-api.de was at capacity. Geofabrik's downloads were unreachable
  from the build machine; the extract came from download.openstreetmap.fr
  (us-west, 3.8 GB). Other public Overpass servers on the OSM wiki are
  regional (they would answer empty for Arizona, which looks like no
  stops), so are not added unchecked. Could add: a "download fresh" option
  that skips the bundled data.
- **Which way to Phoenix?** Decided: through Payson (I-40 to Holbrook, AZ-377,
  AZ-260, AZ-87; 419 mi), which is OSRM's own choice, so the default trip has
  no via point. That stretch has no freeway exits and few or no rest areas;
  gas stations are listed by their own distance along the road ("on the
  route" / "0.2 mi off the route"), the big panel shows the next stop rather
  than an exit 60+ mi away, and the gas chip warns of gaps (AZ-377 from
  Holbrook to Heber is long). To go by Flagstaff and I-17 instead, add a stop
  at 34.72132, -111.72204 (I-17 southbound; a point on the wrong carriageway
  makes the route U-turn).
- **Where in Southern California?** Default ends in downtown Los Angeles;
  the quick buttons switch the last stop. Replan with the real address.
- **Accessible rest areas.** "Other side" is a guess from geometry: a rest
  area mapped on the far side of a divided highway. One mapped in the median
  or serving both directions from one side may be marked wrongly; it is only
  dimmed, never hidden unless a same-side one is close by. Only on freeways:
  on two-lane highways nothing is marked.
- **Opening hours.** Only `opening_hours=24/7` is shown. Parsing the full
  syntax would allow "closed now" at night, which matters on I-40 after 10 pm.
- **iOS in the background.** Safari stops GPS when the screen locks or the app
  is in the background; the wake lock keeps the screen on while the app is
  open. Coming back from Google Maps picks up again on the next fix.

## Ideas

- A small map (would need tiles and a vendored map library; works against the
  offline goal unless tiles are cached).
- Mark stops with known changing tables (OSM `changing_table=yes` is already
  read but rarely mapped).
- Estimated time of the next stop given a "stop every 2 hours" rhythm.
- Share the trip between two phones (export / import the saved JSON).
