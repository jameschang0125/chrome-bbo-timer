'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const engineSource = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'core', 'timer-engine.js'),
  'utf8'
);
const contentSource = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'content', 'content-main.js'),
  'utf8'
);

/**
 * Load content-main.js with the real TimerEngine, a fake clock, and fake
 * Overlay/BBOObserver, then drive it like BBO would:
 *  - sim.active(seat)      → observer reports a highlighted name bar
 *  - sim.pageState(detail) → the page bridge publishes WS-derived state
 *  - sim.snapshot()        → latest engine state as seen by the overlay
 */
function loadContent() {
  let now = 5_000_000;
  const updates = [];
  const hooks = {};
  const tickFns = [];
  const listeners = new Map();

  class FakeDate {
    static now() { return now; }
    toLocaleTimeString() { return '00:00:00'; }
  }

  class FakeOverlay {
    mount() {}
    setDebugState() {}
    onReset(fn) { hooks.reset = fn; }
    update(state, activeSeat) { updates.push({ state, activeSeat }); }
  }

  class FakeBBOObserver {
    onActiveChange(fn) { hooks.activeChange = fn; }
    onNewBoard(fn) { hooks.newBoard = fn; }
    onBoardChange(fn) { hooks.boardChange = fn; }
    setSeatPositions(seats) { hooks.seatPositions = seats; }
    start() { return true; }
  }

  const nameBars = [{}, {}, {}, {}];
  const documentStub = {
    documentElement: {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    querySelectorAll(selector) {
      return selector === '.nameBarClass' ? nameBars : [];
    },
    querySelector: () => null
  };

  const sandbox = {
    document: documentStub,
    Date: FakeDate,
    setInterval: (fn) => { tickFns.push(fn); return tickFns.length; },
    clearInterval: () => {},
    Overlay: FakeOverlay,
    BBOObserver: FakeBBOObserver,
    MutationObserver: class { observe() {} disconnect() {} },
    JSON,
    Number,
    Object,
    Array,
    String,
    Math,
    console
  };
  sandbox.window = {};
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(
    `${engineSource}\n;globalThis.TimerEngine = TimerEngine;`,
    sandbox,
    { filename: 'timer-engine.js' }
  );
  vm.runInContext(contentSource, sandbox, { filename: 'content-main.js' });

  assert.strictEqual(sandbox.window.__bboTimerInitialized, true, 'content script must initialize');

  return {
    hooks,
    advance(ms) { now += ms; },
    active(seat) { hooks.activeChange(seat); },
    pageState(detail) {
      for (const fn of listeners.get('bbo-timer:page-state') || []) {
        fn({ detail });
      }
    },
    snapshot() {
      for (const fn of tickFns) fn(); // force an engine tick → overlay update
      const { state, activeSeat } = updates[updates.length - 1];
      // Objects from the vm context have foreign prototypes; normalize so
      // deepStrictEqual compares by value.
      return { state: JSON.parse(JSON.stringify(state)), activeSeat };
    }
  };
}

function basePageState(overrides = {}) {
  return {
    tableKey: 0,
    dealKey: 1,
    boardNumber: 7,
    whosTurn: null,
    declarer: null,
    dummy: null,
    currentTrick: -1,
    tableActive: true,
    wsHooked: true,
    wsInCount: 1,
    wsOutCount: 0,
    nameBarSeats: null,
    ...overrides
  };
}

test('time is attributed to the highlighted seat and follows seat changes', () => {
  const sim = loadContent();

  sim.active('N');
  sim.advance(3000);
  sim.active('E');
  sim.advance(1000);
  sim.active(null); // pause between turns
  sim.advance(60_000);

  const { state } = sim.snapshot();
  assert.deepStrictEqual(state.totals, { N: 3000, E: 1000, S: 0, W: 0 });
});

test("during play, dummy's highlighted time is charged to the declarer", () => {
  const sim = loadContent();

  sim.pageState(basePageState({ declarer: 0, dummy: 2, currentTrick: 0 }));
  sim.active('S'); // dummy's name bar highlighted — declarer (N) is thinking
  sim.advance(2000);

  const { state, activeSeat } = sim.snapshot();
  assert.strictEqual(activeSeat, 'N');
  assert.strictEqual(state.totals.N, 2000);
  assert.strictEqual(state.totals.S, 0);
});

test('REGRESSION: unknown trick (null) must NOT trigger the dummy redirect', () => {
  const sim = loadContent();

  // declarer/dummy known but play state unknown — e.g. stale carry-over.
  // `null >= 0` is true in JS; the redirect used to fire here.
  sim.pageState(basePageState({ declarer: 0, dummy: 2, currentTrick: null }));
  sim.active('S');
  sim.advance(2000);

  const { state, activeSeat } = sim.snapshot();
  assert.strictEqual(activeSeat, 'S', "dummy redirect must not fire when trick is unknown");
  assert.strictEqual(state.totals.S, 2000);
  assert.strictEqual(state.totals.N, 0);
});

test('REGRESSION: declarer must not be mis-inferred from a bidder while trick is unknown', () => {
  const sim = loadContent();

  // No trick info at all (currentTrick stays null). The old code treated the
  // first highlighted seat (a bidder!) as the opening leader, locked in a
  // wrong declarer/dummy, and then redirected S's time to N.
  sim.active('E');
  sim.advance(1000);
  sim.active('S');
  sim.advance(2000);

  const { state, activeSeat } = sim.snapshot();
  assert.strictEqual(activeSeat, 'S');
  assert.deepStrictEqual(state.totals, { N: 0, E: 1000, S: 2000, W: 0 });
});

test('opening-lead inference uses the seat active BEFORE trick 0, not the current one', () => {
  const sim = loadContent();

  sim.pageState(basePageState({ currentTrick: -1 }));
  sim.active('E'); // E bids
  sim.advance(1000);
  sim.active('W'); // auction over, W is on lead and thinking
  sim.advance(2000);

  // Lead card played: WS reports trick 0. Leader was W → declarer is S,
  // dummy is N — even though the highlight now moves on to dummy (N).
  sim.pageState(basePageState({ currentTrick: 0 }));
  sim.active('N'); // dummy highlighted → declarer S is actually thinking
  sim.advance(4000);

  const { state, activeSeat } = sim.snapshot();
  assert.strictEqual(activeSeat, 'S');
  assert.strictEqual(state.totals.S, 4000, "dummy's time goes to inferred declarer S");
  assert.strictEqual(state.totals.N, 0);
  assert.strictEqual(state.totals.E, 1000);
  assert.strictEqual(state.totals.W, 2000);
});

test('deal boundary archives the finished deal under the OLD board label and clears play roles', () => {
  const sim = loadContent();

  sim.pageState(basePageState({ dealKey: 1, boardNumber: 7, declarer: 0, dummy: 2, currentTrick: 0 }));
  sim.active('E');
  sim.advance(5000);

  // Next board arrives
  sim.pageState(basePageState({ dealKey: 2, boardNumber: 8 }));

  const { state } = sim.snapshot();
  assert.strictEqual(state.dealHistory.length, 1);
  assert.strictEqual(state.dealHistory[0].label, '7', 'archived deal keeps the old board label');
  assert.strictEqual(state.dealHistory[0].elapsed.E, 5000);
  assert.strictEqual(state.totals.E, 5000, 'running totals persist across deals');
  assert.deepStrictEqual(state.currentDeal, { N: 0, E: 0, S: 0, W: 0 });

  // Stale declarer/dummy must not redirect during the next deal's auction
  sim.active('S');
  sim.advance(1000);
  assert.strictEqual(sim.snapshot().activeSeat, 'S');
});

test('leaving the table pauses the clock', () => {
  const sim = loadContent();

  sim.pageState(basePageState());
  sim.active('W');
  sim.advance(2000);
  sim.pageState(basePageState({ tableActive: false }));
  sim.advance(30_000);

  const { state, activeSeat } = sim.snapshot();
  assert.strictEqual(activeSeat, null);
  assert.strictEqual(state.totals.W, 2000);
});

test('reset zeroes everything and resumes timing the currently active seat', () => {
  const sim = loadContent();

  sim.active('N');
  sim.advance(3000);
  sim.hooks.reset();
  sim.advance(2000);

  const { state, activeSeat } = sim.snapshot();
  assert.strictEqual(activeSeat, 'N', 'still N to move after reset');
  assert.deepStrictEqual(state.totals, { N: 2000, E: 0, S: 0, W: 0 });
});
