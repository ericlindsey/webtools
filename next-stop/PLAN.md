# Next Stop: plan

## Status (v0.1.0)

Works end to end against the real OSRM route and synthetic stops; not yet
tried against live Overpass data or on a phone in a car.

- Planning: editable stops with place search (Nominatim), "start from my
  location", quick destinations (Phoenix, Los Angeles, San Diego, Palm
  Springs), plan & download with progress, saved-trip card with counts.
- Driving: next exit and the one after; chips for the next gas, rest area and
  food (gas warns of a gap over 40 mi after the next station); a strip of the
  next 50 miles; the list of upcoming exits and rest areas with their stops,
  distance and minutes, tap to navigate in Google Maps; Gas / Rest / Food
  filters; direction worked out from movement, with a manual override.
- Off route: banner and nearest saved stops by straight line. "Stops near me"
  queries Overpass live round the current position (also on the planning
  screen, without a trip).
- Keeps the screen on (Screen Wake Lock) while driving; works offline once
  planned; demo drive along the route at 1–120× for trying it at home.

## Before the trip

- [ ] Open it on the phone at home, plan the trip, and check the counts on the
      trip card look sensible (a few hundred gas stations, a few dozen rest
      areas, a few hundred exits).
- [ ] Run the demo drive and check real exits and stations by name on the
      stretches you know (I-40 west of Albuquerque, I-17 into Phoenix).
- [ ] Add it to the home screen; turn off signal and reopen it.
- [ ] Tap a stop and check Google Maps opens in navigation.

## Open questions

- **Which way to Phoenix?** OSRM's fastest route goes through Payson on state
  highways; the default trip has a via point on I-17 (40 mi south of
  Flagstaff) to keep it on I-40 / I-17. Remove it to get the Payson route.
  A via point on a divided highway must snap to the carriageway in the
  direction of travel or the route makes a U-turn; the current one is checked.
- **Where in Southern California?** Default ends in downtown Los Angeles;
  the quick buttons switch the last stop. Replan with the real address.
- **Accessible rest areas.** "Other side" is a guess from geometry: a rest
  area mapped on the far side of a divided highway. One mapped in the median
  or serving both directions from one side may be marked wrongly; it is only
  dimmed, never hidden unless a same-side one is close by.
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
