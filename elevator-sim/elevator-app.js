// @ts-check
import { FakeElevatorMotorController } from './fake-lift-motor.js';
import { FakeElevatorDoorController } from './fake-door.js';

// ---------------------------------------------------------------------------
// Hardware
// In a real elevator, these two lines are the only ones that change.
// Everything except the "Simulation controls" section talks to the public APIs only.
// ---------------------------------------------------------------------------
const motor = new FakeElevatorMotorController();
const door = new FakeElevatorDoorController();

const { floors, floorHeightsMeters } = motor.getConfig();
const lowestFloor = floors[0];
const highestFloor = floors[floors.length - 1];
const DOOR_DWELL_MS = 3000;
// After answering a hall call, how long the car stays committed to that direction
// so the passenger who just boarded can pick a floor before anyone else is served.
const DIRECTION_HOLD_MS = 10000;
const POLL_MS = 100;
const HEIGHT_EPSILON_METERS = 0.01;

const floorLabel = (floor) => String(floor + 1);
const heightOf = (floor) => floorHeightsMeters[floor];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Requests and dispatch (collective control: keep going one way while there
// are requests that way, then turn around)
// ---------------------------------------------------------------------------
const carCalls = new Set();
const upCalls = new Set();
const downCalls = new Set();
/** @type {'up' | 'down' | 'idle'} */
let direction = 'idle';
let openDoorRequested = false;
let closeDoorRequested = false;
let directionHeldUntilMs = 0;

function holdDirection() {
  directionHeldUntilMs = performance.now() + DIRECTION_HOLD_MS;
}

function isHoldingDirection() {
  return direction !== 'idle' && performance.now() < directionHeldUntilMs;
}

function hasRequestAt(floor) {
  return carCalls.has(floor) || upCalls.has(floor) || downCalls.has(floor);
}

function requestsBeyond(heightMeters, towards) {
  return floors.some((floor) =>
    hasRequestAt(floor) &&
    (towards === 'up'
      ? heightOf(floor) > heightMeters + HEIGHT_EPSILON_METERS
      : heightOf(floor) < heightMeters - HEIGHT_EPSILON_METERS)
  );
}

function shouldStopAt(floor) {
  if (carCalls.has(floor)) return true;
  const height = heightOf(floor);
  // Only turn around for an opposite-direction call once nobody is waiting on our current direction.
  const canTurnAround = (towards) => !isHoldingDirection() && !requestsBeyond(height, towards);
  if (direction === 'up') return upCalls.has(floor) || (downCalls.has(floor) && canTurnAround('up'));
  if (direction === 'down') return downCalls.has(floor) || (upCalls.has(floor) && canTurnAround('down'));
  return upCalls.has(floor) || downCalls.has(floor);
}

/** Clear the calls this stop answers, and settle which way we go next. */
function answerCallsAt(floor) {
  carCalls.delete(floor);
  if (direction === 'up' && upCalls.delete(floor)) {
    holdDirection();
    return;
  }
  if (direction === 'down' && downCalls.delete(floor)) {
    holdDirection();
    return;
  }
  if (isHoldingDirection()) return; // someone just boarded going this way; don't turn around on them

  const height = heightOf(floor);
  const moreAbove = requestsBeyond(height, 'up');
  const moreBelow = requestsBeyond(height, 'down');
  // Still someone to serve the way we're headed: keep going, and leave any
  // opposite-direction caller here for when we come back.
  if ((direction === 'up' && moreAbove) || (direction === 'down' && moreBelow)) return;

  // Idle, or nothing left ahead so we turn around here: answer the hall call that matches where we go next.
  if (upCalls.has(floor) && (moreAbove || !downCalls.has(floor))) {
    upCalls.delete(floor);
    direction = 'up';
    holdDirection();
  } else if (downCalls.has(floor)) {
    downCalls.delete(floor);
    direction = 'down';
    holdDirection();
  } else if (direction !== 'idle' && !requestsBeyond(height, direction)) {
    direction = moreAbove ? 'up' : moreBelow ? 'down' : 'idle';
  }
}

/** @returns {{ floor: number, towards: 'up' | 'down' } | null} */
function chooseTarget() {
  const carHeight = motor.getState().positionMeters;
  const floorsAbove = floors.filter((f) => heightOf(f) > carHeight + HEIGHT_EPSILON_METERS); // nearest first
  const floorsBelow = floors.filter((f) => heightOf(f) < carHeight - HEIGHT_EPSILON_METERS).reverse(); // nearest first

  // Stops that suit someone riding this way: car calls and same-direction hall calls, nearest first.
  const nearestRidingUp = floorsAbove.find((f) => carCalls.has(f) || upCalls.has(f));
  const nearestRidingDown = floorsBelow.find((f) => carCalls.has(f) || downCalls.has(f));
  // Opposite-direction hall calls: go to the farthest one, then turn around there.
  const farthestDownCallAbove = [...floorsAbove].reverse().find((f) => downCalls.has(f));
  const farthestUpCallBelow = [...floorsBelow].reverse().find((f) => upCalls.has(f));

  if (direction === 'idle') {
    const pending = floors.filter(hasRequestAt);
    if (pending.length === 0) return null;
    const nearest = pending.reduce((a, b) =>
      Math.abs(heightOf(a) - carHeight) <= Math.abs(heightOf(b) - carHeight) ? a : b
    );
    direction = heightOf(nearest) > carHeight ? 'up' : 'down';
  }

  const goingUp = direction === 'up';
  const ridingAhead = goingUp ? nearestRidingUp : nearestRidingDown;
  if (ridingAhead !== undefined) return { floor: ridingAhead, towards: direction };

  // A passenger just boarded for this direction and hasn't picked a floor yet: wait for them.
  if (isHoldingDirection()) return null;

  const turnaroundAhead = goingUp ? farthestDownCallAbove : farthestUpCallBelow;
  if (turnaroundAhead !== undefined) return { floor: turnaroundAhead, towards: direction };

  const behind = goingUp
    ? nearestRidingDown ?? farthestUpCallBelow
    : nearestRidingUp ?? farthestDownCallAbove;
  if (behind !== undefined) return { floor: behind, towards: goingUp ? 'down' : 'up' };
  return null;
}

function nearestFloorToCar() {
  const carHeight = motor.getState().positionMeters;
  return floors.reduce((a, b) =>
    Math.abs(heightOf(a) - carHeight) <= Math.abs(heightOf(b) - carHeight) ? a : b
  );
}

// ---------------------------------------------------------------------------
// Door sequences
// ---------------------------------------------------------------------------
async function openDoors() {
  for (;;) {
    try {
      await door.open();
      return;
    } catch (error) {
      log(`Door open failed: ${error.code}`, 'warn');
      await sleep(1000); // FAULT: keep retrying until a technician clears it
    }
  }
}

async function holdDoorsOpen(floor) {
  closeDoorRequested = false;
  let dwellUntilMs = performance.now() + DOOR_DWELL_MS;
  while (performance.now() < dwellUntilMs && !closeDoorRequested) {
    if (openDoorRequested || (floor !== null && shouldStopAt(floor))) {
      openDoorRequested = false;
      if (floor !== null) answerCallsAt(floor);
      dwellUntilMs = performance.now() + DOOR_DWELL_MS;
    }
    await sleep(POLL_MS);
  }
}

async function closeDoors(floor) {
  for (;;) {
    closeDoorRequested = false;
    try {
      await door.close();
      return;
    } catch (error) {
      if (error.code === 'FAULT') {
        log('Door close failed: FAULT (retrying)', 'warn');
        await sleep(1000);
        continue;
      }
      // OBSTRUCTED: the door reverses on its own. SUPERSEDED: someone asked it to reopen.
      log(error.code === 'OBSTRUCTED' ? 'Doorway obstructed, reopening' : 'Door reopened on request', 'warn');
      await openDoors();
      await holdDoorsOpen(floor);
    }
  }
}

async function serveFloor(floor) {
  openDoorRequested = false;
  answerCallsAt(floor);
  log(`Stopping at floor ${floorLabel(floor)}`);
  await openDoors();
  await holdDoorsOpen(floor);
  await closeDoors(floor);
}

// ---------------------------------------------------------------------------
// Main control loop
// ---------------------------------------------------------------------------
async function runElevator() {
  for (;;) {
    const { mode, motion } = motor.getState();
    if (mode === 'emergency_stopped' || mode === 'fault' || motion !== 'stopped') {
      await sleep(POLL_MS);
      continue;
    }

    const here = motor.getCurrentFloor();
    if (here === null) openDoorRequested = false; // never open between floors
    if (here !== null && (openDoorRequested || shouldStopAt(here))) {
      await serveFloor(here);
      continue;
    }
    if (!door.isClosed()) {
      await closeDoors(here); // interlock: never move with the doors open
      continue;
    }

    const target = chooseTarget();
    if (!target) {
      if (!isHoldingDirection()) direction = 'idle';
      if (here === null) {
        // Left between floors (e.g. after an emergency stop): level at the nearest floor.
        await moveTo(nearestFloorToCar());
      } else {
        await sleep(POLL_MS);
      }
      continue;
    }

    direction = target.towards;
    await moveTo(target.floor);
  }
}

// ---------------------------------------------------------------------------
// Picking up new requests mid-trip
// The motor API can't change a move in progress, so to stop at a floor that
// was requested after we left, we brake with stop() at that floor's braking
// point, then level the last few centimetres with a short goToFloor().
// ---------------------------------------------------------------------------
const NORMAL_DECEL_METERS_PER_SEC2 = motor.getConfig().maxAccelMetersPerSec2; // stop() brakes at the normal rate
const BRAKE_EARLY_MARGIN_METERS = 0.02; // start braking this far before the exact braking point
const BRAKE_LATE_LIMIT_METERS = 0.1; // past the braking point by more than this: too late, skip the floor

function wantsStopWhilePassing(floor, goingUp) {
  return carCalls.has(floor) || (goingUp ? upCalls : downCalls).has(floor);
}

/** If it's time to brake for a newly requested floor before our destination, returns that floor. */
function floorToBrakeFor(state) {
  if (state.motion === 'stopped' || state.destinationFloor === null) return null;
  const goingUp = state.motion === 'moving_up';
  const speed = Math.abs(state.speedMetersPerSec);
  const stoppingDistance = (speed * speed) / (2 * NORMAL_DECEL_METERS_PER_SEC2);
  const destinationHeight = heightOf(state.destinationFloor);
  const floorsAhead = goingUp ? floors : [...floors].reverse();

  for (const floor of floorsAhead) {
    const gap = goingUp ? heightOf(floor) - state.positionMeters : state.positionMeters - heightOf(floor);
    const beforeDestination = goingUp ? heightOf(floor) < destinationHeight : heightOf(floor) > destinationHeight;
    if (gap <= 0 || !beforeDestination || !wantsStopWhilePassing(floor, goingUp)) continue;
    if (gap < stoppingDistance - BRAKE_LATE_LIMIT_METERS) continue; // can't stop in time; catch it next pass
    // Nearest floor we can still stop for: brake now if we've reached its braking point.
    return gap <= stoppingDistance + BRAKE_EARLY_MARGIN_METERS ? floor : null;
  }
  return null;
}

async function moveTo(floor) {
  directionHeldUntilMs = 0; // the hold only covers waiting at the floor
  let brakingFor = null;
  const unsubscribe = motor.on('stateChanged', (state) => {
    if (brakingFor !== null) return;
    brakingFor = floorToBrakeFor(state);
    if (brakingFor !== null) motor.stop().catch(() => {});
  });

  try {
    await motor.goToFloor(floor);
  } catch (error) {
    if (brakingFor === null) log(`Move to floor ${floorLabel(floor)} failed: ${error.code}`, 'warn');
  } finally {
    unsubscribe();
  }

  if (brakingFor !== null) {
    log(`Picking up new request at floor ${floorLabel(brakingFor)}`);
    await motor.waitForMotion('stopped');
    try {
      await motor.goToFloor(brakingFor); // level with the floor
    } catch (error) {
      log(`Leveling at floor ${floorLabel(brakingFor)} failed: ${error.code}`, 'warn');
    }
  }
}

// ---------------------------------------------------------------------------
// Button handlers
// ---------------------------------------------------------------------------
function carIsParkedAt(floor) {
  return motor.getMotion() === 'stopped' && motor.getCurrentFloor() === floor;
}

function requestDoorOpen() {
  if (motor.getCurrentFloor() === null || motor.getMotion() !== 'stopped') return;
  openDoorRequested = true;
  if (door.getState() === 'closing') door.open().catch(() => {}); // reverse right away
}

function pressCarButton(floor) {
  carCalls.add(floor);
  if (carIsParkedAt(floor)) requestDoorOpen();
}

function pressHallButton(floor, towards) {
  (towards === 'up' ? upCalls : downCalls).add(floor);
  if (carIsParkedAt(floor)) requestDoorOpen();
}

// ---------------------------------------------------------------------------
// DOM setup
// ---------------------------------------------------------------------------
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
const building = $('building');
const shaft = $('shaft');
const shaftCar = $('shaft-car');
const carButtonGrid = $('car-buttons');

const hallButtons = new Map(); // floor -> { up, down }
const carButtons = new Map(); // floor -> button

for (const floor of floors) {
  const row = document.createElement('div');
  row.className = 'floor-row';
  row.innerHTML = `<span class="floor-label">${floorLabel(floor)}</span><span class="hall-buttons"></span>`;
  const buttonHolder = row.querySelector('.hall-buttons');
  const buttons = {};
  for (const towards of ['up', 'down']) {
    const button = document.createElement('button');
    button.className = 'hall-button';
    button.textContent = towards === 'up' ? '▲' : '▼';
    button.setAttribute('aria-label', `Call ${towards} at floor ${floorLabel(floor)}`);
    const unavailable = (towards === 'up' && floor === highestFloor) || (towards === 'down' && floor === lowestFloor);
    if (unavailable) button.style.visibility = 'hidden';
    button.addEventListener('click', () => pressHallButton(floor, towards));
    buttonHolder?.appendChild(button);
    buttons[towards] = button;
  }
  hallButtons.set(floor, buttons);
  building.insertBefore(row, shaft);
}

for (const floor of [...floors].reverse()) {
  const button = document.createElement('button');
  button.className = 'car-button';
  button.textContent = floorLabel(floor);
  button.setAttribute('aria-label', `Floor ${floorLabel(floor)}`);
  button.addEventListener('click', () => pressCarButton(floor));
  carButtons.set(floor, button);
  carButtonGrid.appendChild(button);
}

$('btn-door-open').addEventListener('click', requestDoorOpen);
$('btn-door-close').addEventListener('click', () => { closeDoorRequested = true; });
$('btn-estop').addEventListener('click', () => {
  log('Emergency stop pressed', 'alert');
  motor.emergencyStop();
});
$('btn-reset').addEventListener('click', () => {
  motor.resetEmergencyStop().then(
    () => log('Emergency stop reset'),
    (error) => log(`Reset refused: ${error.message}`, 'warn')
  );
});
$('btn-clear-fault').addEventListener('click', () => {
  motor.clearFault().then(
    () => log('Faults cleared'),
    (error) => log(`clearFault refused: ${error.message}`, 'warn')
  );
});
const maintenanceToggle = /** @type {HTMLInputElement} */ ($('toggle-maintenance'));
maintenanceToggle.addEventListener('change', () => {
  const mode = maintenanceToggle.checked ? 'maintenance' : 'normal';
  motor.setMode(mode).then(
    () => log(`Mode set to ${mode}`),
    (error) => {
      log(`setMode refused: ${error.message}`, 'warn');
      maintenanceToggle.checked = !maintenanceToggle.checked;
    }
  );
});

// ---- Simulation controls (talk to the fakes' sim hooks) ----
const obstructionToggle = /** @type {HTMLInputElement} */ ($('toggle-obstruction'));
obstructionToggle.addEventListener('change', () => door.simSetObstructed(obstructionToggle.checked));
const doorFaultToggle = /** @type {HTMLInputElement} */ ($('toggle-door-fault'));
doorFaultToggle.addEventListener('change', () => {
  door.simSetFault(doorFaultToggle.checked);
  log(doorFaultToggle.checked ? 'SIM: door motor fault on' : 'SIM: door motor fault off', 'sim');
});
$('btn-inject-fault').addEventListener('click', () => {
  const code = /** @type {HTMLSelectElement} */ ($('fault-code')).value;
  log(`SIM: injecting motor fault '${code}'`, 'sim');
  motor.simInjectFault(code);
});
$('btn-fix-cause').addEventListener('click', () => {
  motor.simResolveFaultCauses();
  log('SIM: fault cause repaired (now clearFault() will work)', 'sim');
});
$('btn-safety-chain').addEventListener('click', () => {
  log('SIM: safety chain tripped', 'sim');
  motor.simTripSafetyChain();
});

// ---------------------------------------------------------------------------
// Event log
// ---------------------------------------------------------------------------
const logList = $('log');
function log(message, kind = 'info') {
  const item = document.createElement('li');
  item.className = `log-${kind}`;
  const time = new Date().toLocaleTimeString([], { hour12: false });
  item.innerHTML = `<time>${time}</time> `;
  item.append(message);
  logList.prepend(item);
  while (logList.children.length > 60) logList.lastElementChild?.remove();
}

motor.on('floorPassed', ({ floor }) => log(`Passed floor ${floorLabel(floor)}`, 'motor'));
motor.on('arrived', ({ floor }) => log(`Arrived at floor ${floorLabel(floor)}`, 'motor'));
motor.on('faultRaised', ({ fault }) => log(`FAULT ${fault.code}: ${fault.message}`, 'alert'));
motor.on('emergencyStopped', ({ reason }) => log(`Emergency stopped (reason: ${reason})`, 'alert'));
let lastDoorState = door.getState();
door.onChange(({ state }) => {
  if (state === lastDoorState) return;
  lastDoorState = state;
  log(`Door ${state}`, 'door');
});

// ---------------------------------------------------------------------------
// Rendering (reads state through the public APIs every frame)
// ---------------------------------------------------------------------------
const doorLeft = $('door-left');
const doorRight = $('door-right');
const shaftLeft = $('shaft-door-left');
const shaftRight = $('shaft-door-right');
const topHeight = heightOf(highestFloor) - heightOf(lowestFloor);
const statusList = $('status');

function arrowFor(motion) {
  if (motion === 'moving_up' || (motion === 'stopped' && direction === 'up')) return '▲';
  if (motion === 'moving_down' || (motion === 'stopped' && direction === 'down')) return '▼';
  return '';
}

function render() {
  const state = motor.getState();
  const doorStatus = door.getStatus();
  const shownFloor = state.currentFloor ?? nearestFloorToCar();
  const arrow = arrowFor(state.motion);

  // Car in the shaft
  const rowHeight = shaft.clientHeight / floors.length;
  const fraction = (state.positionMeters - heightOf(lowestFloor)) / topHeight;
  shaftCar.style.bottom = `${fraction * rowHeight * (floors.length - 1) + 4}px`;
  shaftCar.style.height = `${rowHeight - 8}px`;

  // Doors (big view + the little car in the shaft)
  const slide = doorStatus.percentOpen * 0.96;
  doorLeft.style.transform = `translateX(-${slide}%)`;
  doorRight.style.transform = `translateX(${slide}%)`;
  shaftLeft.style.transform = `translateX(-${slide}%)`;
  shaftRight.style.transform = `translateX(${slide}%)`;
  $('landing-sign').textContent = state.currentFloor === null ? 'Hoistway' : `Floor ${floorLabel(state.currentFloor)}`;
  $('landing').classList.toggle('between-floors', state.currentFloor === null);
  $('obstruction').hidden = !obstructionToggle.checked;
  $('door-caption').textContent = `${doorStatus.state} · ${Math.round(doorStatus.percentOpen)}% open`;

  // Floor indicators
  for (const id of ['indicator-floor', 'cop-floor']) $(id).textContent = floorLabel(shownFloor);
  for (const id of ['indicator-arrow', 'cop-arrow']) $(id).textContent = arrow;

  // Button lamps
  for (const [floor, buttons] of hallButtons) {
    buttons.up.classList.toggle('lit', upCalls.has(floor));
    buttons.down.classList.toggle('lit', downCalls.has(floor));
  }
  for (const [floor, button] of carButtons) button.classList.toggle('lit', carCalls.has(floor));

  // Alerts
  const banner = $('alert-banner');
  if (state.mode === 'emergency_stopped') {
    banner.hidden = false;
    banner.textContent = state.activeFaults.length
      ? 'EMERGENCY STOP: clear the faults, then reset the emergency stop.'
      : 'EMERGENCY STOP: car halted. Press "Reset emergency stop" to resume.';
  } else if (state.mode === 'fault') {
    banner.hidden = false;
    banner.textContent = `MOTOR FAULT: ${state.activeFaults.map((f) => f.code).join(', ')}. Repair the cause, then clear the fault.`;
  } else if (doorFaultToggle.checked) {
    banner.hidden = false;
    banner.textContent = 'DOOR FAULT: door motor not responding.';
  } else {
    banner.hidden = true;
  }
  $('btn-reset').toggleAttribute('disabled', state.mode !== 'emergency_stopped');
  $('btn-clear-fault').toggleAttribute('disabled', state.activeFaults.length === 0);
  maintenanceToggle.disabled = state.motion !== 'stopped' || state.mode === 'emergency_stopped' || state.mode === 'fault';

  // Status readout
  const pending = (set) => [...set].sort((a, b) => a - b).map(floorLabel).join(', ') || '—';
  const rows = [
    ['Mode', state.mode],
    ['Motion', state.motion],
    ['Direction', direction],
    ['Position', `${state.positionMeters.toFixed(2)} m`],
    ['Speed', `${state.speedMetersPerSec.toFixed(2)} m/s`],
    ['Brake', state.brakeEngaged ? 'engaged' : 'released'],
    ['Destination', state.destinationFloor === null ? '—' : floorLabel(state.destinationFloor)],
    ['Door', `${doorStatus.state} (${Math.round(doorStatus.percentOpen)}%)`],
    ['Faults', state.activeFaults.map((f) => f.code).join(', ') || 'none'],
    ['Car calls', pending(carCalls)],
    ['Hall up', pending(upCalls)],
    ['Hall down', pending(downCalls)],
  ];
  statusList.innerHTML = rows.map(([name, value]) => `<dt>${name}</dt><dd>${value}</dd>`).join('');

  requestAnimationFrame(render);
}

log('Elevator ready at floor ' + floorLabel(motor.getCurrentFloor() ?? lowestFloor));
requestAnimationFrame(render);
runElevator();
