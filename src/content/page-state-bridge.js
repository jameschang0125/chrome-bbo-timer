(() => {
  'use strict';

  if (window.__bboTimerPageBridgeLoaded) return;
  window.__bboTimerPageBridgeLoaded = true;

  const EVENT_NAME = 'bbo-timer:page-state';
  const DEBUG_EVENT_NAME = 'bbo-timer:debug';
  const MAX_SEARCH_DEPTH = 10;
  const MAX_KEYS_PER_OBJECT = 80;
  const MAX_ITEMS_PER_ARRAY = 80;
  const HOOK_MISS_THROTTLE_MS = 30000;

  let hookedDealViewer = null;
  let lastDealRef = null;
  let lastBoardNumber = null;
  let dealSequence = 0;
  let lastHookMissAt = 0;
  let lastTrafficDealSignature = null;
  let unparsedInboundDebugCount = 0;
  const lastKnownDealState = {
    boardNumber: null,
    whosTurn: null,
    declarer: null,
    dummy: null,
    currentTrick: null
  };
  const seenInboundEvents = new WeakSet();
  let lastDealDump = null;
  let cardsPlayedInDeal = 0;
  let liveAuctionCalls = [];  // accumulate raw call values before dealer is known
  let liveAuctionDealer = null;  // dealer seat for the current live auction
  let dealHands = null;  // seat id -> Set of cards ('SA','HT',...) from sc_deal
  let seatOccupants = {};  // seat id -> lowercased username, from sc_player_sit
  let lastSeatMapSignature = null;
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

  function resetKnownDealState() {
    lastKnownDealState.boardNumber = null;
    lastKnownDealState.whosTurn = null;
    lastKnownDealState.declarer = null;
    lastKnownDealState.dummy = null;
    lastKnownDealState.currentTrick = null;
  }

  function updateKnownDealState(deal) {
    if (!deal) return;

    lastKnownDealState.boardNumber = getBoardNumber(deal);
    lastKnownDealState.whosTurn = isSeatOrNone(deal.whosTurn) ? deal.whosTurn : null;
    lastKnownDealState.declarer = isSeatOrNone(deal.declarer) ? deal.declarer : null;
    lastKnownDealState.dummy = isSeatOrNone(deal.dummy) ? deal.dummy : null;
    lastKnownDealState.currentTrick = Number.isInteger(deal.currentTrick) ? deal.currentTrick : null;
  }

  function emitDebug(type, detail = {}) {
    document.dispatchEvent(new CustomEvent(DEBUG_EVENT_NAME, {
      detail: { source: 'page-bridge', type, ...detail }
    }));
  }

  // SignalR message types
  const SR_INVOCATION = 1;
  const SR_COMPLETION = 3;
  const SR_PING = 6;
  const SR_RECORD_SEP = '\x1e';

  /**
   * Parse a WebSocket text frame into structured messages.
   * Handles: SignalR JSON, legacy \x01-delimited, XML-style.
   * Returns array of { type, target, args, raw } objects.
   */
  function parseWsMessages(text) {
    if (typeof text !== 'string' || !text.length) return [];

    const results = [];

    // SignalR frames are separated by \x1e (record separator)
    const parts = text.split(SR_RECORD_SEP).filter(Boolean);
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;

      // Try JSON (SignalR)
      if (trimmed[0] === '{') {
        try {
          const msg = JSON.parse(trimmed);
          if (msg && typeof msg.type === 'number') {
            results.push({
              type: msg.type === SR_INVOCATION ? 'sr-invoke' : `sr-${msg.type}`,
              target: msg.target || null,
              args: Array.isArray(msg.arguments) ? msg.arguments : [],
              raw: trimmed
            });
            continue;
          }
        } catch { /* not JSON */ }
      }

      // Legacy: \x01-delimited or XML
      // BBO packs multiple XML tags in a single WS frame, so extract ALL types.
      const token = trimmed.split('\x01', 1)[0].trim();
      if (/^[a-z0-9_]+$/i.test(token)) {
        results.push({ type: 'legacy', target: token, args: [], raw: trimmed });
      } else {
        // Find ALL cs_*/sc_* tags in the frame
        const tagPattern = /\b((?:cs|sc)_[a-z_]+)\b/gi;
        let tagMatch;
        const seenTags = new Set();
        while ((tagMatch = tagPattern.exec(trimmed)) !== null) {
          const tag = tagMatch[1];
          if (!seenTags.has(tag)) {
            seenTags.add(tag);
            results.push({ type: 'legacy', target: tag, args: [], raw: trimmed });
          }
        }
        if (!seenTags.size) {
          results.push({ type: 'legacy', target: null, args: [], raw: trimmed });
        }
      }
    }

    return results;
  }

  function extractBoardNumberFromTraffic(text) {
    if (typeof text !== 'string') return null;
    const match = text.match(/(?:^|\x01)(?:boardnumber|board_num|board)=([0-9]+)/i);
    return match ? Number.parseInt(match[1], 10) : null;
  }

  function summarizeTraffic(text, maxLen = 160) {
    if (typeof text !== 'string') return '';
    return text.replace(/\x01/g, ' | ').replace(/\x1e/g, '').slice(0, maxLen);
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
    }).catch((err) => { emitDebug('ws-error', { dir: 'in', msg: String(err?.message || err) }); });
  }

  // Alias kept for readability — traffic state changes should trigger a publish.
  const publishTrafficState = () => publishState();

  function markTableChange() {
    trafficState.tableKey += 1;
    trafficState.boardNumber = null;
    lastTrafficDealSignature = null;
    seatOccupants = {};
    lastSeatMapSignature = null;
    resetKnownDealState();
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

  let signalRTargetsSeen = new Set();

  function handleTraffic(direction, text) {
    if (direction === 'in') {
      trafficState.wsInCount += 1;
    } else {
      trafficState.wsOutCount += 1;
    }

    const messages = parseWsMessages(text);
    if (!messages.length) {
      if (direction === 'in' && unparsedInboundDebugCount < 5) {
        unparsedInboundDebugCount += 1;
        emitDebug('ws-in-unparsed', { preview: summarizeTraffic(text) });
      }
      return;
    }

    for (const msg of messages) {
      if (msg.type === 'sr-invoke' && msg.target) {
        handleSignalRInvocation(direction, msg.target, msg.args, msg.raw);
      } else if (msg.type === `sr-${SR_PING}`) {
        // Ignore keepalives
      } else if (msg.type === 'legacy' && msg.target) {
        handleLegacyMessage(direction, msg.target, msg.raw);
      } else if (msg.type === 'legacy' && !msg.target) {
        if (direction === 'in' && unparsedInboundDebugCount < 5) {
          unparsedInboundDebugCount += 1;
          emitDebug('ws-in-unparsed', { preview: summarizeTraffic(msg.raw) });
        }
      }
    }
  }

  function handleSignalRInvocation(direction, target, args, raw) {
    // Log first occurrence of each SignalR target for discovery
    if (!signalRTargetsSeen.has(target)) {
      signalRTargetsSeen.add(target);
      const preview = raw.length > 200 ? raw.slice(0, 200) + '...' : raw;
      emitDebug(`sr-${direction}`, {
        target,
        argCount: args.length,
        preview
      });
    }

    // Try to extract deal data from SignalR arguments
    for (const arg of args) {
      if (isObject(arg) && isDealLike(arg)) {
        handleDealFromTraffic(arg);
      }
      if (isObject(arg)) {
        if (isDealLike(arg.deal)) handleDealFromTraffic(arg.deal);
        if (isDealLike(arg.game?.deal)) handleDealFromTraffic(arg.game.deal);
      }
    }

    // Detect table/deal messages by target name
    const lowerTarget = target.toLowerCase();
    if (/deal|board|hand/i.test(lowerTarget)) {
      const boardNumber = findBoardNumberInArgs(args);
      if (registerTrafficDeal(boardNumber)) {
        publishTrafficState();
      }
    }

    if (/table.*open|join.*table|spec.*table/i.test(lowerTarget)) {
      markTableChange();
      trafficState.tableActive = true;
      publishTrafficState();
    }

    if (/leave.*table|close.*table/i.test(lowerTarget)) {
      trafficState.tableActive = false;
      publishTrafficState();
    }
  }

  function handleDealFromTraffic(deal) {
    if (!isDealLike(deal)) return;
    updateKnownDealState(deal);
    const boardNumber = getBoardNumber(deal);
    if (registerTrafficDeal(boardNumber)) {
      emitDebug('deal-from-traffic', {
        boardNumber,
        declarer: deal.declarer,
        dummy: deal.dummy,
        trick: deal.currentTrick
      });
    }
    publishTrafficState();
  }

  function findBoardNumberInArgs(args) {
    for (const arg of args) {
      if (typeof arg === 'number' && arg > 0 && arg <= 100) return arg;
      if (isObject(arg)) {
        if (Number.isInteger(arg.boardNumber)) return arg.boardNumber;
        if (Number.isInteger(arg.board)) return arg.board;
        if (Number.isInteger(arg.boardNum)) return arg.boardNum;
      }
    }
    return null;
  }

  const SEAT_ORDER = ['n', 'e', 's', 'w'];
  const SEAT_NAME_TO_ID = { 'south': 2, 'west': 3, 'north': 0, 'east': 1, 's': 2, 'w': 3, 'n': 0, 'e': 1 };

  function seatNameToId(name) {
    if (!name) return null;
    const id = SEAT_NAME_TO_ID[name.toLowerCase()];
    return id !== undefined ? id : null;
  }

  /**
   * Parse the auction from sc_call_made tags to determine declarer.
   *
   * In bridge, the declarer is the first player of the declaring side
   * who bid the STRAIN (suit/NT) of the final contract.
   */
  function computeDeclarerFromAuction(raw) {
    // BBO's sc_call_made tags do NOT include direction — it's implicit
    // from the dealer. Bids go clockwise: dealer, LHO, partner, RHO, ...
    // Find dealer from <sc_deal dealer="...">
    const dealerMatch = raw.match(/\bdealer="([^"]+)"/i);
    if (!dealerMatch) return null;
    const dealerId = seatNameToId(dealerMatch[1]);
    if (dealerId === null) return null;
    const dealerDir = SEAT_ORDER[dealerId]; // 0=n, 1=e, 2=s, 3=w

    // Extract all calls in order (no direction on tags)
    const calls = [];
    const tagPattern = /<sc_call_made\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
    let m;
    while ((m = tagPattern.exec(raw)) !== null) {
      const callMatch = m[1].match(/\bcall="([^"]+)"/i);
      if (callMatch) {
        calls.push(callMatch[1]);
      }
    }

    if (!calls.length) return null;

    // Assign directions starting from dealer, going clockwise
    const startIdx = SEAT_ORDER.indexOf(dealerDir);
    const bids = calls.map((call, i) => ({
      dir: SEAT_ORDER[(startIdx + i) % 4],
      call
    }));

    // If cards are in the raw text, play has started — auction is definitely complete
    const playStarted = raw.includes('<sc_card_played');
    return computeDeclarerFromBids(bids, { playStarted });
  }

  function isPassCall(call) {
    const c = call.toLowerCase();
    return c === 'p' || c === 'pass';
  }

  function isNonBidCall(call) {
    const c = call.toLowerCase();
    return c === 'p' || c === 'pass' || c === 'd' || c === 'double' ||
           c === 'r' || c === 'redouble' || c === 'redbl';
  }

  function computeDeclarerFromBids(bids, { playStarted = false } = {}) {
    if (!bids.length) return null;

    // Find the final contract: last non-pass/double/redouble bid
    let lastRealBid = null;
    let hasRealBid = false;
    for (const bid of bids) {
      if (!isNonBidCall(bid.call)) {
        lastRealBid = bid;
        hasRealBid = true;
      }
    }

    // Check if the auction is complete:
    // - 4 passes (passed out), OR
    // - at least one real bid followed by 3 consecutive passes at the end, OR
    // - play has started (cards being played = auction definitely over,
    //   BBO sometimes omits the final 1-2 passes)
    const lastThree = bids.slice(-3);
    const trailingPasses = lastThree.length === 3 && lastThree.every((b) => isPassCall(b.call));
    const auctionComplete =
      (bids.length >= 4 && bids.every((b) => isPassCall(b.call))) ||
      (hasRealBid && bids.length >= 4 && trailingPasses) ||
      (hasRealBid && playStarted);

    // Debug: emit bid details
    const bidSummary = bids.map((b) => `${b.dir}:${b.call}`).join(' ');
    emitDebug('auction-parse', {
      count: bids.length,
      bids: bidSummary,
      lastReal: lastRealBid ? `${lastRealBid.dir}:${lastRealBid.call}` : 'none',
      complete: auctionComplete
    });

    if (!auctionComplete) return null; // Auction still in progress
    if (!lastRealBid) return null; // All passes — no contract

    // Extract strain from the contract (e.g., "3N" → "n", "4H" → "h", "1C" → "c").
    // Normalize "nt" → "n" so mixed notations ("1N" vs "3NT") still compare equal.
    const strainOf = (call) => {
      const s = call.replace(/^[1-7]/, '').toLowerCase();
      return s === 'nt' ? 'n' : s;
    };
    const strain = strainOf(lastRealBid.call);

    // The declaring side: the partnership that made the final bid
    const declaringSide = lastRealBid.dir;
    const partner = { n: 's', s: 'n', e: 'w', w: 'e' }[declaringSide];
    const sideMembers = [declaringSide, partner];

    // Declarer: first player of the declaring side who bid this strain
    for (const bid of bids) {
      if (isNonBidCall(bid.call)) continue;
      const bidStrain = strainOf(bid.call);
      if (bidStrain === strain && sideMembers.includes(bid.dir)) {
        return {
          declarer: seatNameToId(bid.dir),
          dummy: seatNameToId(partner === bid.dir ? declaringSide : partner),
          contract: lastRealBid.call
        };
      }
    }

    // Fallback: last bidder is declarer
    return {
      declarer: seatNameToId(lastRealBid.dir),
      dummy: seatNameToId(partner),
      contract: lastRealBid.call
    };
  }

  function extractPlayInfoFromXml(raw) {
    const result = {};

    // Board number
    const boardMatch = raw.match(/\b(?:board_number|boardnumber|boardno|board)="(\d+)"/i);
    if (boardMatch) result.boardNumber = Number.parseInt(boardMatch[1], 10);

    // Dealer
    const dealerMatch = raw.match(/\bdealer="([^"]+)"/i);
    if (dealerMatch) result.dealer = seatNameToId(dealerMatch[1]);

    // Compute declarer from auction
    const auctionResult = computeDeclarerFromAuction(raw);
    if (auctionResult || dealerMatch) {
      emitDebug('extract-play-info', {
        hasAuction: !!auctionResult,
        declarer: auctionResult?.declarer ?? 'null',
        contract: auctionResult?.contract ?? 'null',
        hasBoard: result.boardNumber ?? 'null',
        dealer: result.dealer ?? 'null',
        resultKeys: Object.keys(result).join(',')
      });
    }
    if (auctionResult) {
      result.declarer = auctionResult.declarer;
      result.dummy = auctionResult.dummy;
      result.contract = auctionResult.contract;
    }

    return Object.keys(result).length ? result : null;
  }

  function normalizeCard(value) {
    if (typeof value !== 'string') return null;
    const v = value.toUpperCase().replace('10', 'T');
    return /^[SHDC][2-9TJQKA]$/.test(v) ? v : null;
  }

  /**
   * Parse one hand attribute into a Set of cards ('SA', 'HT', ...).
   * Supports BBO's grouped format ("SAKQJHAKQDAKQCAKQ") and the
   * dot-separated format ("AKQJ.AKQ.AKQ.AKQ", suit order S.H.D.C).
   * Returns null unless exactly 13 cards parse — guards against picking up
   * a username or other non-hand value from a similarly named attribute.
   */
  function parseHandString(hand) {
    if (typeof hand !== 'string' || !hand) return null;
    const normalized = hand.toUpperCase().replace(/10/g, 'T');
    const cards = new Set();

    if (normalized.includes('.')) {
      const parts = normalized.split('.');
      if (parts.length !== 4) return null;
      const suits = ['S', 'H', 'D', 'C'];
      parts.forEach((ranks, i) => {
        for (const ch of ranks) {
          if (/[2-9TJQKA]/.test(ch)) cards.add(suits[i] + ch);
        }
      });
    } else {
      let suit = null;
      for (const ch of normalized) {
        if (ch === 'S' || ch === 'H' || ch === 'D' || ch === 'C') {
          suit = ch;
        } else if (suit && /[2-9TJQKA]/.test(ch)) {
          cards.add(suit + ch);
        }
      }
    }

    return cards.size === 13 ? cards : null;
  }

  /** Extract the four hands from an <sc_deal> tag's south/west/north/east attributes. */
  function parseDealHands(region) {
    const dealTag = (region.match(/<sc_deal\b[^>]*>/i) || [])[0];
    if (!dealTag) return null;

    const hands = {};
    let found = false;
    for (const [name, id] of Object.entries(SEAT_NAME_TO_ID)) {
      if (name.length === 1) continue;
      const match = dealTag.match(new RegExp(`\\b${name}="([^"]*)"`, 'i'));
      const cards = match ? parseHandString(match[1]) : null;
      if (cards) {
        hands[id] = cards;
        found = true;
      }
    }
    return found ? hands : null;
  }

  /**
   * Deterministic declarer detection: the hand containing the opening lead
   * belongs to the leader, and the declarer sits to the leader's right.
   * Unlike auction reconstruction this cannot be thrown off by missed calls —
   * use it as the primary method whenever the deal's hands are visible.
   */
  function resolveDeclarerFromLead(cardValue) {
    if (!dealHands) return false;
    const card = normalizeCard(cardValue);
    if (!card) return false;

    for (const [seatId, cards] of Object.entries(dealHands)) {
      if (cards.has(card)) {
        const leader = Number(seatId);
        const declarer = (leader + 3) % 4;
        lastKnownDealState.declarer = declarer;
        lastKnownDealState.dummy = (declarer + 2) % 4;
        emitDebug('lead-from-hands', {
          card,
          leader,
          declarer,
          dummy: lastKnownDealState.dummy
        });
        return true;
      }
    }
    return false;
  }

  /**
   * Fallback dealer from the board number using standard bridge rotation:
   * board 1=N(0), 2=E(1), 3=S(2), 4=W(3), 5=N(0), ...
   * Only used when no explicit dealer="..." attribute was seen — the explicit
   * attribute must win, since not every game follows the standard rotation.
   */
  function boardNumberDealer() {
    const bn = trafficState.boardNumber;
    return Number.isInteger(bn) && bn > 0 ? SEAT_ORDER[(bn - 1) % 4] : null;
  }

  function tryResolveLiveAuction() {
    const dealer = liveAuctionDealer || boardNumberDealer();
    if (!liveAuctionCalls.length || !dealer) return;

    const startIdx = SEAT_ORDER.indexOf(dealer);
    if (startIdx < 0) return;

    const bids = liveAuctionCalls.map((call, i) => ({
      dir: SEAT_ORDER[(startIdx + i) % 4],
      call
    }));

    const result = computeDeclarerFromBids(bids, { playStarted: true });
    if (result) {
      lastKnownDealState.declarer = result.declarer;
      lastKnownDealState.dummy = result.dummy;
      emitDebug('play-info', {
        source: 'live-auction',
        bids: bids.length,
        declarer: result.declarer,
        dummy: result.dummy,
        contract: result.contract
      });
      publishState();
    }
  }

  function handleLegacyMessage(direction, messageType, raw) {
    const boardNumber = extractBoardNumberFromTraffic(raw);
    const isDealMsg = /deal|auction|contract/i.test(messageType);
    const interesting = isDealMsg || /play|table|stand|leave|spec|bid|trick|card|turn/i.test(messageType);
    if (interesting) {
      emitDebug(`ws-${direction}`, {
        messageType,
        boardNumber,
        preview: summarizeTraffic(raw, isDealMsg ? 500 : 160)
      });
    }

    // Detect historical board replays (responses to cs_get_played_boards).
    // These have sc_board_details with a request_id starting with "d~".
    // Skip them entirely — their auction/declarer belongs to a PAST board and
    // would clobber the live deal's state.
    const boardDetailsMatch = raw.match(/<sc_board_details[^>]*request_id="(d~[^"]*)"/);
    const isHistoricalReplay = !!boardDetailsMatch;

    // Skip all state updates for historical board replays
    if (isHistoricalReplay) return;

    // Only extract play info from messages that could contain deal/auction data
    const couldHavePlayInfo = raw.includes('dealer=') || raw.includes('sc_call_made');
    const playInfo = couldHavePlayInfo ? extractPlayInfoFromXml(raw) : null;
    if (playInfo) {
      // Debug: log what extractPlayInfoFromXml found
      if (playInfo.declarer !== null && playInfo.declarer !== undefined) {
        emitDebug('set-declarer', {
          messageType,
          declarer: playInfo.declarer,
          dummy: playInfo.dummy,
          contract: playInfo.contract,
          board: playInfo.boardNumber,
          isHistorical: isHistoricalReplay,
          prevDeclarer: lastKnownDealState.declarer
        });
        lastKnownDealState.declarer = playInfo.declarer;
      }
      if (playInfo.dummy !== null && playInfo.dummy !== undefined) {
        lastKnownDealState.dummy = playInfo.dummy;
      }
      if (playInfo.boardNumber !== null && playInfo.boardNumber !== undefined) {
        lastKnownDealState.boardNumber = playInfo.boardNumber;
        trafficState.boardNumber = playInfo.boardNumber;
      }
      // If we got declarer but no dummy, compute dummy as partner
      if (lastKnownDealState.declarer !== null && lastKnownDealState.dummy === null) {
        lastKnownDealState.dummy = (lastKnownDealState.declarer + 2) % 4;
      }
      if (playInfo.declarer !== null && playInfo.declarer !== undefined) {
        emitDebug('play-info', {
          messageType,
          declarer: playInfo.declarer,
          dummy: playInfo.dummy,
          dealer: playInfo.dealer,
          contract: playInfo.contract,
          board: playInfo.boardNumber
        });
      }
      publishState();
    }

    if (messageType === 'sc_call_made') {
      // Frames that contain <sc_deal> are handled by the deal branch below,
      // which seeds liveAuctionCalls itself — don't double-count.
      if (/<sc_deal\b/.test(raw)) return;

      // Live auction: accumulate call values (direction assigned later when
      // dealer is known). BBO can bundle several sc_call_made tags in one
      // frame, so capture ALL of them — missing even one rotates every later
      // call to the wrong seat.
      const callPattern = /<sc_call_made(?:[^>"']|"[^"]*"|'[^']*')*?\bcall="([^"]+)"/gi;
      for (const callMatch of raw.matchAll(callPattern)) {
        liveAuctionCalls.push(callMatch[1]);
      }
      return;
    }

    if (messageType === 'sc_card_played') {
      // If the frame also contains a deal tag, the sc_deal branch (which sees
      // the same raw) counts the cards — skip to avoid double counting.
      if (/<sc_deal\b/.test(raw)) return;

      // On the opening lead, determine declarer — from the deal's hands when
      // visible (deterministic), otherwise from the live auction.
      if (cardsPlayedInDeal === 0 && lastKnownDealState.declarer === null) {
        const cardMatch = raw.match(/<sc_card_played(?:[^>"']|"[^"]*"|'[^']*')*?\bcard="([^"]+)"/i);
        if (!cardMatch || !resolveDeclarerFromLead(cardMatch[1])) {
          tryResolveLiveAuction();
        }
      }
      // Count ALL cards in the frame — BBO can bundle several plays.
      cardsPlayedInDeal += [...raw.matchAll(/<sc_card_played\b/g)].length;
      lastKnownDealState.currentTrick = Math.floor((cardsPlayedInDeal - 1) / 4);
      publishState();
      return;
    }

    if (messageType === 'sc_deal' || messageType === 'sc_deal_blast_complete') {
      const dealTags = [...raw.matchAll(/<sc_deal\b/g)];

      // A standalone sc_deal_blast_complete (no <sc_deal> tag in the frame)
      // means "hands finished dealing" for the CURRENT board, not a new deal.
      // Join bundles may already have delivered auction calls — don't wipe
      // them; just make sure the deal is registered.
      if (!dealTags.length) {
        const bn = playInfo?.boardNumber ?? boardNumber;
        if (registerTrafficDeal(bn)) {
          publishTrafficState();
        }
        return;
      }

      // Everything before the last <sc_deal> tag belongs to the previous board.
      const region = raw.slice(dealTags[dealTags.length - 1].index);

      // New deal: reset play state so stale declarer/dummy don't carry over
      lastKnownDealState.declarer = null;
      lastKnownDealState.dummy = null;
      lastKnownDealState.whosTurn = null;

      // Set dealer for live bid tracking
      const dealerFromXml = region.match(/\bdealer="([^"]+)"/i);
      liveAuctionDealer = dealerFromXml ? SEAT_ORDER[seatNameToId(dealerFromXml[1])] : null;

      // Seed the live auction with any calls bundled in this frame — joining
      // a table mid-board delivers the auction so far together with the deal.
      // This branch can run twice for one frame (sc_deal AND
      // sc_deal_blast_complete tags); re-extracting is idempotent, unlike the
      // old "reset to []" which let the blast-complete pass wipe the calls
      // the sc_deal pass had collected — losing the start of the auction and
      // mis-computing the declarer.
      const callPattern = /<sc_call_made(?:[^>"']|"[^"]*"|'[^']*')*?\bcall="([^"]+)"/gi;
      liveAuctionCalls = [...region.matchAll(callPattern)].map((m) => m[1]);

      // Remember the deal's hands (visible when kibitzing) for deterministic
      // opening-lead declarer detection.
      dealHands = parseDealHands(region);

      // Count cards in the region — cards before <sc_deal> belong to the previous board
      const cardTags = [...region.matchAll(/<sc_card_played\b/g)];
      cardsPlayedInDeal = cardTags.length;
      lastKnownDealState.currentTrick = cardsPlayedInDeal > 0
        ? Math.floor((cardsPlayedInDeal - 1) / 4) : -1;

      // Mid-play join bundle: if the auction parse didn't yield a declarer,
      // the first card after <sc_deal> is the opening lead — use the hands.
      if (cardsPlayedInDeal > 0 && lastKnownDealState.declarer === null) {
        const firstCard = region.match(/<sc_card_played(?:[^>"']|"[^"]*"|'[^']*')*?\bcard="([^"]+)"/i);
        if (firstCard) {
          resolveDeclarerFromLead(firstCard[1]);
        }
      }

      // Dump all XML tags and key attributes for discovery
      const tags = [...raw.matchAll(/<(\w+)[\s>]/g)].map((m) => m[1]);
      const allAttrs = [...raw.matchAll(/\b(\w+)="([^"]{1,60})"/g)];
      const keyAttrs = allAttrs
        .filter(([, k]) => /seat|deal|decl|dummy|contract|bid|lead|play|turn|board|vul|trick|auction|dealer|^(south|west|north|east)$/i.test(k))
        .map(([, k, v]) => `${k}=${v}`)
        .slice(0, 20);
      // Also grab ALL unique attribute names (regardless of value)
      const attrNames = [...new Set(allAttrs.map(([, k]) => k))].join(',');
      const bidTags = [...raw.matchAll(/<sc_call_made\b/g)];
      // Get the computed contract for display
      const auctionResult = playInfo?.contract ?? null;
      lastDealDump = {
        tags: [...new Set(tags)].join(','),
        attrs: keyAttrs.join(' | ') || 'none',
        allAttrNames: attrNames,
        bids: bidTags.length,
        cards: cardTags.length,
        declarer: lastKnownDealState.declarer,
        dummy: lastKnownDealState.dummy,
        contract: auctionResult,
        len: raw.length
      };
      emitDebug('deal-dump', lastDealDump);

      // Only register as a new deal if this is NOT a historical replay
      if (!isHistoricalReplay) {
        const bn = playInfo?.boardNumber ?? boardNumber;
        if (registerTrafficDeal(bn)) {
          publishTrafficState();
        }
      }
      return;
    }

    if (messageType === 'sc_player_sit') {
      // Track who occupies each seat so name bars can be mapped to compass
      // seats by username (the Angular seat lookup is unavailable on BBO's
      // production build).
      let changed = false;
      for (const tag of raw.matchAll(/<sc_player_sit\b[^>]*>/gi)) {
        const username = tag[0].match(/\busername="([^"]*)"/i);
        const seatAttr = tag[0].match(/\bseat="([^"]*)"/i);
        const seatId = seatAttr ? seatNameToId(seatAttr[1]) : null;
        const name = username?.[1]?.trim().toLowerCase();
        if (name && seatId !== null && seatOccupants[seatId] !== name) {
          seatOccupants[seatId] = name;
          changed = true;
        }
      }
      if (changed) {
        emitDebug('player-sit', {
          occupants: describeOccupants(seatOccupants)
        });
        publishState();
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
      }).catch((err) => { emitDebug('ws-error', { dir: 'out', msg: String(err?.message || err) }); });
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

  /**
   * Extract Angular component/context data from a DOM element.
   *
   * Angular 9-16: __ngContext__ holds an LView array directly.
   * Angular 17+:  __ngContext__ holds a numeric node index; the LView
   *               is no longer stored on DOM elements.  Use the window.ng
   *               debug API (getComponent / getContext) instead.
   */
  function getNgContext(element) {
    if (!element) return null;

    // Strategy 1: Angular debug API (works on Angular 12+ including 17+)
    const ng = window.ng;
    if (ng) {
      const component = typeof ng.getComponent === 'function'
        ? safeCall(() => ng.getComponent(element))
        : null;
      if (isObject(component)) return component;

      const context = typeof ng.getContext === 'function'
        ? safeCall(() => ng.getContext(element))
        : null;
      if (isObject(context)) return context;
    }

    // Strategy 2: direct __ngContext__ property (Angular 9-16)
    const raw = getRawNgValue(element);
    if (raw === null || raw === undefined) return null;

    if (Array.isArray(raw)) return raw;
    if (isObject(raw)) {
      if (Array.isArray(raw.lView)) return raw.lView;
      return raw;
    }

    return null;
  }

  function safeCall(fn) {
    try { return fn(); } catch { return null; }
  }

  function getRawNgValue(element) {
    if (!element) return null;
    for (const key of Object.getOwnPropertyNames(element)) {
      if (key.startsWith('__ngContext__') || key.startsWith('__ng')) {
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

  function findInGraph(roots, predicate, stats) {
    const queue = roots
      .filter(isObject)
      .map((value) => ({ value, depth: 0 }));
    const seen = new WeakSet();
    let visited = 0;

    while (queue.length) {
      const { value, depth } = queue.shift();

      if (!isObject(value) || isDomNode(value) || seen.has(value)) {
        continue;
      }
      seen.add(value);
      visited += 1;

      if (predicate(value)) {
        if (stats) stats.visited = visited;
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

    if (stats) stats.visited = visited;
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

  let cachedDeal = null;
  let dealSearchMissCount = 0;
  let dealSearchHitCount = 0;

  function getSimpleRoots() {
    // Minimal search roots matching the approach that worked at 877b2c3
    const roots = [];
    const appRoot = document.querySelector('app-root');
    const nameBarHosts = Array.from(document.querySelectorAll('name-bar')).slice(0, 4);

    if (appRoot) {
      roots.push(getNgContext(appRoot));
    }
    for (const host of nameBarHosts) {
      roots.push(getNgContext(host));
    }
    return roots;
  }

  function findDeal() {
    // Cache: BBO mutates the deal object in place, so a cached reference
    // always reflects the current state (e.g., declarer changes from -1
    // during bidding to a valid seat ID during play).  Without the cache,
    // the BFS may intermittently find a stale copy or fail entirely,
    // causing lastKnownDealState to stick on bidding-phase values.
    if (isDealLike(cachedDeal)) {
      return cachedDeal;
    }

    const dealPredicate = (value) => {
      return isDealLike(value) || isDealLike(value.deal) || isDealLike(value.game?.deal);
    };

    // Try the simple approach first (877b2c3 style — direct contexts only)
    const simpleRoots = getSimpleRoots();
    const simpleStats = {};
    let holder = findInGraph(simpleRoots, dealPredicate, simpleStats);

    // Fall back to broader search if simple approach fails
    if (!holder) {
      const broadRoots = getSearchRoots();
      const broadStats = {};
      holder = findInGraph(broadRoots, dealPredicate, broadStats);

      if (!holder) {
        dealSearchMissCount += 1;
        if (dealSearchMissCount <= 3 || dealSearchMissCount % 200 === 0) {
          const appRoot = document.querySelector('app-root');
          const hasNgCtx = appRoot ? !!getNgContext(appRoot) : false;
          const nameBarCount = document.querySelectorAll('name-bar').length;
          const nameBarClassCount = document.querySelectorAll('.nameBarClass').length;

          // Discover what Angular-ish properties exist on app-root
          let ngProps = '';
          let ngType = '';
          if (appRoot) {
            const props = Object.getOwnPropertyNames(appRoot)
              .filter((k) => /^__?ng|^ng-|^_ng/.test(k));
            ngProps = props.slice(0, 10).join(',') || 'none';
            const rawVal = props.length ? appRoot[props[0]] : null;
            ngType = rawVal === null ? 'null'
              : Array.isArray(rawVal) ? `array(${rawVal.length})`
              : typeof rawVal;
          }

          const hasNgApi = !!(window.ng?.getComponent);

          emitDebug('deal-search-miss', {
            miss: dealSearchMissCount,
            appRoot: !!appRoot,
            ngCtx: hasNgCtx,
            ngApi: hasNgApi,
            ngProps,
            ngType,
            nameBars: nameBarCount,
            nameBarClasses: nameBarClassCount,
            simpleRoots: simpleRoots.filter(Boolean).length,
            simpleVisited: simpleStats.visited || 0,
            broadRoots: broadRoots.length,
            broadVisited: broadStats.visited || 0
          });
        }
        cachedDeal = null;
        return null;
      }
    }

    cachedDeal = isDealLike(holder) ? holder : holder.deal || holder.game?.deal || null;
    dealSearchHitCount += 1;
    if (dealSearchHitCount <= 3) {
      emitDebug('deal-found', {
        hit: dealSearchHitCount,
        missesBefore: dealSearchMissCount,
        declarer: cachedDeal?.declarer,
        dummy: cachedDeal?.dummy,
        trick: cachedDeal?.currentTrick
      });
    }
    return cachedDeal;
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

  function isVisibleElement(element) {
    if (!element?.isConnected) return false;

    const style = window.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }

    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function describeOccupants(occupants) {
    return Object.entries(occupants)
      .map(([id, name]) => `${SEAT_ORDER[id]}:${name}`)
      .join(' ');
  }

  // BBO renders the name bars as [bottom, left, top, right] which is always
  // [viewer, LHO, partner, RHO] — the default South-at-bottom order by id:
  const DEFAULT_BAR_SEAT_IDS = [2, 3, 0, 1]; // S, W, N, E

  /**
   * Map name bars to compass seats by matching their displayed text against
   * usernames from sc_player_sit. Because the table layout is always a
   * rotation of [viewer, LHO, partner, RHO], ONE unambiguous match pins down
   * all four seats — robots sharing a display name can't block the mapping
   * as long as any single bar resolves. Conflicting matches return null.
   */
  function matchSeatsByUsername(bars) {
    const occupants = Object.entries(seatOccupants);
    const directionIds = { north: 0, east: 1, south: 2, west: 3 };
    const offsets = new Set();

    bars.forEach((bar, i) => {
      const text = (bar.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (!text) return;

      let seatId = null;
      if (directionIds[text] !== undefined) {
        // Empty chairs show the direction name
        seatId = directionIds[text];
      } else {
        const matches = occupants.filter(([, name]) => name && text.includes(name));
        if (matches.length === 1) {
          seatId = Number(matches[0][0]);
        }
      }

      if (seatId !== null) {
        offsets.add((seatId - DEFAULT_BAR_SEAT_IDS[i] + 4) % 4);
      }
    });

    if (offsets.size !== 1) return null;
    const offset = offsets.values().next().value;
    return DEFAULT_BAR_SEAT_IDS.map((id) => (id + offset) % 4);
  }

  function getNameBarSeats() {
    // Mirror BBOObserver's selection exactly (first 4 VISIBLE .nameBarClass
    // elements) so that index i here refers to the same physical name bar the
    // observer watches at index i. Selecting the first 4 `name-bar` hosts
    // instead would misalign the seat mapping whenever BBO renders hidden or
    // extra name bars, attributing every seat's time to the wrong player.
    const bars = Array.from(document.querySelectorAll('.nameBarClass'))
      .filter(isVisibleElement)
      .slice(0, 4);
    if (bars.length < 4) return null;

    // Angular component lookup first (exact when the debug API is available)
    const ngSeats = bars.map((bar) => findNameBarSeat(bar.closest('name-bar') || bar));
    const seats = ngSeats.every(isSeatId) ? ngSeats : matchSeatsByUsername(bars);

    if (seats) {
      const signature = seats.join(',');
      if (signature !== lastSeatMapSignature) {
        lastSeatMapSignature = signature;
        emitDebug('seat-map', {
          bars: seats.map((id) => SEAT_ORDER[id]).join(','),
          via: ngSeats.every(isSeatId) ? 'angular' : 'username',
          occupants: describeOccupants(seatOccupants)
        });
      }
    }
    return seats;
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

    if (deal) {
      updateKnownDealState(deal);
    }

    const boardNumber = getBoardNumber(deal) ?? lastKnownDealState.boardNumber ?? trafficState.boardNumber;
    if (deal && (dealSequence === 0 || deal !== lastDealRef || boardNumber !== lastBoardNumber)) {
      registerDeal(deal);
    }

    return {
      tableKey: trafficState.tableKey,
      dealKey: trafficState.dealKey || dealSequence,
      boardNumber,
      whosTurn: deal?.whosTurn ?? lastKnownDealState.whosTurn,
      declarer: deal?.declarer ?? lastKnownDealState.declarer,
      dummy: deal?.dummy ?? lastKnownDealState.dummy,
      currentTrick: deal?.currentTrick ?? lastKnownDealState.currentTrick,
      tableActive: trafficState.tableActive,
      wsHooked: trafficState.wsHooked,
      wsInCount: trafficState.wsInCount,
      wsOutCount: trafficState.wsOutCount,
      nameBarSeats: getNameBarSeats(),
      dealDumpTags: lastDealDump?.tags ?? null,
      dealDumpAttrs: lastDealDump?.attrs ?? null,
      dealDumpAttrNames: lastDealDump?.allAttrNames ?? null,
      dealDumpContract: lastDealDump?.contract ?? null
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
