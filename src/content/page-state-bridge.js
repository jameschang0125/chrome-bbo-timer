(() => {
  'use strict';

  if (window.__bboTimerPageBridgeLoaded) return;
  window.__bboTimerPageBridgeLoaded = true;

  const EVENT_NAME = 'bbo-timer:page-state';
  const DEBUG_EVENT_NAME = 'bbo-timer:debug';
  const MAX_SEARCH_DEPTH = 10;
  const MAX_KEYS_PER_OBJECT = 80;
  const MAX_ITEMS_PER_ARRAY = 80;

  let hookedDealViewer = null;
  let lastDealRef = null;
  let lastBoardNumber = null;
  let dealSequence = 0;

  function isObject(value) {
    return !!value && (typeof value === 'object' || typeof value === 'function');
  }

  function isDomNode(value) {
    return !!value && typeof value === 'object' && typeof value.nodeType === 'number';
  }

  function isSeatId(value) {
    return Number.isInteger(value) && value >= 0 && value <= 3;
  }

  function isSeatOrNone(value) {
    return Number.isInteger(value) && value >= -1 && value <= 3;
  }

  function isDealLike(value) {
    return (
      isObject(value) &&
      isSeatOrNone(value.whosTurn) &&
      isSeatOrNone(value.declarer) &&
      isSeatOrNone(value.dummy) &&
      Number.isInteger(value.currentTrick)
    );
  }

  function getBoardNumber(deal) {
    return Number.isInteger(deal?.boardNumber) ? deal.boardNumber : null;
  }

  function emitDebug(type, detail = {}) {
    document.dispatchEvent(new CustomEvent(DEBUG_EVENT_NAME, {
      detail: { source: 'page-bridge', type, ...detail }
    }));
  }

  function getNgContext(element) {
    if (!element) return null;

    for (const key of Object.getOwnPropertyNames(element)) {
      if (key.startsWith('__ngContext__')) {
        return element[key];
      }
    }

    return null;
  }

  function addContextFromAncestors(element, roots, seenContexts) {
    let current = element;
    let depth = 0;

    while (current && depth < 12) {
      const context = getNgContext(current);
      if (context && !seenContexts.has(context)) {
        seenContexts.add(context);
        roots.push(context);
      }
      current = current.parentElement;
      depth += 1;
    }
  }

  function getGraphChildren(value) {
    if (!isObject(value) || isDomNode(value)) return [];

    if (Array.isArray(value)) {
      return value.slice(0, MAX_ITEMS_PER_ARRAY);
    }

    const preferredKeys = [
      'deal',
      'game',
      'dealViewer',
      'bridgeTableService',
      'currentBridgeTable',
      'dealManagementService',
      'child_mainDiv',
      'child_componentDiv'
    ];
    const keys = [];

    for (const key of preferredKeys) {
      if (key in value) {
        keys.push(key);
      }
    }

    for (const key of Object.keys(value)) {
      if (keys.length >= MAX_KEYS_PER_OBJECT) break;
      if (!keys.includes(key)) {
        keys.push(key);
      }
    }

    return keys.map((key) => value[key]);
  }

  function findInGraph(roots, predicate) {
    const queue = roots
      .filter(isObject)
      .map((value) => ({ value, depth: 0 }));
    const seen = new WeakSet();

    while (queue.length) {
      const { value, depth } = queue.shift();

      if (!isObject(value) || isDomNode(value) || seen.has(value)) {
        continue;
      }
      seen.add(value);

      if (predicate(value)) {
        return value;
      }

      if (depth >= MAX_SEARCH_DEPTH) {
        continue;
      }

      for (const child of getGraphChildren(value)) {
        if (isObject(child) && !seen.has(child)) {
          queue.push({ value: child, depth: depth + 1 });
        }
      }
    }

    return null;
  }

  function getSearchRoots() {
    const roots = [];
    const seenContexts = new WeakSet();
    const appCandidates = [
      document.querySelector('app-root'),
      document.getElementById('appRoot'),
      document.getElementById('bbo_app'),
      document.body
    ].filter(Boolean);
    const nameBars = Array.from(document.querySelectorAll('.nameBarClass')).slice(0, 8);
    const nameBarHosts = Array.from(document.querySelectorAll('name-bar')).slice(0, 8);

    for (const element of [...appCandidates, ...nameBarHosts, ...nameBars]) {
      addContextFromAncestors(element, roots, seenContexts);
    }

    return roots;
  }

  function findDeal() {
    const roots = getSearchRoots();
    const holder = findInGraph(roots, (value) => {
      return isDealLike(value) || isDealLike(value.deal) || isDealLike(value.game?.deal);
    });

    if (!holder) {
      return null;
    }

    return isDealLike(holder) ? holder : holder.deal || holder.game?.deal || null;
  }

  function findDealViewer() {
    const roots = getSearchRoots();
    return findInGraph(roots, (value) => {
      return (
        isObject(value) &&
        typeof value.newDealRequest === 'function' &&
        typeof value.dealBlastCompleteRequest === 'function'
      );
    });
  }

  function registerDeal(deal) {
    const boardNumber = getBoardNumber(deal);
    if (deal === lastDealRef && boardNumber === lastBoardNumber && dealSequence > 0) {
      return;
    }

    dealSequence += 1;
    lastDealRef = deal;
    lastBoardNumber = boardNumber;
    emitDebug('register-deal', { dealKey: dealSequence, boardNumber });
  }

  function ensureDealHook() {
    const dealViewer = findDealViewer();
    if (!dealViewer || dealViewer === hookedDealViewer || dealViewer.__bboTimerDealHooked) {
      if (!dealViewer) {
        emitDebug('hook-search-miss', { roots: getSearchRoots().length });
      }
      return;
    }

    const originalNewDealRequest = dealViewer.newDealRequest;
    if (typeof originalNewDealRequest !== 'function') {
      return;
    }

    dealViewer.newDealRequest = function (...args) {
      registerDeal(args[0]);
      const result = originalNewDealRequest.apply(this, args);
      emitDebug('new-deal-request', { boardNumber: getBoardNumber(args[0]) });
      publishState();
      return result;
    };

    dealViewer.__bboTimerDealHooked = true;
    hookedDealViewer = dealViewer;
    emitDebug('hook-attached');
  }

  function findNameBarSeat(host) {
    const context = getNgContext(host);
    if (!context) return null;

    const component = findInGraph([context], (value) => {
      return (
        isObject(value) &&
        isSeatId(value.seat) &&
        ('whosTurnChange' in value || 'display_name' in value || 'display_direction' in value)
      );
    });

    return component && isSeatId(component.seat) ? component.seat : null;
  }

  function getNameBarSeats() {
    const hosts = Array.from(document.querySelectorAll('name-bar')).slice(0, 4);
    if (hosts.length < 4) return null;

    const seats = hosts.map((host) => findNameBarSeat(host));
    return seats.every(isSeatId) ? seats : null;
  }

  function buildPayload() {
    ensureDealHook();

    const deal = findDeal();
    if (!deal) return null;

    const boardNumber = getBoardNumber(deal);
    if (dealSequence === 0 || deal !== lastDealRef || boardNumber !== lastBoardNumber) {
      registerDeal(deal);
    }

    return {
      dealKey: dealSequence,
      boardNumber,
      whosTurn: deal.whosTurn,
      declarer: deal.declarer,
      dummy: deal.dummy,
      currentTrick: deal.currentTrick,
      nameBarSeats: getNameBarSeats()
    };
  }

  function samePayload(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  let lastPayload = null;

  function publishState() {
    const payload = buildPayload();
    if (!payload || samePayload(payload, lastPayload)) {
      return;
    }

    lastPayload = payload;
    emitDebug('page-state', {
      dealKey: payload.dealKey,
      boardNumber: payload.boardNumber,
      whosTurn: payload.whosTurn,
      declarer: payload.declarer,
      dummy: payload.dummy,
      currentTrick: payload.currentTrick,
      hookAttached: !!hookedDealViewer
    });
    document.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: payload }));
  }

  publishState();
  setInterval(publishState, 500);
})();
