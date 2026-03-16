/**
 * content-main.js — Orchestrator that wires BBOObserver → TimerEngine → Overlay.
 * Only initializes in the frame that contains .nameBarClass elements.
 * Keeps watching for the table because BBO v3 renders it lazily.
 */
(function () {
  'use strict';

  // Prevent double-initialization
  if (window.__bboTimerInitialized) return;

  const PAGE_STATE_EVENT = 'bbo-timer:page-state';
  const SEAT_LABELS = ['N', 'E', 'S', 'W'];

  let engine = null;
  let overlay = null;
  let observer = null;
  let latestPageState = null;
  let lastObservedSeat = null;
  let lastAppliedSeat = null;
  let currentDealKey = null;
  let currentDealLabel = null;
  let bootObserver = null;

  function injectPageBridge() {
    if (window.__bboTimerPageBridgeInjected || !document.documentElement) return;

    window.__bboTimerPageBridgeInjected = true;

    const script = document.createElement('script');
    script.src = chrome.runtime.getURL('src/content/page-state-bridge.js');
    script.onload = () => script.remove();
    (document.head || document.documentElement).appendChild(script);
  }

  function seatIdToLabel(seatId) {
    return Number.isInteger(seatId) ? SEAT_LABELS[seatId] || null : null;
  }

  function getBoardLabel(pageState) {
    return pageState && pageState.boardNumber !== null
      ? String(pageState.boardNumber)
      : null;
  }

  function syncSeatMapping() {
    if (!observer || !latestPageState?.nameBarSeats) return;

    const seats = latestPageState.nameBarSeats.map((seatId) => seatIdToLabel(seatId));
    if (seats.every(Boolean)) {
      observer.setSeatPositions(seats);
    }
  }

  function resolveActingSeat(seat) {
    if (!seat || !latestPageState) return seat;

    const dummySeat = seatIdToLabel(latestPageState.dummy);
    const declarerSeat = seatIdToLabel(latestPageState.declarer);

    if (
      latestPageState.currentTrick >= 0 &&
      dummySeat &&
      declarerSeat &&
      seat === dummySeat
    ) {
      return declarerSeat;
    }

    return seat;
  }

  function syncDealBoundary() {
    const nextDealKey = latestPageState?.dealKey;
    if (!nextDealKey) return;

    const nextDealLabel = getBoardLabel(latestPageState);

    if (currentDealKey === null) {
      currentDealKey = nextDealKey;
      currentDealLabel = nextDealLabel;
      return;
    }

    if (nextDealKey !== currentDealKey) {
      if (engine) {
        engine.finishDeal(currentDealLabel);
      }
      lastAppliedSeat = null;
      currentDealKey = nextDealKey;
      currentDealLabel = nextDealLabel;

      if (engine && lastObservedSeat) {
        applyActiveSeat(lastObservedSeat);
      }
      return;
    }

    if (nextDealLabel !== null) {
      currentDealLabel = nextDealLabel;
    }
  }

  function applyActiveSeat(seat) {
    if (!engine) return;

    lastObservedSeat = seat;

    const resolvedSeat = resolveActingSeat(seat);
    if (resolvedSeat !== lastAppliedSeat) {
      lastAppliedSeat = resolvedSeat;
      engine.setActive(resolvedSeat);
    }
  }

  function init() {
    if (window.__bboTimerInitialized) return true;

    // Check if this frame has the BBO table
    const nameBars = document.querySelectorAll('.nameBarClass');
    if (nameBars.length < 4) return false;

    const nextEngine = new TimerEngine();
    const nextOverlay = new Overlay();
    const nextObserver = new BBOObserver();

    engine = nextEngine;
    overlay = nextOverlay;
    observer = nextObserver;
    syncSeatMapping();
    syncDealBoundary();

    // Wire: observer detects active player → engine tracks time
    observer.onActiveChange((seat) => {
      applyActiveSeat(seat);
    });

    // Wire: engine ticks → overlay updates display
    engine.onTick((state, activeSeat) => {
      overlay.update(state, activeSeat);
    });

    // Wire: overlay reset button → engine resets
    overlay.onReset(() => {
      const activeSeat = lastObservedSeat;
      lastObservedSeat = null;
      lastAppliedSeat = null;
      engine.reset();
      currentDealKey = latestPageState?.dealKey || null;
      currentDealLabel = getBoardLabel(latestPageState);

      if (activeSeat) {
        applyActiveSeat(activeSeat);
      }
    });

    if (!observer.start()) {
      engine = null;
      overlay = null;
      observer = null;
      return false;
    }

    window.__bboTimerInitialized = true;

    // Mount and start
    overlay.mount();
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

  document.addEventListener(PAGE_STATE_EVENT, (event) => {
    latestPageState = event.detail;
    syncSeatMapping();
    syncDealBoundary();

    if (engine && lastObservedSeat !== null) {
      applyActiveSeat(lastObservedSeat);
    }
  });

  injectPageBridge();

  if (init()) {
    stopWatchingForTable();
  } else {
    watchForTable();
  }
})();
