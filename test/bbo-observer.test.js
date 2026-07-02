'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'content', 'bbo-observer.js'),
  'utf8'
);

const sandbox = {
  getComputedStyle: (el) => el.__computed,
  Map,
  Array,
  console
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(`${source}\n;globalThis.BBOObserver = BBOObserver;`, sandbox, {
  filename: 'bbo-observer.js'
});
const BBOObserver = sandbox.BBOObserver;

/** Fake .nameBarClass element. */
function makeBar({ inlineBg = '', computedBg = 'rgb(255, 255, 255)', hovered = false } = {}) {
  return {
    style: { backgroundColor: inlineBg, color: '' },
    __computed: { backgroundColor: computedBg, color: 'rgb(0, 0, 0)' },
    matches: (selector) => selector === ':hover' && hovered
  };
}

/** Run active-player detection over 4 fake bars; returns the detected seat. */
function detect(bars) {
  const observer = new BBOObserver();
  observer._nameBars = bars;
  let detected = 'not-called';
  observer.onActiveChange((seat) => { detected = seat; });
  observer._detectActive();
  return detected;
}

// Default seat mapping is by position: index 0=S, 1=W, 2=N, 3=E.

test('a bar with a known BBO highlight color is the active player', () => {
  const seat = detect([
    makeBar(),
    makeBar(),
    makeBar({ inlineBg: 'rgb(255, 206, 0)' }),
    makeBar()
  ]);
  assert.strictEqual(seat, 'N');
});

test('fallback: the one uniquely-styled bar is the active player', () => {
  const seat = detect([
    makeBar(),
    makeBar({ computedBg: 'rgb(10, 20, 30)' }),
    makeBar(),
    makeBar()
  ]);
  assert.strictEqual(seat, 'W');
});

test('no styling differences means nobody is active', () => {
  const seat = detect([makeBar(), makeBar(), makeBar(), makeBar()]);
  assert.strictEqual(seat, null);
});

test('REGRESSION: a hovered bar must not be mistaken for the active player', () => {
  // Hover styling makes W's bar unique — but the mouse is on it.
  const seat = detect([
    makeBar(),
    makeBar({ computedBg: 'rgb(10, 20, 30)', hovered: true }),
    makeBar(),
    makeBar()
  ]);
  assert.strictEqual(seat, null);
});

test('hover on one bar does not hide the genuinely active (known-color) bar', () => {
  const seat = detect([
    makeBar(),
    makeBar({ computedBg: 'rgb(10, 20, 30)', hovered: true }),
    makeBar(),
    makeBar({ inlineBg: 'rgb(204, 204, 154)' })
  ]);
  assert.strictEqual(seat, 'E');
});

test('hover on one bar does not hide another uniquely-styled active bar', () => {
  const seat = detect([
    makeBar(),
    makeBar({ computedBg: 'rgb(10, 20, 30)', hovered: true }),
    makeBar(),
    makeBar({ computedBg: 'rgb(90, 90, 90)' })
  ]);
  assert.strictEqual(seat, 'E');
});

test('custom seat mapping from page state is honored', () => {
  const observer = new BBOObserver();
  observer.setSeatPositions(['E', 'S', 'W', 'N']); // viewer sitting East
  observer._nameBars = [
    makeBar({ inlineBg: 'rgb(255, 206, 0)' }),
    makeBar(),
    makeBar(),
    makeBar()
  ];
  let detected = null;
  observer.onActiveChange((seat) => { detected = seat; });
  observer._detectActive();
  assert.strictEqual(detected, 'E');
});
