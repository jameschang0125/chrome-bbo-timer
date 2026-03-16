(() => {
  'use strict';

  if (window.__bboTimerPageBridgeLoaded) return;
  window.__bboTimerPageBridgeLoaded = true;

  const EVENT_NAME = 'bbo-timer:page-state';
  const MAX_SEARCH_DEPTH = 6;
  const MAX_KEYS_PER_OBJECT = 40;
  const MAX_ITEMS_PER_ARRAY = 80;

  let cachedDeal = null;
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

  function getNgContext(element) {
    if (!element) return null;

    for (const key of Object.getOwnPropertyNames(element)) {
      if (key.startsWith('__ngContext__')) {
        return element[key];
      }
    }

    return null;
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

  function findDeal() {
    if (isDealLike(cachedDeal)) {
      return cachedDeal;
    }

    const roots = [];
    const appRoot = document.querySelector('app-root');
    const nameBarHosts = Array.from(document.querySelectorAll('name-bar')).slice(0, 4);

    if (appRoot) {
      roots.push(getNgContext(appRoot));
    }
    for (const host of nameBarHosts) {
      roots.push(getNgContext(host));
    }

    const holder = findInGraph(roots, (value) => {
      return isDealLike(value) || isDealLike(value.deal) || isDealLike(value.game?.deal);
    });

    if (!holder) {
      cachedDeal = null;
      return null;
    }

    cachedDeal = isDealLike(holder) ? holder : holder.deal || holder.game?.deal || null;
    return cachedDeal;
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
    const deal = findDeal();
    if (!deal) return null;

    const boardNumber = Number.isInteger(deal.boardNumber) ? deal.boardNumber : null;
    if (deal !== lastDealRef || boardNumber !== lastBoardNumber) {
      dealSequence += 1;
      lastDealRef = deal;
      lastBoardNumber = boardNumber;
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
    document.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: payload }));
  }

  publishState();
  setInterval(publishState, 200);
})();
