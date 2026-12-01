import test from 'node:test';
import assert from 'node:assert/strict';
import { launcherModel, cellState, sceneCues, passProgress, clipLabel, QUANTIZE } from './clip-launcher.js';

const project = { tracks: [
  { id: 'lead', patterns: { z: [], a: [], b: [] }, order: ['a', { pattern: 'b', transpose: 5 }, 'a'] },
  { id: 'bass', patterns: { x: [] }, order: ['x'] },
  { nope: true },
] };

test('model lists patterns in first-use order, then unused ones, and counts rows', () => {
  const model = launcherModel(project);
  assert.deepEqual(model.tracks.map(t => [t.id, t.patterns, t.order]), [['lead', ['a', 'b', 'z'], ['a', 'b', 'a']], ['bass', ['x'], ['x']]]);
  assert.equal(model.rows, 3);
  assert.equal(model.scenes, 3);
  assert.deepEqual(launcherModel(null), { tracks: [], rows: 0, scenes: 0 });
});

test('cell states follow the reported clip and its pending cue', () => {
  const clip = { mode: 'pattern', pattern: 'a', pending: { mode: 'pattern', pattern: 'b' } };
  assert.equal(cellState(clip, 'a'), 'playing');
  assert.equal(cellState(clip, 'b'), 'queued');
  assert.equal(cellState({ mode: 'order', pattern: 'a', pending: { mode: 'pattern', pattern: 'a' } }, 'a'), 'playing queued');
  assert.equal(cellState({ mode: 'stopped', pattern: '' }, 'a'), '');
  assert.equal(cellState(undefined, 'a'), '');
});

test('scene cues play each order from the row and stop shorter tracks', () => {
  const model = launcherModel(project);
  assert.deepEqual(sceneCues(model, 2, '4'), [{ track: 'lead', entry: 2, quantize: '4' }, { track: 'bass', stop: true, quantize: '4' }]);
});

test('progress and labels', () => {
  assert.equal(passProgress({ mode: 'pattern', start: 100, end: 300 }, 200), .5);
  assert.equal(passProgress({ mode: 'pattern', start: 100, end: 300 }, 900), 1);
  assert.equal(passProgress({ mode: 'stopped', start: 0, end: 0 }, 9), 0);
  assert.equal(clipLabel({ mode: 'pattern', pattern: 'a', transpose: -3, loop: 2, pending: { mode: 'stopped' } }), '▶ a −3 · loop 3 → stop');
  assert.equal(clipLabel({ mode: 'order', pattern: 'b', entry: 1, loop: 0, pending: { mode: 'order', entry: 4 } }), '▶ row 2 · b → row 5');
  assert.equal(clipLabel({ mode: 'stopped', pending: { mode: 'pattern', pattern: 'x' } }), '■ stopped → x');
  assert.deepEqual(QUANTIZE.map(([value]) => value), ['pattern', 'now', '1', '2', '4', '8', '16']);
});
