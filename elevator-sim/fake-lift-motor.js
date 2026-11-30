// @ts-check
/**
 * FAKE elevator lift motor controller.
 *
 * Implements the same public interface as ElevatorMotorController (lift_motor_api.js),
 * but drives a simulated car with a simple physics model instead of real hardware.
 *
 * Methods whose names start with `sim` are test hooks for the simulation only.
 * The real controller doesn't have them, and the elevator logic never calls them.
 */

export const DEFAULT_CONFIG = {
  floors: [0, 1, 2, 3, 4, 5],
  floorHeightsMeters: { 0: 0, 1: 3.5, 2: 7, 3: 10.5, 4: 14, 5: 17.5 },
  maxSpeedMetersPerSec: 1.5,
  maxAccelMetersPerSec2: 0.8,
  maxEmergencyDecelMetersPerSec2: 3,
};

const TICK_MS = 20;
const MAINTENANCE_SPEED_METERS_PER_SEC = 0.4;
const LEVEL_TOLERANCE_METERS = 0.005; // how close counts as "at" a floor
const CREEP_SPEED_METERS_PER_SEC = 0.05; // minimum final-approach speed so the car doesn't crawl forever
const EVENT_NAMES = ['stateChanged', 'floorPassed', 'arrived', 'faultRaised', 'emergencyStopped'];

const FAULT_MESSAGES = {
  overspeed: 'Car exceeded rated speed',
  overcurrent: 'Motor drive overcurrent',
  overtemperature: 'Motor overtemperature',
  encoder_lost: 'Position encoder signal lost',
  brake_failure: 'Brake failed to hold',
  position_drift: 'Position drifted from encoder reading',
};

function controllerError(code, message) {
  const error = /** @type {Error & { code: string }} */ (new Error(message));
  error.code = code;
  return error;
}

export class FakeElevatorMotorController {
  constructor(config = DEFAULT_CONFIG) {
    this._config = Object.freeze({
      ...config,
      floors: Object.freeze([...config.floors]),
      floorHeightsMeters: Object.freeze({ ...config.floorHeightsMeters }),
    });
    this._positionMeters = this._heightOf(this._config.floors[0]);
    this._speedMetersPerSec = 0; // signed: positive = up
    this._motion = 'stopped';
    this._mode = 'normal';
    this._brakeEngaged = true;
    this._destinationFloor = null;
    this._targetHeightMeters = null;
    this._speedLimit = this._config.maxSpeedMetersPerSec;
    this._stopping = null; // null | 'controlled' | 'emergency'
    this._latchedFaults = [];
    this._activeFaultCauses = new Set();
    this._pendingMove = null; // { resolve, reject, cleanup } for the current goToFloor()
    this._motionWaiters = [];
    this._listeners = Object.fromEntries(EVENT_NAMES.map((name) => [name, new Set()]));
    this._lastTickMs = performance.now();
    this._timer = setInterval(() => this._tick(), TICK_MS);
  }

  // ---- State (read-only, synchronous) ------------------------------------

  getState() {
    return Object.freeze({
      motion: this._motion,
      mode: this._mode,
      currentFloor: this.getCurrentFloor(),
      destinationFloor: this._destinationFloor,
      positionMeters: this._positionMeters,
      speedMetersPerSec: this._speedMetersPerSec,
      brakeEngaged: this._brakeEngaged,
      activeFaults: Object.freeze([...this._latchedFaults]),
      timestampMs: Date.now(),
    });
  }

  getMotion() {
    return this._motion;
  }

  getDestinationFloor() {
    return this._destinationFloor;
  }

  getCurrentFloor() {
    const floor = this._config.floors.find(
      (f) => Math.abs(this._heightOf(f) - this._positionMeters) <= LEVEL_TOLERANCE_METERS
    );
    return floor ?? null;
  }

  getConfig() {
    return this._config;
  }

  // ---- Control (async, reject with ControllerError) ----------------------

  goToFloor(floor, options = {}) {
    if (!this._config.floors.includes(floor)) {
      return Promise.reject(controllerError('invalid_floor', `No such floor: ${floor}`));
    }
    if (this._mode === 'emergency_stopped' || this._mode === 'fault') {
      return Promise.reject(controllerError('invalid_mode', `Cannot move in mode '${this._mode}'`));
    }
    if (this._motion !== 'stopped') {
      return Promise.reject(controllerError('already_moving', 'A move is already in progress'));
    }
    const { signal } = options;
    if (signal?.aborted) {
      return Promise.reject(controllerError('aborted', 'Move aborted'));
    }

    const targetHeight = this._heightOf(floor);
    if (Math.abs(targetHeight - this._positionMeters) <= LEVEL_TOLERANCE_METERS) {
      this._positionMeters = targetHeight;
      this._emit('arrived', { floor });
      return Promise.resolve();
    }

    let speedLimit = this._config.maxSpeedMetersPerSec;
    if (options.maxSpeedMetersPerSec !== undefined) {
      speedLimit = Math.min(speedLimit, Math.max(CREEP_SPEED_METERS_PER_SEC, options.maxSpeedMetersPerSec));
    }
    if (this._mode === 'maintenance') {
      speedLimit = Math.min(speedLimit, MAINTENANCE_SPEED_METERS_PER_SEC);
    }

    this._destinationFloor = floor;
    this._targetHeightMeters = targetHeight;
    this._speedLimit = speedLimit;
    this._stopping = null;
    this._brakeEngaged = false;

    const movePromise = new Promise((resolve, reject) => {
      const onAbort = () => {
        this._failPendingMove('aborted', 'Move aborted');
        this._beginStop('controlled');
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this._pendingMove = { resolve, reject, cleanup: () => signal?.removeEventListener('abort', onAbort) };
    });
    this._setMotion(targetHeight > this._positionMeters ? 'moving_up' : 'moving_down');
    this._emitState();
    return movePromise;
  }

  stop() {
    if (this._motion === 'stopped') return Promise.resolve();
    this._failPendingMove('interrupted', 'Move interrupted by stop()');
    this._beginStop('controlled');
    this._emitState();
    return this.waitForMotion('stopped').then(() => {});
  }

  emergencyStop() {
    this._emergencyStop('command');
    return this.waitForMotion('stopped').then(() => {});
  }

  resetEmergencyStop() {
    if (this._mode !== 'emergency_stopped') {
      return Promise.reject(controllerError('invalid_mode', 'Not emergency stopped'));
    }
    if (this._latchedFaults.length > 0) {
      return Promise.reject(controllerError('invalid_mode', 'Faults remain; clear them first'));
    }
    if (this._motion !== 'stopped') {
      return Promise.reject(controllerError('invalid_mode', 'Car is still moving'));
    }
    this._mode = 'normal';
    this._emitState();
    return Promise.resolve();
  }

  clearFault() {
    if (this._activeFaultCauses.size > 0) {
      const causes = [...this._activeFaultCauses].join(', ');
      return Promise.reject(controllerError('faulted', `Fault still active: ${causes}`));
    }
    this._latchedFaults = [];
    if (this._mode === 'fault') this._mode = 'normal';
    this._emitState();
    return Promise.resolve();
  }

  setMode(mode) {
    if (mode !== 'normal' && mode !== 'maintenance') {
      return Promise.reject(controllerError('invalid_mode', `Unknown mode: ${mode}`));
    }
    if (this._motion !== 'stopped') {
      return Promise.reject(controllerError('invalid_mode', 'Car must be stopped to change mode'));
    }
    if (this._mode === 'emergency_stopped' || this._mode === 'fault') {
      return Promise.reject(controllerError('invalid_mode', `Cannot leave '${this._mode}' with setMode()`));
    }
    this._mode = mode;
    this._emitState();
    return Promise.resolve();
  }

  // ---- Events ------------------------------------------------------------

  on(event, listener) {
    if (!this._listeners[event]) throw new Error(`Unknown event: ${event}`);
    this._listeners[event].add(listener);
    return () => this._listeners[event].delete(listener);
  }

  waitForMotion(motion, options = {}) {
    if (this._motion === motion) return Promise.resolve(this.getState());
    return new Promise((resolve, reject) => {
      const waiter = { motion, resolve, timer: /** @type {any} */ (null) };
      if (options.timeoutMs !== undefined) {
        waiter.timer = setTimeout(() => {
          this._motionWaiters = this._motionWaiters.filter((w) => w !== waiter);
          reject(controllerError('timeout', `Timed out waiting for motion '${motion}'`));
        }, options.timeoutMs);
      }
      this._motionWaiters.push(waiter);
    });
  }

  // ---- Simulation hooks (fake only) --------------------------------------

  /** Simulate a hardware fault. It stays "active" until simResolveFaultCauses(). */
  simInjectFault(code = 'overspeed') {
    this._activeFaultCauses.add(code);
    this._raiseFault(code);
  }

  /** Simulate a technician fixing whatever caused the faults. clearFault() will now succeed. */
  simResolveFaultCauses() {
    this._activeFaultCauses.clear();
  }

  /** Simulate the hardware safety chain opening (e.g. a hoistway door forced open). */
  simTripSafetyChain() {
    this._emergencyStop('safety_chain');
  }

  simDispose() {
    clearInterval(this._timer);
  }

  // ---- Internals ---------------------------------------------------------

  _heightOf(floor) {
    return this._config.floorHeightsMeters[floor];
  }

  _emergencyStop(reason) {
    this._mode = 'emergency_stopped';
    this._brakeEngaged = true;
    this._failPendingMove('interrupted', 'Move interrupted by emergency stop');
    this._beginStop('emergency');
    this._emit('emergencyStopped', { reason });
    this._emitState();
  }

  _raiseFault(code) {
    const fault = Object.freeze({ code, message: FAULT_MESSAGES[code] ?? code, timestampMs: Date.now() });
    this._latchedFaults.push(fault);
    if (this._mode !== 'emergency_stopped') this._mode = 'fault';
    this._brakeEngaged = true;
    this._failPendingMove('faulted', `Fault: ${fault.message}`);
    this._beginStop('emergency');
    this._emit('faultRaised', { fault });
    this._emit('emergencyStopped', { reason: 'fault' });
    this._emitState();
  }

  _beginStop(kind) {
    if (this._motion === 'stopped') return;
    if (kind === 'emergency' || this._stopping !== 'emergency') this._stopping = kind;
    this._destinationFloor = null;
    this._targetHeightMeters = null;
  }

  _failPendingMove(code, message) {
    const move = this._pendingMove;
    if (!move) return;
    this._pendingMove = null;
    move.cleanup();
    move.reject(controllerError(code, message));
  }

  _resolvePendingMove() {
    const move = this._pendingMove;
    if (!move) return;
    this._pendingMove = null;
    move.cleanup();
    move.resolve();
  }

  _setMotion(motion) {
    if (this._motion === motion) return;
    this._motion = motion;
    const ready = this._motionWaiters.filter((w) => w.motion === motion);
    this._motionWaiters = this._motionWaiters.filter((w) => w.motion !== motion);
    for (const waiter of ready) {
      clearTimeout(waiter.timer);
      waiter.resolve(this.getState());
    }
  }

  _tick() {
    const nowMs = performance.now();
    const dt = Math.min((nowMs - this._lastTickMs) / 1000, 0.1);
    this._lastTickMs = nowMs;
    if (this._motion === 'stopped') return;

    if (this._stopping) {
      this._stepStopping(dt);
    } else {
      this._stepTowardTarget(dt);
    }
    if (this._motion !== 'stopped') this._emitState();
  }

  _stepTowardTarget(dt) {
    const accel = this._config.maxAccelMetersPerSec2;
    const remaining = this._targetHeightMeters - this._positionMeters;
    const direction = Math.sign(remaining);
    // Fastest speed from which we can still brake to a stop exactly at the target.
    const brakingSpeed = Math.max(Math.sqrt(2 * accel * Math.abs(remaining)), CREEP_SPEED_METERS_PER_SEC);
    const speed = Math.min(this._speedLimit, Math.abs(this._speedMetersPerSec) + accel * dt, brakingSpeed);
    const step = speed * dt;

    if (step >= Math.abs(remaining)) {
      const floor = this._destinationFloor;
      this._moveTo(this._targetHeightMeters, true);
      this._finishStop();
      this._emit('arrived', { floor });
      this._resolvePendingMove();
    } else {
      this._speedMetersPerSec = direction * speed;
      this._moveTo(this._positionMeters + direction * step, false);
    }
  }

  _stepStopping(dt) {
    const decel = this._stopping === 'emergency'
      ? this._config.maxEmergencyDecelMetersPerSec2
      : this._config.maxAccelMetersPerSec2;
    const direction = this._motion === 'moving_up' ? 1 : -1;
    const speed = Math.max(0, Math.abs(this._speedMetersPerSec) - decel * dt);
    if (speed === 0) {
      this._finishStop();
      return;
    }
    this._speedMetersPerSec = direction * speed;
    this._moveTo(this._positionMeters + direction * speed * dt, false);
  }

  _moveTo(newPositionMeters, stoppingThere) {
    const previous = this._positionMeters;
    this._positionMeters = newPositionMeters;
    for (const floor of this._config.floors) {
      const height = this._heightOf(floor);
      const crossedUp = previous < height && height <= newPositionMeters;
      const crossedDown = newPositionMeters <= height && height < previous;
      const isFinalStop = stoppingThere && height === newPositionMeters;
      if ((crossedUp || crossedDown) && !isFinalStop) this._emit('floorPassed', { floor });
    }
  }

  _finishStop() {
    this._speedMetersPerSec = 0;
    this._brakeEngaged = true;
    this._stopping = null;
    this._destinationFloor = null;
    this._targetHeightMeters = null;
    this._setMotion('stopped');
    this._emitState();
  }

  _emitState() {
    this._emit('stateChanged', this.getState());
  }

  _emit(event, payload) {
    for (const listener of this._listeners[event]) {
      try {
        listener(payload);
      } catch (error) {
        console.error(`Listener for '${event}' threw`, error);
      }
    }
  }
}
