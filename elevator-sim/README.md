# Elevator Simulator

CS 361 In-Class Challenge 10. A browser elevator UI running against fake versions of the lift motor and door controllers.

## Files

- `fake-lift-motor.js`: fake `ElevatorMotorController`.  Same interface as the lift motor API, backed by a physics sim (acceleration, cruise, braking, floor-passed events, e-stop, faults, maintenance mode).
- `fake-door.js`: fake `ElevatorDoorController`.  Same interface as the door API, with timed open/close, obstruction reversal, `SUPERSEDED`, and abort-signal support.
- `elevator-app.js`: the elevator logic and UI.  Only the two constructor lines at the top know about the fakes; swap them for the real controllers and the rest is unchanged.
- `index.html`, `style.css`: page and styling.

Methods prefixed with `sim` (e.g. `simSetObstructed`) are test hooks on the fakes only.  They're used by the "Simulation controls" panel and nothing else.

## Features

- Hall call buttons (up/down) on every floor and a car panel with floor, door open/close, and emergency stop buttons
- Animated car in the shaft and a front view of the sliding doors
- Collective dispatch: keeps moving in one direction while there are requests that way, then reverses
- Direction hold: after picking someone up for a hall call, the car stays committed to that direction for 10 s so they can pick a floor before an opposite-direction caller gets served
- Doors dwell 3 s, reopen on obstruction or on the door-open button, and must be closed before the car moves
- Emergency stop / reset, motor faults (raise, repair, clear), door motor fault, safety chain trip, maintenance mode
- Live status readout and event log

## Run locally

ES modules don't load from `file://`, so serve the folder:

```
python3 -m http.server
```

then open http://localhost:8000.

## Mid-trip pickups

The motor API can't redirect a move in progress (`goToFloor` rejects with `already_moving`).  So when a car call or same-direction hall call comes in for a floor the car is about to pass, the UI calls `stop()` at that floor's braking point (controlled stop decelerates at the normal rate), then levels with a short `goToFloor()`.  Opposite-direction hall calls are skipped until the car comes back that way, and a floor that's too close to stop for gets served on the next pass.
