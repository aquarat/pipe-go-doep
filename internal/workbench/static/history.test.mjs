import test from 'node:test';
import assert from 'node:assert/strict';
import { createHistory } from './history.js';
import { historySnapshot } from './project-state.js';

test('undo and redo walk snapshots; a new edit clears redo', () => {
  const h = createHistory();
  h.reset('a');
  assert.equal(h.canUndo, false);
  assert.equal(h.record('a'), false, 'unchanged state is not an entry');
  h.record('b', { label: 'note' }); h.record('c', { label: 'tempo' });
  assert.equal(h.undoLabel, 'tempo');
  assert.deepEqual(h.undo(), { snapshot: 'b', label: 'tempo' });
  assert.equal(h.present, 'b'); assert.equal(h.redoLabel, 'tempo');
  assert.deepEqual(h.undo(), { snapshot: 'a', label: 'note' });
  assert.equal(h.undo(), null);
  assert.deepEqual(h.redo(), { snapshot: 'b', label: 'note' });
  h.record('d', { label: 'gate' });
  assert.equal(h.canRedo, false); assert.equal(h.redo(), null);
  assert.equal(h.undo().snapshot, 'b');
  h.reset('z');
  assert.equal(h.canUndo || h.canRedo, false);
});

test('changes with the same coalesce key close together merge into one entry', () => {
  const h = createHistory({ window: 1000 });
  h.reset('0');
  h.record('1', { coalesce: 'knob', now: 0 }); h.record('2', { coalesce: 'knob', now: 500 }); h.record('3', { coalesce: 'knob', now: 1400 });
  assert.equal(h.length, 1);
  h.record('4', { coalesce: 'knob', now: 2600 });
  assert.equal(h.length, 2, 'a pause starts a new entry');
  h.record('5', { coalesce: 'other', now: 2700 });
  assert.equal(h.length, 3);
  assert.equal(h.undo().snapshot, '4'); assert.equal(h.undo().snapshot, '3'); assert.equal(h.undo().snapshot, '0');
});

test('history is bounded by entries and by size', () => {
  const h = createHistory({ limit: 3 });
  h.reset('s0');
  for (let i = 1; i <= 10; i++) h.record(`s${i}`);
  assert.equal(h.length, 3);
  let last; while (h.canUndo) last = h.undo();
  assert.equal(last.snapshot, 's7');
  const big = createHistory({ maxChars: 25 });
  big.reset('x'.repeat(10));
  for (const c of 'abc') big.record(c.repeat(10));
  assert.equal(big.length, 1);
});

test('snapshots ignore tree expansion only', () => {
  const p = { id: 'x', bpm: 120, _ui: { tree_expanded: ['/a'], scope: { a: 'n.out' } } };
  const q = { ...p, _ui: { ...p._ui, tree_expanded: ['/a', '/b'] } };
  assert.equal(historySnapshot(p), historySnapshot(q));
  assert.notEqual(historySnapshot(p), historySnapshot({ ...p, bpm: 121 }));
  assert.deepEqual(JSON.parse(historySnapshot(p))._ui, { scope: { a: 'n.out' } });
});
