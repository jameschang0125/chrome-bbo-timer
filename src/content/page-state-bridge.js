(() => {
  'use strict';

  if (window.__bboTimerPageBridgeLoaded) return;
  window.__bboTimerPageBridgeLoaded = true;

  const EVENT_NAME = 'bbo-timer:page-state';
  const DEBUG_EVENT_NAME = 'bbo-timer:debug';
  const MAX_SEARCH_DEPTH = 10;
  const MAX_KEYS_PER_OBJECT = 80;
  const MAX_ITEMS_PER_ARRAY = 80;
  const HOOK_MISS_THROTTLE_MS = 5000;

  let hookedDealViewer = null;
  let lastDealRef = null;
  let lastBoardNumber = null;
  let dealSequence = 0;
  let lastHookMissAt = 0;
  let lastTrafficDealSignature = null;
  let unparsedInboundDebugCount = 0;
  const seenInboundEvents = new WeakSet();
  const trafficState = {
    tableKey: 0,
    dealKey: 0,
    boardNumber: null,
    tableActive: false,
    wsHooked: false,
    wsInCount: 0,
    wsOutCount: 0
  };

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

  function extractMessageType(text) {
    if (typeof text !== 'string' || !text.length) return null;
    const token = text.split('\x01', 1)[0].trim();
    if (/^[a-z0-9_]+$/i.test(token)) {
      return token;
    }
    const match = text.match(/\b([cs]s_[a-z_]+)\b/i);
    return match ? match[1] : null;
  }

  function extractBoardNumberFromTraffic(text) {
    if (typeof text !== 'string') return null;
    const match = text.match(/(?:^|\x01)(?:boardnumber|board_num|board)=([0-9]+)/i);
    return match ? Number.parseInt(match[1], 10) : null;
  }

  function summarizeTraffic(text) {
    if (typeof text !== 'string') return '';
    return text.replace(/\x01/g, ' | ').slice(0, 120);
  }

  function decodeWsData(data) {
    if (typeof data === 'string') {
      return Promise.resolve(data);
    }

    if (data instanceof ArrayBuffer) {
      return Promise.resolve(new TextDecoder().decode(new Uint8Array(data)));
    }

    if (ArrayBuffer.isView(data)) {
      return Promise.resolve(new TextDecoder().decode(data));
    }

    if (data && typeof data.text === 'function') {
      return data.text();
    }

    return Promise.resolve(null);
  }

  function describeWsData(data) {
    if (typeof data === 'string') {
      return { kind: 'string', size: data.length };
    }
    if (data instanceof ArrayBuffer) {
      return { kind: 'ArrayBuffer', size: data.byteLength };
    }
    if (ArrayBuffer.isView(data)) {
      return { kind: data.constructor?.name || 'TypedArray', size: data.byteLength };
    }
    if (data && typeof data.size === 'number') {
      return { kind: data.constructor?.name || 'BlobLike', size: data.size };
    }
    return { kind: data?.constructor?.name || typeof data, size: null };
  }

  function processInboundEvent(event) {
    const canMemoize = !!event && (typeof event === 'object' || typeof event === 'function');
    if (canMemoize) {
      if (seenInboundEvents.has(event)) {
        return;
      }
      seenInboundEvents.add(event);
    }

    const meta = describeWsData(event.data);
    decodeWsData(event.data).then((text) => {
      if (text) {
        handleTraffic('in', text);
      } else {
        emitDebug('ws-in-raw', meta);
      }
    }).catch(() => {});
  }

  function publishTrafficState() {
    publishState();
  }

  function markTableChange() {
    trafficState.tableKey += 1;
    trafficState.boardNumber = null;
    lastTrafficDealSignature = null;
  }

  function registerTrafficDeal(boardNumber) {
    const signature = `${trafficState.tableKey || 0}:${boardNumber ?? 'unknown'}`;
    if (signature === lastTrafficDealSignature) {
      return false;
    }

    lastTrafficDealSignature = signature;
    trafficState.dealKey += 1;
    trafficState.tableActive = true;
    if (Number.isInteger(boardNumber)) {
      trafficState.boardNumber = boardNumber;
    }
    return true;
  }

  function handleTraffic(direction, text) {
    if (direction === 'in') {
      trafficState.wsInCount += 1;
    } else {
      trafficState.wsOutCount += 1;
    }

    const messageType = extractMessageType(text);
    if (!messageType) {
      if (direction === 'in' && unparsedInboundDebugCount < 5) {
        unparsedInboundDebugCount += 1;
        emitDebug('ws-in-unparsed', {
          preview: summarizeTraffic(text)
        });
      }
      return;
    }

    const boardNumber = extractBoardNumberFromTraffic(text);
    const interesting = /deal|table|stand|leave|spec/i.test(messageType);
    if (interesting) {
      emitDebug(`ws-${direction}`, {
        messageType,
        boardNumber,
        preview: summarizeTraffic(text)
      });
    }

    if (messageType === 'sc_deal') {
      if (registerTrafficDeal(boardNumber)) {
        publishTrafficState();
      }
      return;
    }

    if (messageType === 'sc_table_open_complete') {
      trafficState.tableActive = true;
      publishTrafficState();
      return;
    }

    if (
      messageType === 'cs_leave_table' ||
      messageType === 'sc_table_close' ||
      messageType === 'sc_hint_table_will_close'
    ) {
      trafficState.tableActive = false;
      publishTrafficState();
      return;
    }

    if (messageType === 'cs_spec_table') {
      markTableChange();
      trafficState.tableActive = true;
      publishTrafficState();
    }
  }

  function hookWebSocketTraffic() {
    if (window.__bboTimerWebSocketHooked || typeof window.WebSocket !== 'function') {
      return;
    }

    const NativeWebSocket = window.WebSocket;
    const nativeSend = NativeWebSocket.prototype.send;

    class HookedWebSocket extends NativeWebSocket {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', (event) => {
          processInboundEvent(event);
        });
      }
    }

    HookedWebSocket.prototype.send = function (data) {
      decodeWsData(data).then((text) => {
        if (text) {
          handleTraffic('out', text);
        }
      }).catch(() => {});
      return nativeSend.call(this, data);
    };

    window.WebSocket = HookedWebSocket;
    window.__bboTimerWebSocketHooked = true;
    trafficState.wsHooked = true;
    emitDebug('ws-hook-attached');
    publishTrafficState();

    const onMessageDescriptor = Object.getOwnPropertyDescriptor(NativeWebSocket.prototype, 'onmessage');
    if (onMessageDescriptor?.set && !NativeWebSocket.prototype.__bboTimerOnMessageWrapped) {
      Object.defineProperty(HookedWebSocket.prototype, 'onmessage', {
        configurable: true,
        enumerable: onMessageDescriptor.enumerable ?? true,
        get() {
          return onMessageDescriptor.get ? onMessageDescriptor.get.call(this) : null;
        },
        set(handler) {
          if (typeof handler !== 'function') {
            if (onMessageDescriptor.set) {
              onMessageDescriptor.set.call(this, handler);
            }
            return;
          }

          const wrapped = (event) => {
            processInboundEvent(event);
            return handler.call(this, event);
          };

          if (onMessageDescriptor.set) {
            onMessageDescriptor.set.call(this, wrapped);
          }
        }
      });
      HookedWebSocket.prototype.__bboTimerOnMessageWrapped = true;
    }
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
        const now = Date.now();
        if (now - lastHookMissAt >= HOOK_MISS_THROTTLE_MS) {
          lastHookMissAt = now;
          emitDebug('hook-search-miss', { roots: getSearchRoots().length });
        }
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
    const hasTrafficState = (
      trafficState.wsHooked ||
      trafficState.wsInCount > 0 ||
      trafficState.wsOutCount > 0 ||
      trafficState.tableActive ||
      trafficState.dealKey > 0
    );
    if (!deal && !hasTrafficState) return null;

    const boardNumber = getBoardNumber(deal) ?? trafficState.boardNumber;
    if (deal && (dealSequence === 0 || deal !== lastDealRef || boardNumber !== lastBoardNumber)) {
      registerDeal(deal);
    }

    return {
      tableKey: trafficState.tableKey,
      dealKey: trafficState.dealKey || dealSequence,
      boardNumber,
      whosTurn: deal?.whosTurn ?? null,
      declarer: deal?.declarer ?? null,
      dummy: deal?.dummy ?? null,
      currentTrick: deal?.currentTrick ?? null,
      tableActive: trafficState.tableActive,
      wsHooked: trafficState.wsHooked,
      wsInCount: trafficState.wsInCount,
      wsOutCount: trafficState.wsOutCount,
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

  hookWebSocketTraffic();
  publishState();
  setInterval(publishState, 500);
})();
