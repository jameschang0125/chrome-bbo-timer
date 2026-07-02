'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'core', 'timer-engine.js'),
  'utf8'
);

/**
 * Load TimerEngine with a controllable clock.
 * Returns { TimerEngine, clock } where clock.advance(ms) moves fake time.
 */
function load() {
  let now = 1_000_000;
  const clock = {
    advance(ms) { now += ms; },
    now() { return now; }
  };
  const FakeDate = { now: () => now };
  // The interval loop is not exercised in tests; snapshot() drives assertions.
  const factory = new Function(
    'Date', 'setInterval', 'clearInterval',
    `${source}; return TimerEngine;`
  );
  const TimerEngine = factory(FakeDate, () => 0, () => {});
  return { TimerEngine, clock };
}

test('attributes elapsed time to the active seat only', () => {
  const { TimerEngine, clock } = load();
  const engine = new TimerEngine();

  engine.setActive('N');
  clock.advance(5000);
  engine.setActive(null);

  const { totals } = engine.snapshot();
  assert.deepStrictEqual(totals, { N: 5000, E: 0, S: 0, W: 0 });
});

test('switching seats accumulates each turn to the right seat', () => {
  const { TimerEngine, clock } = load();
  const engine = new TimerEngine();

  engine.setActive('N');
  clock.advance(2000);
  engine.setActive('E');
  clock.advance(3000);
  engine.setActive('S');
  clock.advance(1000);
  engine.setActive(null);

  const { totals } = engine.snapshot();
  assert.deepStrictEqual(totals, { N: 2000, E: 3000, S: 1000, W: 0 });
});

test('snapshot includes in-flight time without double counting', () => {
  const { TimerEngine, clock } = load();
  const engine = new TimerEngine();

  engine.setActive('W');
  clock.advance(1500);

  assert.strictEqual(engine.snapshot().totals.W, 1500);
  // A second snapshot must not accumulate anything extra.
  assert.strictEqual(engine.snapshot().totals.W, 1500);

  clock.advance(500);
  assert.strictEqual(engine.snapshot().totals.W, 2000);
});

test('pause (setActive null) stops the clock', () => {
  const { TimerEngine, clock } = load();
  const engine = new TimerEngine();

  engine.setActive('E');
  clock.advance(1000);
  engine.setActive(null);
  clock.advance(9000); // paused — nobody should be charged

  const { totals } = engine.snapshot();
  assert.deepStrictEqual(totals, { N: 0, E: 1000, S: 0, W: 0 });
});

test('finishDeal archives per-deal splits and keeps running totals', () => {
  const { TimerEngine, clock } = load();
  const engine = new TimerEngine();

  engine.setActive('N');
  clock.advance(4000);
  engine.finishDeal('1');

  engine.setActive('S');
  clock.advance(6000);
  engine.finishDeal('2');

  const snap = engine.snapshot();
  assert.strictEqual(snap.dealHistory.length, 2);
  // Most recent deal first
  assert.strictEqual(snap.dealHistory[0].label, '2');
  assert.deepStrictEqual(snap.dealHistory[0].elapsed, { N: 0, E: 0, S: 6000, W: 0 });
  assert.strictEqual(snap.dealHistory[1].label, '1');
  assert.deepStrictEqual(snap.dealHistory[1].elapsed, { N: 4000, E: 0, S: 0, W: 0 });
  // Totals span both deals
  assert.deepStrictEqual(snap.totals, { N: 4000, E: 0, S: 6000, W: 0 });
  // Current deal counters were reset
  assert.deepStrictEqual(snap.currentDeal, { N: 0, E: 0, S: 0, W: 0 });
});

test('finishDeal with no elapsed time does not create an empty history row', () => {
  const { TimerEngine } = load();
  const engine = new TimerEngine();

  engine.finishDeal('1');
  assert.strictEqual(engine.snapshot().dealHistory.length, 0);
});

test('lastActionElapsed reports the previous completed turn and live in-flight turn', () => {
  const { TimerEngine, clock } = load();
  const engine = new TimerEngine();

  engine.setActive('N');
  clock.advance(2500);
  engine.setActive('E'); // N's action finalized at 2500
  clock.advance(1000);

  const snap = engine.snapshot();
  assert.strictEqual(snap.actionElapsed.N, 2500);
  assert.strictEqual(snap.actionElapsed.E, 1000); // in-flight
});

test('reset clears totals, current deal, and history', () => {
  const { TimerEngine, clock } = load();
  const engine = new TimerEngine();

  engine.setActive('N');
  clock.advance(2000);
  engine.finishDeal('1');
  engine.setActive('E');
  clock.advance(2000);
  engine.reset();

  const snap = engine.snapshot();
  assert.deepStrictEqual(snap.totals, { N: 0, E: 0, S: 0, W: 0 });
  assert.deepStrictEqual(snap.currentDeal, { N: 0, E: 0, S: 0, W: 0 });
  assert.strictEqual(snap.dealHistory.length, 0);

  clock.advance(5000); // must stay paused after reset
  assert.deepStrictEqual(engine.snapshot().totals, { N: 0, E: 0, S: 0, W: 0 });
});
