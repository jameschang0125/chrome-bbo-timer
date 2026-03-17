/**
 * TimerEngine — Pure JS timer logic with no DOM dependencies.
 * Tracks cumulative totals plus per-deal splits for four seats (N, E, S, W).
 * Uses Date.now() deltas for accuracy even when the browser throttles timers.
 */
class TimerEngine {
  static SEATS = ['N', 'E', 'S', 'W'];

  constructor() {
    this.totalElapsed = TimerEngine.createElapsed();
    this.currentDealElapsed = TimerEngine.createElapsed();
    this.lastActionElapsed = TimerEngine.createElapsed();
    this.dealHistory = [];
    this.activeSeat = null;
    this._turnStart = null;
    this._tickInterval = null;
    this._onTick = null;
  }

  static createElapsed() {
    return { N: 0, E: 0, S: 0, W: 0 };
  }

  /**
   * Set a callback invoked ~every 100ms with timer state.
   * @param {(state: { totals: Record<string, number>, currentDeal: Record<string, number>, dealHistory: Array<{label: string|null, elapsed: Record<string, number>}> }, activeSeat: string|null) => void} fn
   */
  onTick(fn) {
    this._onTick = fn;
  }

  /**
   * Switch the active seat. Accumulates time for the previous seat.
   * @param {string|null} seat — one of N, E, S, W, or null to pause
   */
  setActive(seat) {
    this._accumulate(true);
    this.activeSeat = seat;
    this._turnStart = seat ? Date.now() : null;
    this._emitTick();
  }

  /**
   * Archive the current deal and continue with fresh per-deal counters.
   * @param {string|null} label
   */
  finishDeal(label = null) {
    this._accumulate();

    const elapsed = { ...this.currentDealElapsed };
    const hasTime = TimerEngine.SEATS.some((seat) => elapsed[seat] > 0);
    if (hasTime) {
      this.dealHistory.unshift({ label, elapsed });
    }

    this.currentDealElapsed = TimerEngine.createElapsed();
    this.lastActionElapsed = TimerEngine.createElapsed();
    this.activeSeat = null;
    this._turnStart = null;
    this._emitTick();
  }

  /**
   * Reset all totals, current deal state, and history.
   */
  reset() {
    this.totalElapsed = TimerEngine.createElapsed();
    this.currentDealElapsed = TimerEngine.createElapsed();
    this.lastActionElapsed = TimerEngine.createElapsed();
    this.dealHistory = [];
    this.activeSeat = null;
    this._turnStart = null;
    this._emitTick();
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
    const totals = { ...this.totalElapsed };
    const currentDeal = { ...this.currentDealElapsed };
    const actionElapsed = { ...this.lastActionElapsed };
    if (this.activeSeat && this._turnStart) {
      const inFlight = Date.now() - this._turnStart;
      totals[this.activeSeat] += inFlight;
      currentDeal[this.activeSeat] += inFlight;
      actionElapsed[this.activeSeat] = inFlight;
    }
    return {
      totals,
      currentDeal,
      actionElapsed,
      dealHistory: this.dealHistory.map((deal) => ({
        label: deal.label,
        elapsed: { ...deal.elapsed }
      }))
    };
  }

  /** @private */
  _accumulate(finalizeAction = false) {
    if (this.activeSeat && this._turnStart) {
      const elapsed = Date.now() - this._turnStart;
      this.totalElapsed[this.activeSeat] += elapsed;
      this.currentDealElapsed[this.activeSeat] += elapsed;
      if (finalizeAction) {
        this.lastActionElapsed[this.activeSeat] = elapsed;
      }
      this._turnStart = Date.now();
    }
  }

  /** @private */
  _tick() {
    this._emitTick();
  }

  /** @private */
  _emitTick() {
    if (this._onTick) {
      this._onTick(this.snapshot(), this.activeSeat);
    }
  }
}
