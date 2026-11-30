// @ts-check
/**
 * FAKE elevator door controller.
 *
 * Implements the same public interface as ElevatorDoorController (door_api.js),
 * but animates a simulated door instead of driving real hardware.
 *
 * Methods whose names start with `sim` are test hooks for the simulation only.
 * The real controller doesn't have them, and the elevator logic never calls them.
 */

const DEFAULT_TRAVEL_TIME_MS = 2500; // fully closed to fully open
const TICK_MS = 20;
// When something is in the doorway, the closing doors hit it at about this point.
const OBSTRUCTION_HIT_PERCENT_OPEN = 60;

function doorError(code, message) {
  const error = /** @type {Error & { code: string }} */ (new Error(message));
  error.code = code;
  return error;
}

export class FakeElevatorDoorController {
  constructor({ travelTimeMs = DEFAULT_TRAVEL_TIME_MS } = {}) {
    this._percentPerMs = 100 / travelTimeMs;
    this._state = 'closed';
    this._percentOpen = 0;
    this._waiters = []; // { target: 'open' | 'closed', resolve, reject }
    this._obstructed = false;
    this._faulted = false;
    this._listeners = new Set();
    this._lastTickMs = performance.now();
    this._timer = setInterval(() => this._tick(), TICK_MS);
  }

  // ---- State queries (synchronous, no side effects) ----

  getState() {
    return this._state;
  }

  getPercentOpen() {
    return this._percentOpen;
  }

  getPercentClosed() {
    return 100 - this._percentOpen;
  }

  getStatus() {
    return Object.freeze({ state: this._state, percentOpen: this._percentOpen });
  }

  isOpen() {
    return this._state === 'open';
  }

  isClosed() {
    return this._state === 'closed';
  }

  isMoving() {
    return this._state === 'opening' || this._state === 'closing';
  }

  // ---- Control ----

  open(options = {}) {
    return this._command('open', options);
  }

  close(options = {}) {
    return this._command('closed', options);
  }

  // ---- Observation ----

  onChange(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  // ---- Simulation hooks (fake only) ----

  /** Put something in (or take it out of) the doorway. */
  simSetObstructed(isObstructed) {
    this._obstructed = isObstructed;
  }

  /**
   * Simulate a door motor fault. Pending and new commands reject with FAULT and the
   * door freezes where it is. Clearing the fault lets it finish whatever it was doing.
   */
  simSetFault(isFaulted) {
    this._faulted = isFaulted;
    if (isFaulted) this._rejectWaiters(() => true, 'FAULT', 'Door motor fault');
    this._notify();
  }

  simDispose() {
    clearInterval(this._timer);
  }

  // ---- Internals ----

  /** @param {'open' | 'closed'} target */
  _command(target, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this._faulted) return Promise.reject(doorError('FAULT', 'Door motor fault'));
    if (this._state === target) return Promise.resolve();

    const commandName = target === 'open' ? 'open()' : 'close()';
    this._rejectWaiters((w) => w.target !== target, 'SUPERSEDED', `Superseded by ${commandName}`);
    this._setState(target === 'open' ? 'opening' : 'closing');

    const done = new Promise((resolve, reject) => this._waiters.push({ target, resolve, reject }));
    if (!signal) return done;

    // The signal cancels only our wait; the door keeps moving.
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      done.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }

  _tick() {
    const nowMs = performance.now();
    const elapsedMs = Math.min(nowMs - this._lastTickMs, 100);
    this._lastTickMs = nowMs;
    if (this._faulted || !this.isMoving()) return;

    const delta = elapsedMs * this._percentPerMs;
    if (this._state === 'opening') {
      this._percentOpen = Math.min(100, this._percentOpen + delta);
      if (this._percentOpen === 100) {
        this._state = 'open';
        this._resolveWaiters('open');
      }
    } else {
      this._percentOpen = Math.max(0, this._percentOpen - delta);
      if (this._obstructed && this._percentOpen <= OBSTRUCTION_HIT_PERCENT_OPEN) {
        this._state = 'opening'; // safety edge: reverse back to open
        this._rejectWaiters((w) => w.target === 'closed', 'OBSTRUCTED', 'Doorway obstructed; reopening');
      } else if (this._percentOpen === 0) {
        this._state = 'closed';
        this._resolveWaiters('closed');
      }
    }
    this._notify();
  }

  _setState(state) {
    if (this._state === state) return;
    this._state = state;
    this._notify();
  }

  _resolveWaiters(target) {
    const done = this._waiters.filter((w) => w.target === target);
    this._waiters = this._waiters.filter((w) => w.target !== target);
    done.forEach((w) => w.resolve());
  }

  _rejectWaiters(shouldReject, code, message) {
    const rejected = this._waiters.filter(shouldReject);
    this._waiters = this._waiters.filter((w) => !shouldReject(w));
    rejected.forEach((w) => w.reject(doorError(code, message)));
  }

  _notify() {
    const status = this.getStatus();
    for (const listener of this._listeners) {
      try {
        listener(status);
      } catch (error) {
        console.error('Door listener threw', error);
      }
    }
  }
}
