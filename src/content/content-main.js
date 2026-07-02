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
  const DEBUG_EVENT = 'bbo-timer:debug';
  const SEAT_LABELS = ['N', 'E', 'S', 'W'];
  const MAX_DEBUG_EVENTS = 40;

  let engine = null;
  let overlay = null;
  let observer = null;
  let latestPageState = null;
  let lastObservedSeat = null;
  let lastAppliedSeat = null;
  let currentTableKey = null;
  let currentDealKey = null;
  let currentDealLabel = null;
  let bootObserver = null;
  let tableWasEverActive = false;
  const debugState = {
    hookAttached: false,
    wsHookAttached: false,
    latestPageState: null,
    recentEvents: []
  };



  function seatIdToLabel(seatId) {
    return Number.isInteger(seatId) ? SEAT_LABELS[seatId] || null : null;
  }

  function pushDebug(type, detail = '', source = 'content') {
    debugState.recentEvents.unshift({
      ts: new Date().toLocaleTimeString(),
      source,
      type,
      detail
    });
    if (debugState.recentEvents.length > MAX_DEBUG_EVENTS) {
      debugState.recentEvents.length = MAX_DEBUG_EVENTS;
    }
    window.__bboTimerDebug = debugState;
    if (overlay) {
      overlay.setDebugState(debugState);
    }
  }

  function getBoardLabel(pageState) {
    return pageState && pageState.boardNumber !== null
      ? String(pageState.boardNumber)
      : null;
  }

  function getDebugPageState() {
    if (!debugState.latestPageState) {
      debugState.latestPageState = {
        wsHooked: false,
        wsInCount: 0,
        wsOutCount: 0,
        tableActive: false,
        tableKey: null,
        dealKey: null,
        boardNumber: null,
        whosTurn: null,
        declarer: null,
        dummy: null,
        currentTrick: null
      };
    }

    return debugState.latestPageState;
  }

  function mergePageState(current, incoming) {
    const next = { ...(current || {}) };
    const stickyKeys = ['whosTurn', 'declarer', 'dummy', 'currentTrick', 'nameBarSeats'];

    for (const [key, value] of Object.entries(incoming || {})) {
      if (stickyKeys.includes(key) && (value === null || value === undefined)) {
        continue;
      }
      next[key] = value;
    }

    return next;
  }

  function clearPlayState(pageState) {
    pageState.whosTurn = null;
    pageState.declarer = null;
    pageState.dummy = null;
    pageState.currentTrick = null;
  }

  function syncSeatMapping() {
    if (!observer || !latestPageState?.nameBarSeats) return;

    const seats = latestPageState.nameBarSeats.map((seatId) => seatIdToLabel(seatId));
    if (seats.every(Boolean)) {
      observer.setSeatPositions(seats);
    }
  }

  let openingLeaderDetected = false;
  let lastAuctionSeat = null;

  /**
   * If declarer is unknown when play starts, infer it from the opening lead.
   * In bridge, the opening leader is to the LEFT of the declarer.
   * So declarer = the player to the RIGHT of the leader (previous in clockwise order).
   *
   * The leader is the last seat that was active BEFORE the first card was
   * played (trick -1 → 0) — by the time we see trick 0 the highlight has
   * usually already moved on to the next player (dummy), so using the
   * currently active seat would misidentify the leader.
   */
  function tryInferDeclarerFromLead(currentSeat) {
    if (!latestPageState || openingLeaderDetected) return;
    if (latestPageState.declarer !== null && latestPageState.declarer !== undefined) return;
    if (latestPageState.currentTrick !== 0) return;

    openingLeaderDetected = true;

    const leaderSeat = lastAuctionSeat || currentSeat;
    const leaderIdx = SEAT_LABELS.indexOf(leaderSeat);
    if (leaderIdx < 0) return;

    // Declarer is to the RIGHT of the leader (previous in clockwise N→E→S→W)
    const declarerIdx = (leaderIdx + 3) % 4;  // -1 mod 4
    const dummyIdx = (declarerIdx + 2) % 4;   // partner

    // Store directly in latestPageState so resolveActingSeat can use it
    latestPageState.declarer = declarerIdx;
    latestPageState.dummy = dummyIdx;

    pushDebug('infer-declarer', `leader=${leaderSeat} -> decl=${SEAT_LABELS[declarerIdx]} dummy=${SEAT_LABELS[dummyIdx]}`);
  }

  function resolveActingSeat(seat) {
    if (!seat || !latestPageState) return seat;

    const trick = latestPageState.currentTrick;

    // While bidding (or before play state is known), remember the most recent
    // active seat — when trick 0 appears, that seat was the opening leader.
    if (trick === -1 || trick === null || trick === undefined) {
      lastAuctionSeat = seat;
    }

    // Try to infer declarer from opening lead if unknown
    tryInferDeclarerFromLead(seat);

    const dummySeat = seatIdToLabel(latestPageState.dummy);
    const declarerSeat = seatIdToLabel(latestPageState.declarer);
    const hasPlayRoles = dummySeat && declarerSeat && dummySeat !== declarerSeat;
    // null must NOT count as play: `null >= 0` is true in JS, which would
    // redirect dummy's bidding time to declarer before play state is known.
    const canBePlay = Number.isInteger(trick) && trick >= 0;

    if (
      hasPlayRoles &&
      canBePlay &&
      seat === dummySeat
    ) {
      return declarerSeat;
    }

    return seat;
  }

  function syncDealBoundary() {
    const nextTableKey = latestPageState?.tableKey;
    if (nextTableKey) {
      if (currentTableKey === null) {
        currentTableKey = nextTableKey;
      } else if (nextTableKey !== currentTableKey) {
        pushDebug('table-boundary', `${currentTableKey} -> ${nextTableKey}`);
        finishCurrentDeal();
        currentTableKey = nextTableKey;
        currentDealKey = latestPageState?.dealKey || null;
        currentDealLabel = getBoardLabel(latestPageState);
        return;
      }
    }

    const nextDealKey = latestPageState?.dealKey;
    if (!nextDealKey) return;

    const nextDealLabel = getBoardLabel(latestPageState);

    if (currentDealKey === null) {
      currentDealKey = nextDealKey;
      currentDealLabel = nextDealLabel;
      return;
    }

    if (nextDealKey !== currentDealKey) {
      pushDebug('deal-boundary', `${currentDealKey || '-'} -> ${nextDealKey}`);
      finishCurrentDeal();
      currentDealKey = nextDealKey;
      currentDealLabel = nextDealLabel;
      return;
    }

    // Don't update currentDealLabel mid-deal — the bundled frame may contain
    // the NEXT board's number before the deal boundary is detected.
  }

  function finishCurrentDeal() {
    if (!engine) return;

    pushDebug('finish-deal', currentDealLabel || '-');
    engine.finishDeal(currentDealLabel);
    lastAppliedSeat = null;
    openingLeaderDetected = false;
    lastAuctionSeat = null;

    // Clear stale declarer/dummy so they don't carry into the next deal's bidding
    if (latestPageState) {
      latestPageState.declarer = null;
      latestPageState.dummy = null;
    }

    if (lastObservedSeat) {
      applyActiveSeat(lastObservedSeat);
    }
  }

  function applyActiveSeat(seat) {
    if (!engine) return;

    lastObservedSeat = seat;

    const resolvedSeat = resolveActingSeat(seat);
    if (resolvedSeat !== lastAppliedSeat) {
      lastAppliedSeat = resolvedSeat;
      pushDebug('active-seat', `${seat || '-'} -> ${resolvedSeat || '-'}`);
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

    observer.onBoardChange((boardLabel) => {
      if (latestPageState?.dealKey) return;
      pushDebug('observer-board-change', boardLabel || '-');
      finishCurrentDeal();
      currentDealKey = null;
      currentDealLabel = boardLabel || getBoardLabel(latestPageState);
    });

    // Fallback deal boundary when BBO swaps boards without a clean page-state key.
    observer.onNewBoard(() => {
      if (latestPageState?.dealKey) return;
      pushDebug('observer-new-board', getBoardLabel(latestPageState) || '-');
      finishCurrentDeal();
      currentDealKey = null;
      currentDealLabel = getBoardLabel(latestPageState);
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
      openingLeaderDetected = false;
      lastAuctionSeat = null;
      pushDebug('reset');
      engine.reset();
      currentTableKey = latestPageState?.tableKey || currentTableKey;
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
    window.__bboTimerDebug = debugState;

    // Mount and start
    overlay.mount();
    overlay.setDebugState(debugState);
    engine.start();
    pushDebug('init-complete');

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
    const pageState = getDebugPageState();
    debugState.latestPageState = mergePageState(pageState, event.detail);
    Object.assign(pageState, debugState.latestPageState);
    latestPageState = { ...pageState };
    debugState.latestPageState = latestPageState;
    debugState.wsHookAttached = !!latestPageState.wsHooked;
    syncSeatMapping();
    syncDealBoundary();

    if (overlay) {
      overlay.setDebugState(debugState);
    }

    if (latestPageState?.tableActive) {
      tableWasEverActive = true;
    }

    if (engine && tableWasEverActive && latestPageState?.tableActive === false) {
      applyActiveSeat(null);
    } else if (engine && lastObservedSeat !== null) {
      applyActiveSeat(lastObservedSeat);
    }
  });

  document.addEventListener(DEBUG_EVENT, (event) => {
    const pageState = getDebugPageState();

    if (event.detail.type === 'hook-attached') {
      debugState.hookAttached = true;
    } else if (event.detail.type === 'ws-hook-attached') {
      debugState.wsHookAttached = true;
      pageState.wsHooked = true;
    } else if (event.detail.type === 'ws-in') {
      pageState.wsInCount = (pageState.wsInCount || 0) + 1;
    } else if (event.detail.type === 'ws-out') {
      pageState.wsOutCount = (pageState.wsOutCount || 0) + 1;
    }

    const messageType = event.detail.messageType;
    if (messageType === 'cs_leave_table') {
      pageState.tableActive = false;
      clearPlayState(pageState);
      if (engine) {
        applyActiveSeat(null);
      }
    } else if (messageType === 'cs_spec_table' && !latestPageState?.tableKey) {
      const nextTableKey = (currentTableKey || 0) + 1;
      if (currentTableKey !== null) {
        pushDebug('table-boundary', `${currentTableKey} -> ${nextTableKey}`);
        finishCurrentDeal();
      }
      currentTableKey = nextTableKey;
      currentDealKey = null;
      currentDealLabel = null;
      pageState.tableKey = nextTableKey;
      pageState.tableActive = true;
      clearPlayState(pageState);
    } else if (messageType === 'sc_table_open_complete') {
      pageState.tableActive = true;
    } else if (messageType === 'sc_deal' && !latestPageState?.dealKey) {
      const nextDealKey = (currentDealKey || 0) + 1;
      if (currentDealKey !== null) {
        pushDebug('deal-boundary', `${currentDealKey} -> ${nextDealKey}`);
        finishCurrentDeal();
      }
      currentDealKey = nextDealKey;
      pageState.dealKey = nextDealKey;
      if (event.detail.boardNumber !== null && event.detail.boardNumber !== undefined) {
        pageState.boardNumber = event.detail.boardNumber;
        currentDealLabel = String(event.detail.boardNumber);
      }
    }

    if (overlay) {
      overlay.setDebugState(debugState);
    }

    if (event.detail.type === 'page-state') {
      return;
    }

    const detail = Object.entries(event.detail)
      .filter(([key]) => key !== 'source' && key !== 'type')
      .map(([key, value]) => `${key}=${value}`)
      .join(' ');

    pushDebug(event.detail.type, detail, event.detail.source || 'page-bridge');
  });

  if (init()) {
    stopWatchingForTable();
  } else {
    watchForTable();
  }
})();
