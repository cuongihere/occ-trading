import test from 'node:test';
import assert from 'node:assert/strict';
import {M15} from './occ-signal-engine.mjs';
import {EntryComparison} from './entry-comparison.mjs';

const symbol = 'NEARUSDT';
const start = 8 * M15;
function observe(now = start) {
  const changes = [];
  const engine = new EntryComparison({symbol, onRow: row => changes.push(row)});
  engine.resume(now);
  return {engine, changes};
}
function tick(engine, offset, price, previous = -1, barTime = start, id = offset) {
  engine.trade({symbol, time: barTime + offset, price, id}, {
    barTime, previous, triggerPrice: 100,
  });
}
function close(engine, side, price, time = start) {
  const bar = {symbol, time, close: price, closeTime: time + M15 - 1};
  const signal = side ? {symbol, side, barTime: time, triggerPrice: 100} : null;
  engine.close(bar, signal);
}

test('only first strict cross is recorded, then paired with canonical M15 confirmation', () => {
  const {engine, changes} = observe();
  tick(engine, 1, 100);
  tick(engine, 2, 99);
  tick(engine, 3, 101);
  tick(engine, 4, 98);
  tick(engine, 5, 102);
  close(engine, 'LONG', 105);
  tick(engine, 10, 102);
  close(engine, 'LONG', 105);
  assert.deepEqual(changes.map(row => row.status), ['PENDING', 'CONFIRMED']);
  const row = changes.at(-1);
  assert.equal(row.earlyPrice, 101);
  assert.equal(row.confirmedPrice, 105);
  assert.equal(row.leadMs, M15 - 3);
  assert.ok(Math.abs(row.improvementBps - (4 / 105 * 10000)) < 1e-10);
});

test('first short price worse than the close is a negative improvement', () => {
  const {engine, changes} = observe();
  tick(engine, 1, 95, 1);
  close(engine, 'SHORT', 99);
  assert.equal(changes.at(-1).status, 'CONFIRMED');
  assert.ok(changes.at(-1).improvementBps < 0);
});

test('from a tied prior close an early signal in either direction may withdraw', () => {
  const {engine, changes} = observe();
  tick(engine, 1, 101, 0);
  tick(engine, 2, 98, 0);
  close(engine, 'SHORT', 97);
  const [long, short] = changes.slice(2);
  assert.equal(long.side, 'LONG');
  assert.equal(long.status, 'WITHDRAWN');
  assert.equal(long.confirmedPrice, null);
  assert.equal(long.improvementBps, null);
  assert.equal(short.side, 'SHORT');
  assert.equal(short.status, 'CONFIRMED');
  assert.ok(short.improvementBps > 0);
});

test('partial first candle does not manufacture an early entry and repeated resume is idempotent', () => {
  const {engine, changes} = observe(start + 1);
  tick(engine, 3, 101);
  close(engine, 'LONG', 104);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].status, 'CONFIRMED_ONLY');
  assert.equal(changes[0].earlyPrice, null);
  engine.resume(start + M15 + 50);
  tick(engine, 70, 98, 1, start + M15);
  close(engine, null, 100, start + M15);
  assert.deepEqual(changes.slice(1).map(row => row.status), ['PENDING', 'WITHDRAWN']);
});

test('interrupted observation retains evidence without counting it as a complete paired sample', () => {
  const {engine, changes} = observe();
  tick(engine, 1, 101);
  engine.interrupt();
  engine.interrupt();
  engine.resume(start + 10);
  tick(engine, 12, 104);
  close(engine, 'LONG', 110);
  assert.deepEqual(changes.map(row => row.status), ['PENDING', 'INCOMPLETE', 'INCOMPLETE']);
  assert.equal(changes.at(-1).earlyPrice, 101);
  assert.equal(changes.at(-1).confirmedPrice, 110);
  assert.equal(changes.at(-1).improvementBps, null);
});

test('missing or nonlive closes invalidate pending observations and older events stay ignored', () => {
  const {engine, changes} = observe();
  tick(engine, 1, 101);
  close(engine, null, 99, start + M15);
  close(engine, 'LONG', 103);
  tick(engine, 2, 102);
  const thirdBar = start + 2 * M15;
  tick(engine, 3, 95, 1, thirdBar);
  engine.skip(thirdBar);
  close(engine, 'SHORT', 99, thirdBar);
  assert.deepEqual(changes.map(row => row.status), ['PENDING', 'INCOMPLETE', 'PENDING', 'INCOMPLETE']);
});

test('reordered or duplicate ticks, other symbols, and mismatched candle context cannot trigger entries', () => {
  const {engine, changes} = observe();
  tick(engine, 30, 99);
  tick(engine, 25, 103, -1, start, 31);
  tick(engine, 32, 103, -1, start, 30);
  const basis = {barTime: start, triggerPrice: 100, previous: -1};
  engine.trade({symbol: 'BTCUSDT', time: start + 40, price: 110}, basis);
  engine.trade({symbol, time: start + M15, price: 110}, basis);
  engine.trade({symbol, time: start + 44, price: 110}, null);
  close(engine, null, 99);
  assert.deepEqual(changes, []);
});
