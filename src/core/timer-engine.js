/**
 * TimerEngine — Pure JS timer logic with no DOM dependencies.
 * Tracks accumulated thinking time for four seats (N, E, S, W).
 * Uses Date.now() deltas for accuracy even when the browser throttles timers.
 */
class TimerEngine {
  static SEATS = ['N', 'E', 'S', 'W'];

  constructor() {
    this.elapsed = { N: 0, E: 0, S: 0, W: 0 };
    this.activeSeat = null;
    this._turnStart = null;
    this._tickInterval = null;
    this._onTick = null;
  }

  /**
   * Set a callback invoked ~every 100ms with current elapsed times.
   * @param {(elapsed: Record<string, number>, activeSeat: string|null) => void} fn
   */
  onTick(fn) {
    this._onTick = fn;
  }

  /**
   * Switch the active seat. Accumulates time for the previous seat.
   * @param {string|null} seat — one of N, E, S, W, or null to pause
   */
  setActive(seat) {
    this._accumulate();
    this.activeSeat = seat;
    this._turnStart = seat ? Date.now() : null;
  }

  /**
   * Reset all timers to zero and clear the active seat.
   */
  reset() {
    this.stop();
    this.elapsed = { N: 0, E: 0, S: 0, W: 0 };
    this.activeSeat = null;
    this._turnStart = null;
    if (this._onTick) {
      this._onTick({ ...this.elapsed }, this.activeSeat);
    }
  }

  /**
   * Start the tick loop.
   */
  start() {
    if (this._tickInterval) return;
    this._tickInterval = setInterval(() => this._tick(), 100);
  }

  /**
   * Stop the tick loop and accumulate any remaining time.
   */
  stop() {
    if (this._tickInterval) {
      clearInterval(this._tickInterval);
      this._tickInterval = null;
    }
    this._accumulate();
  }

  /**
   * Get a snapshot of elapsed times including in-progress turn time.
   * @returns {Record<string, number>}
   */
  snapshot() {
    const snap = { ...this.elapsed };
    if (this.activeSeat && this._turnStart) {
      snap[this.activeSeat] += Date.now() - this._turnStart;
    }
    return snap;
  }

  /** @private */
  _accumulate() {
    if (this.activeSeat && this._turnStart) {
      this.elapsed[this.activeSeat] += Date.now() - this._turnStart;
      this._turnStart = Date.now();
    }
  }

  /** @private */
  _tick() {
    if (this._onTick) {
      this._onTick(this.snapshot(), this.activeSeat);
    }
  }
}
