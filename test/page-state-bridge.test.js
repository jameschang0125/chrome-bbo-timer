'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'content', 'page-state-bridge.js'),
  'utf8'
);

/**
 * Load the page bridge in a sandbox with a fake WebSocket + minimal DOM.
 * Returns helpers to feed WS frames into the hook and read published state.
 */
function loadBridge({ nameBars = [] } = {}) {
  const pageStates = [];
  const debugEvents = [];
  const listeners = new Map();

  const documentStub = {
    body: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      if (event.type === 'bbo-timer:page-state') pageStates.push(event.detail);
      if (event.type === 'bbo-timer:debug') debugEvents.push(event.detail);
      for (const fn of listeners.get(event.type) || []) fn(event);
      return true;
    },
    querySelector: () => null,
    querySelectorAll: (selector) => (selector === '.nameBarClass' ? nameBars : []),
    getElementById: () => null
  };

  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this._messageListeners = [];
    }
    addEventListener(type, fn) {
      if (type === 'message') this._messageListeners.push(fn);
    }
    send() {}
  }

  class FakeCustomEvent {
    constructor(type, opts) {
      this.type = type;
      this.detail = opts ? opts.detail : undefined;
    }
  }

  const sandbox = {
    document: documentStub,
    CustomEvent: FakeCustomEvent,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    setInterval: () => 0,
    clearInterval: () => {},
    Date,
    JSON,
    Number,
    Promise,
    console,
    TextDecoder,
    ArrayBuffer,
    WeakSet,
    Set,
    Map
  };
  sandbox.window = sandbox;
  sandbox.WebSocket = FakeWebSocket;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'page-state-bridge.js' });

  // The bridge replaced window.WebSocket with its hooked subclass.
  const ws = new sandbox.window.WebSocket('wss://fake.bbo');

  return {
    pageStates,
    debugEvents,
    lastState: () => pageStates[pageStates.length - 1],
    /** Deliver a server→client text frame through the WS hook. */
    async receive(text) {
      for (const fn of ws._messageListeners) fn({ data: text });
      // decodeWsData resolves a promise; flush microtasks/macrotask.
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
}

test('full-history frame: declarer computed from dealer + auction (3 trailing passes)', async () => {
  const bridge = loadBridge();

  await bridge.receive(
    '<sc_deal dealer="south" board_number="3">' +
    '<sc_call_made call="1N"><sc_call_made call="p">' +
    '<sc_call_made call="p"><sc_call_made call="p">'
  );

  const state = bridge.lastState();
  assert.strictEqual(state.boardNumber, 3);
  assert.strictEqual(state.declarer, 2, 'South (2) bid 1N and should declare');
  assert.strictEqual(state.dummy, 0, 'North (0) is dummy');
});

test('play started: auction treated complete even when BBO omits final passes', async () => {
  const bridge = loadBridge();

  await bridge.receive(
    '<sc_deal dealer="north" board_number="9">' +
    '<sc_call_made call="1N"><sc_call_made call="p"><sc_call_made call="p">' +
    '<sc_card_played card="S2">'
  );

  const state = bridge.lastState();
  assert.strictEqual(state.declarer, 0, 'North (0) declares 1N');
  assert.strictEqual(state.dummy, 2);
  assert.strictEqual(state.currentTrick, 0);
});

test('live auction: ALL calls in a bundled frame are counted (seat rotation stays aligned)', async () => {
  const bridge = loadBridge();

  // Auction (dealer N): N pass, E pass bundled in ONE frame, then S 1H, W/N/E pass.
  // If the bundled frame contributed only one pass, every later call would be
  // rotated one seat and East — not South — would be computed as declarer.
  await bridge.receive('<sc_deal dealer="north" board_number="1">');
  await bridge.receive('<sc_call_made call="p"><sc_call_made call="p">');
  await bridge.receive('<sc_call_made call="1H">');
  await bridge.receive('<sc_call_made call="p">');
  await bridge.receive('<sc_call_made call="p">');
  await bridge.receive('<sc_call_made call="p">');
  await bridge.receive('<sc_card_played card="DA">');

  const state = bridge.lastState();
  assert.strictEqual(state.declarer, 2, 'South (2) bid 1H and should declare');
  assert.strictEqual(state.dummy, 0);
});

test('declarer is the FIRST of the declaring side to bid the final strain', async () => {
  const bridge = loadBridge();

  // Dealer N: N 1H, E p, S 4H, W p, N p, E p → contract 4H by N/S,
  // North bid hearts first, so North declares even though South bid 4H.
  await bridge.receive(
    '<sc_deal dealer="north" board_number="2">' +
    '<sc_call_made call="1H"><sc_call_made call="p">' +
    '<sc_call_made call="4H"><sc_call_made call="p">' +
    '<sc_call_made call="p"><sc_call_made call="p">'
  );

  const state = bridge.lastState();
  assert.strictEqual(state.declarer, 0, 'North (0) bid hearts first');
  assert.strictEqual(state.dummy, 2);
});

test('mixed N/NT notation resolves to the same strain', async () => {
  const bridge = loadBridge();

  // Dealer W: W 1N, N p, E 3NT, S p, W p, N p → E/W side; West bid the
  // notrump strain first, so West (3) declares.
  await bridge.receive(
    '<sc_deal dealer="west" board_number="4">' +
    '<sc_call_made call="1N"><sc_call_made call="p">' +
    '<sc_call_made call="3NT"><sc_call_made call="p">' +
    '<sc_call_made call="p"><sc_call_made call="p">'
  );

  const state = bridge.lastState();
  assert.strictEqual(state.declarer, 3, 'West (3) bid notrump first');
  assert.strictEqual(state.dummy, 1);
});

test('historical board replays (request_id d~) do not clobber the live deal', async () => {
  const bridge = loadBridge();

  await bridge.receive(
    '<sc_deal dealer="south" board_number="3">' +
    '<sc_call_made call="1N"><sc_call_made call="p">' +
    '<sc_call_made call="p"><sc_call_made call="p">'
  );
  const before = bridge.lastState();
  assert.strictEqual(before.declarer, 2);

  await bridge.receive(
    '<sc_board_details request_id="d~42">' +
    '<sc_deal dealer="west" board_number="1">' +
    '<sc_call_made call="4S"><sc_call_made call="p">' +
    '<sc_call_made call="p"><sc_call_made call="p">'
  );

  const after = bridge.lastState();
  assert.strictEqual(after.declarer, 2, 'replay must not change declarer');
  assert.strictEqual(after.boardNumber, 3, 'replay must not change board number');
  assert.strictEqual(after.dealKey, before.dealKey, 'replay must not start a new deal');
});

test('a new deal clears the previous declarer/dummy and bumps dealKey', async () => {
  const bridge = loadBridge();

  await bridge.receive(
    '<sc_deal dealer="south" board_number="3">' +
    '<sc_call_made call="1N"><sc_call_made call="p">' +
    '<sc_call_made call="p"><sc_call_made call="p">'
  );
  const firstDealKey = bridge.lastState().dealKey;
  assert.strictEqual(bridge.lastState().declarer, 2);

  await bridge.receive('<sc_deal dealer="east" board_number="4">');

  const state = bridge.lastState();
  assert.strictEqual(state.declarer, null, 'declarer must reset for the new deal');
  assert.strictEqual(state.dummy, null);
  assert.strictEqual(state.boardNumber, 4);
  assert.ok(state.dealKey > firstDealKey, 'dealKey must advance');
});

test('REGRESSION: join bundle with sc_deal_blast_complete keeps the bundled auction calls', async () => {
  const bridge = loadBridge();

  // Reconstructed from a real debug log: user joins table 546040 mid-auction
  // on board 11. One frame bundles running score + deal + the auction so far
  // (S p, W p, N p, E 1S) + player sits + blast-complete. The old code let
  // the sc_deal_blast_complete pass wipe the 4 bundled calls, so the live
  // tail (p, 4S, p, p, p) lined up with the right seats only by luck and W
  // — not E, who bid spades first — was computed as declarer.
  await bridge.receive(
    '<sc_running_score table_id="546040" scorens="0" scoreew="0" />' +
    '<sc_deal table_id="546040" dealer="south" vul="o" board_number="11">' +
    '<sc_call_made call="p" /><sc_call_made call="p" />' +
    '<sc_call_made call="p" /><sc_call_made call="1S" />' +
    '<sc_player_sit username="someone" seat="south" />' +
    '<sc_deal_blast_complete table_id="546040" />'
  );
  await bridge.receive('<sc_call_made call="p" />');
  await bridge.receive('<sc_call_made call="4S" />');
  await bridge.receive('<sc_call_made call="p" />');
  await bridge.receive('<sc_call_made call="p" />');
  await bridge.receive('<sc_call_made call="p" />');
  await bridge.receive('<sc_card_played table_id="546040" card="CA" />');

  const state = bridge.lastState();
  assert.strictEqual(state.declarer, 1, 'East (1) bid spades first for E-W and declares');
  assert.strictEqual(state.dummy, 3, 'West (3) is dummy');
});

test('standalone sc_deal_blast_complete frame does not wipe calls already collected', async () => {
  const bridge = loadBridge();

  await bridge.receive('<sc_deal dealer="north" board_number="2"><sc_call_made call="1N">');
  await bridge.receive('<sc_deal_blast_complete table_id="1" />');
  await bridge.receive('<sc_call_made call="p" />');
  await bridge.receive('<sc_call_made call="p" />');
  await bridge.receive('<sc_call_made call="p" />');
  await bridge.receive('<sc_card_played card="H2" />');

  const state = bridge.lastState();
  assert.strictEqual(state.declarer, 0, "North's 1N must survive the blast-complete frame");
  assert.strictEqual(state.dummy, 2);
});

// 13-card hands in BBO's grouped format (suit letter followed by ranks).
const HANDS =
  ' north="SAKQJHAKQDAKQCAKQ" east="ST98HJT9DJT9CJT98"' +
  ' south="S765H876D876C7654" west="S432H5432D5432C32"';

test('declarer is determined from the hands + opening lead, even with NO auction captured', async () => {
  const bridge = loadBridge();

  // Every sc_call_made frame was missed (worst case) — hands still decide.
  await bridge.receive(`<sc_deal dealer="north" board_number="6"${HANDS}>`);
  await bridge.receive('<sc_card_played card="D5" />'); // D5 is in West's hand

  const state = bridge.lastState();
  // Leader W(3) → declarer to the leader's right = S(2), dummy = N(0)
  assert.strictEqual(state.declarer, 2);
  assert.strictEqual(state.dummy, 0);
});

test('hands-based lead detection beats a partially captured (wrong) auction', async () => {
  const bridge = loadBridge();

  await bridge.receive(`<sc_deal dealer="north" board_number="6"${HANDS}>`);
  // Only the tail of the auction was captured — rotation is misaligned and
  // would compute a wrong declarer.
  await bridge.receive('<sc_call_made call="4S" />');
  await bridge.receive('<sc_call_made call="p" />');
  await bridge.receive('<sc_call_made call="p" />');
  await bridge.receive('<sc_call_made call="p" />');
  await bridge.receive('<sc_card_played card="HJ" />'); // HJ is in East's hand

  const state = bridge.lastState();
  // Leader E(1) → declarer N(0), dummy S(2) — regardless of the bad auction
  assert.strictEqual(state.declarer, 0);
  assert.strictEqual(state.dummy, 2);
});

test('mid-play join: declarer recovered from hands when the bundled auction is unparseable', async () => {
  const bridge = loadBridge();

  // Join bundle: deal + truncated auction (incomplete, no trailing passes
  // captured... auction parse fails) + cards already played.
  await bridge.receive(
    `<sc_deal dealer="north" board_number="6"${HANDS}>` +
    '<sc_card_played card="D5" /><sc_card_played card="DA" />'
  );

  const state = bridge.lastState();
  assert.strictEqual(state.declarer, 2, 'first card after sc_deal (D5, West) is the lead → declarer S');
  assert.strictEqual(state.dummy, 0);
  assert.strictEqual(state.currentTrick, 0);
});

test('hidden hands (playing mode) fall back to auction-based declarer', async () => {
  const bridge = loadBridge();

  // Only the viewer's own hand is visible; the lead card is not in it.
  await bridge.receive(
    '<sc_deal dealer="north" board_number="6" south="S765H876D876C7654">' +
    '<sc_call_made call="1N"><sc_call_made call="p">' +
    '<sc_call_made call="p"><sc_call_made call="p">'
  );
  await bridge.receive('<sc_card_played card="D5" />');

  const state = bridge.lastState();
  assert.strictEqual(state.declarer, 0, 'auction says North declares 1N');
  assert.strictEqual(state.dummy, 2);
});

/** Fake visible .nameBarClass element as content of a BBO name bar. */
function makeNameBar(text) {
  return {
    isConnected: true,
    textContent: text,
    closest: () => null,
    getBoundingClientRect: () => ({ width: 120, height: 22 })
  };
}

test('seat mapping by username: viewer sitting East gets the rotated layout', async () => {
  // DOM order is [bottom, left, top, right] = [viewer, LHO, partner, RHO].
  const bridge = loadBridge({
    nameBars: [
      makeNameBar('EastGuy'),
      makeNameBar('SouthGal'),
      makeNameBar('WestGuy'),
      makeNameBar('NorthGal')
    ]
  });

  await bridge.receive(
    '<sc_player_sit username="EastGuy" seat="east" />' +
    '<sc_player_sit username="SouthGal" seat="south" />' +
    '<sc_player_sit username="WestGuy" seat="west" />' +
    '<sc_player_sit username="NorthGal" seat="north" />'
  );

  const seats = bridge.lastState().nameBarSeats;
  assert.strictEqual(String(seats), '1,2,3,0', 'bottom=E(1), left=S(2), top=W(3), right=N(0)');
});

test('seat mapping works from a single unambiguous match (three robots)', async () => {
  const bridge = loadBridge({
    nameBars: [
      makeNameBar('Robot'),
      makeNameBar('Robot'),
      makeNameBar('Robot'),
      makeNameBar('HumanMe') // right = RHO of the viewer
    ]
  });

  await bridge.receive(
    '<sc_player_sit username="Robot" seat="east" />' +
    '<sc_player_sit username="Robot" seat="south" />' +
    '<sc_player_sit username="Robot" seat="west" />' +
    '<sc_player_sit username="HumanMe" seat="north" />'
  );

  // HumanMe (N, id 0) sits at DOM index 3 (RHO) → viewer is East.
  const seats = bridge.lastState().nameBarSeats;
  assert.strictEqual(String(seats), '1,2,3,0');
});

test('seat mapping stays null when no name bar text matches any occupant', async () => {
  const bridge = loadBridge({
    nameBars: [
      makeNameBar('someone'),
      makeNameBar('other'),
      makeNameBar('third'),
      makeNameBar('fourth')
    ]
  });

  await bridge.receive('<sc_player_sit username="Unrelated" seat="north" />');

  assert.strictEqual(bridge.lastState().nameBarSeats, null);
});

test('cards played counter only counts cards after the sc_deal tag', async () => {
  const bridge = loadBridge();

  // Frame bundling the tail of the previous board (2 cards) with a new deal.
  await bridge.receive(
    '<sc_card_played card="H3"><sc_card_played card="H9">' +
    '<sc_deal dealer="north" board_number="5">'
  );

  const state = bridge.lastState();
  assert.strictEqual(state.currentTrick, -1, 'new deal starts in the auction (trick -1)');
});
