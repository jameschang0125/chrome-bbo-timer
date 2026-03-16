/**
 * content-main.js — Orchestrator that wires BBOObserver → TimerEngine → Overlay.
 * Only initializes in the frame that contains .nameBarClass elements.
 * Retries for up to 30 seconds to handle Angular SPA rendering delay.
 */
(function () {
  'use strict';

  // Prevent double-initialization
  if (window.__bboTimerInitialized) return;

  const MAX_WAIT_MS = 30000;
  const RETRY_INTERVAL_MS = 1000;

  let engine = null;
  let overlay = null;
  let observer = null;
  let lastActiveSeat = null;

  function init() {
    // Check if this frame has the BBO table
    const nameBars = document.querySelectorAll('.nameBarClass');
    if (nameBars.length < 4) return false;

    window.__bboTimerInitialized = true;

    engine = new TimerEngine();
    overlay = new Overlay();
    observer = new BBOObserver();

    // Wire: observer detects active player → engine tracks time
    observer.onActiveChange((seat) => {
      if (seat !== lastActiveSeat) {
        lastActiveSeat = seat;
        engine.setActive(seat);
      }
    });

    // Wire: engine ticks → overlay updates display
    engine.onTick((elapsed, activeSeat) => {
      overlay.update(elapsed, activeSeat);
    });

    // Wire: observer detects new board → engine resets
    observer.onNewBoard(() => {
      lastActiveSeat = null;
      engine.reset();
    });

    // Wire: overlay reset button → engine resets
    overlay.onReset(() => {
      lastActiveSeat = null;
      engine.reset();
    });

    // Mount and start
    overlay.mount();
    observer.start();
    engine.start();

    return true;
  }

  // Retry loop: wait for BBO's SPA to render the table
  let waited = 0;
  const retryTimer = setInterval(() => {
    if (init()) {
      clearInterval(retryTimer);
      return;
    }
    waited += RETRY_INTERVAL_MS;
    if (waited >= MAX_WAIT_MS) {
      clearInterval(retryTimer);
      // Not a BBO table frame — silently give up
    }
  }, RETRY_INTERVAL_MS);

  // Also try immediately
  if (init()) {
    clearInterval(retryTimer);
  }
})();
