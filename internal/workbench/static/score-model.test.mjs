import test from 'node:test';
import assert from 'node:assert/strict';
import { orderPattern, orderTranspose, orderEntry, orderPatterns, orderLabel, grooveWarp, fxSummary } from './score-model.js';

test('order entries read both the string and the chain form', () => {
  assert.equal(orderPattern('a1'), 'a1');
  assert.equal(orderPattern({ pattern: 'a1', transpose: 5 }), 'a1');
  assert.equal(orderTranspose('a1'), 0);
  assert.equal(orderTranspose({ pattern: 'a1', transpose: -7 }), -7);
  assert.equal(orderTranspose({ pattern: 'a1' }), 0);
  for (const bad of [null, undefined, 3, {}, { pattern: 4 }, ['a1']]) assert.equal(orderPattern(bad), null);
  assert.equal(orderTranspose({ pattern: 'a', transpose: 1.5 }), 0);
  assert.equal(orderTranspose({ pattern: 'a', transpose: '5' }), 0);
  assert.deepEqual(orderPatterns({ order: ['a', { pattern: 'b', transpose: 2 }, 7] }), ['a', 'b', null]);
  assert.deepEqual(orderPatterns({}), []);
  assert.equal(orderLabel({ pattern: 'b', transpose: 2 }), 'b +2');
  assert.equal(orderLabel({ pattern: 'b', transpose: -12 }), 'b −12');
  assert.equal(orderLabel('b'), 'b');
});

test('orderEntry writes plain names unless transposed, like the Go marshaller', () => {
  assert.equal(orderEntry('a'), 'a');
  assert.equal(orderEntry('a', 0), 'a');
  assert.deepEqual(orderEntry('a', -3), { pattern: 'a', transpose: -3 });
});

test('groove warp keeps cycle boundaries and matches the compiler formula', () => {
  const swing = grooveWarp({ grid: 0.5, weights: [2, 1] });
  assert.equal(swing(0.5), 2 / 3);
  assert.equal(swing(0.25), 1 / 3);
  assert.equal(swing(0.75), 2 / 3 + 1 / 6);
  for (let beat = 0; beat < 64; beat++) assert.equal(swing(beat), beat);
  const odd = grooveWarp({ grid: 0.1, weights: [7, 5, 3.3] });
  let last = -1;
  for (let beat = 0; beat < 3; beat += 0.01) { assert.ok(odd(beat) >= last); last = odd(beat); }
  assert.ok(Math.abs(odd(2.1) - 2.1) < 1e-12);
  for (const bad of [null, {}, { grid: 0, weights: [1] }, { grid: 1, weights: [] }, { grid: 1, weights: [0] }]) assert.equal(grooveWarp(bad)(1.37), 1.37);
});

test('fx summary names each effect compactly and flags unknown keys', () => {
  assert.equal(fxSummary(undefined), '');
  assert.equal(fxSummary({}), '');
  assert.equal(fxSummary({ arp: [0, 4, 7], arp_speed: 0.125, slide: 0.25 }), 'ARP 0 4 7 /0.125 · SLD 0.25');
  assert.equal(fxSummary({ vibrato_depth: 0.5, vibrato_rate: 6, retrigger: 3, delay: 0.125, cut: 0.5 }), 'VIB 0.5@6Hz · RET 3 · DEL 0.125 · CUT 0.5');
  assert.equal(fxSummary({ chance: 0.25, every: 4, every_offset: 1 }), 'CHA 25% · NTH 2/4');
  assert.equal(fxSummary({ typo: 1 }), 'typo?');
});
