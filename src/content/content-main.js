/**
 * content-main.js — Orchestrator that wires BBOObserver → TimerEngine → Overlay.
 * Only initializes in the frame that contains .nameBarClass elements.
 * Keeps watching for the table because BBO v3 renders it lazily.
 */
(function () {
  'use strict';

  // Prevent double-initialization
  if (window.__bboTimerInitialized) return;

  let engine = null;
  let overlay = null;
  let observer = null;
  let lastActiveSeat = null;
  let bootObserver = null;

  function init() {
    if (window.__bboTimerInitialized) return true;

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

  function stopWatchingForTable() {
    if (bootObserver) {
      bootObserver.disconnect();
      bootObserver = null;
    }
  }

  function watchForTable() {
    if (bootObserver || window.__bboTimerInitialized || !document.documentElement) {
      return;
    }

    // BBO v3 is an SPA, so the table may appear well after the content script loads.
    bootObserver = new MutationObserver(() => {
      if (init()) {
        stopWatchingForTable();
      }
    });

    bootObserver.observe(document.documentElement, {
      childList: true,
      subtree: true
    });
  }

  if (init()) {
    stopWatchingForTable();
  } else {
    watchForTable();
  }
})();
