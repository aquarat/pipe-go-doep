import test from 'node:test';
import assert from 'node:assert/strict';
import {
  laneValueAt, quantizePoints, thinPoints, mergeTouch, applyTouches, holdLane, laneLinks,
  laneValueForInput, createLaneRecorder, EDGE_BEATS, knobValue, heardValue, inputValueForLane,
} from './automation-record.js';
import { parameterSpec } from './rack-model.js';

const ramp = (from, to, n, v0, v1) => Array.from({ length: n }, (_, i) => ({ beat: from + (to - from) * i / (n - 1), value: v0 + (v1 - v0) * i / (n - 1) }));

test('lane values follow the engine curves', () => {
  const lane = { min: 0, max: 10, points: [{ beat: 0, value: 2 }, { beat: 4, value: 6, curve: 'step' }, { beat: 8, value: 0, curve: 'smooth' }, { beat: 12, value: 10 }] };
  assert.equal(laneValueAt(lane, -1), 2);
  assert.equal(laneValueAt(lane, 2), 4);
  assert.equal(laneValueAt(lane, 7.9), 6);
  assert.ok(Math.abs(laneValueAt(lane, 10) - 5) < 1e-12);
  assert.equal(laneValueAt(lane, 99), 10);
  assert.equal(laneValueAt({ min: 3, max: 4, points: [] }, 1), 3);
  // exp stays finite for extreme valid values (log domain, as the engine).
  const tiny = { min: 0, max: 1e6, points: [{ beat: 0, value: 1e-310, curve: 'exp' }, { beat: 1, value: 1e6 }] };
  assert.ok(Number.isFinite(laneValueAt(tiny, .5)) && laneValueAt(tiny, .5) > 0);
});

test('thinning keeps the shape within the tolerance', () => {
  const line = ramp(0, 4, 200, 0, 1);
  assert.deepEqual(thinPoints(line, .001), [line[0], line.at(-1)], 'a straight sweep is two points');
  const vee = [...ramp(0, 2, 50, 0, 1), ...ramp(2.04, 4, 50, .98, 0)];
  const thin = thinPoints(vee, .01);
  assert.ok(thin.length >= 3 && thin.length <= 5, `${thin.length} points`);
  for (const p of vee) {
    const i = thin.findIndex(q => q.beat >= p.beat), a = thin[Math.max(0, i - 1)], b = thin[i];
    const v = a === b ? a.value : a.value + (b.value - a.value) * (p.beat - a.beat) / (b.beat - a.beat);
    assert.ok(Math.abs(v - p.value) <= .01 + 1e-9);
  }
  const stairs = [{ beat: 0, value: 0 }, { beat: 1, value: .001 }, { beat: 2, value: .5 }, { beat: 3, value: .502 }, { beat: 4, value: .502 }];
  assert.deepEqual(thinPoints(stairs, .01, 'step').map(p => p.beat), [0, 2, 4]);
});

test('quantise snaps to the grid and the last move in a step wins', () => {
  assert.deepEqual(quantizePoints([{ beat: .1, value: 1 }, { beat: .2, value: 2 }, { beat: .4, value: 3 }, { beat: .62, value: 4 }], .5),
    [{ beat: 0, value: 2 }, { beat: .5, value: 4 }]);
});

test('a touch replaces its span and the lane resumes its own curve around it', () => {
  const lane = { id: 'cut', min: 0, max: 100, points: [{ beat: 0, value: 0 }, { beat: 3, value: 30 }, { beat: 5, value: 50 }, { beat: 16, value: 100 }] };
  const points = mergeTouch(lane, { points: ramp(4, 8, 100, 90, 90) });
  assert.deepEqual(points.map(p => p.beat), [0, 3, 4 - EDGE_BEATS, 4, 8, 8 + EDGE_BEATS, 16]);
  assert.equal(points[3].value, 90); assert.equal(points[4].value, 90);
  assert.ok(Math.abs(points[2].value - 40) < .02, 'lead keeps the old value');
  assert.ok(Math.abs(points[5].value - (50 + 50 * (3 + EDGE_BEATS) / 11)) < 1e-9, 'trail returns to the old line');
  for (const beat of [1, 2.5, 10, 14]) assert.ok(Math.abs(laneValueAt({ ...lane, points }, beat) - laneValueAt(lane, beat)) < 1e-9, `beat ${beat} unchanged`);

  // Clamping, step curve, quantise.
  const stepped = mergeTouch({ ...lane, points: [] }, { points: [{ beat: 1.02, value: -5 }, { beat: 1.6, value: 40 }, { beat: 2.1, value: 140 }] }, { curve: 'step', quantize: .5 });
  assert.deepEqual(stepped, [{ beat: 1, value: 0, curve: 'step' }, { beat: 1.5, value: 40, curve: 'step' }, { beat: 2, value: 100, curve: 'step' }]);
});

test('curved and step segments cut by a touch keep their shape', () => {
  const lane = { min: 0, max: 1, points: [{ beat: 0, value: 0, curve: 'smooth' }, { beat: 8, value: 1, curve: 'step' }, { beat: 12, value: 0 }] };
  const points = mergeTouch(lane, { points: [{ beat: 4, value: .2 }, { beat: 9, value: .2 }] });
  const merged = { ...lane, points };
  for (const beat of [1, 2, 3, 3.5]) assert.ok(Math.abs(laneValueAt(merged, beat) - laneValueAt(lane, beat)) < .02, `smooth part at ${beat}`);
  assert.equal(laneValueAt(merged, 10), 1, 'the step segment still holds after the touch');
  assert.ok(points.every((p, i) => i === 0 || p.beat > points[i - 1].beat));
});

test('point limits thin harder, then refuse', () => {
  const lane = { min: 0, max: 1, points: [] };
  const wiggle = Array.from({ length: 400 }, (_, i) => ({ beat: i / 10, value: i % 2 ? 1 : 0 }));
  const points = mergeTouch(lane, { points: wiggle }, { maxPoints: 50 });
  assert.ok(points.length <= 50 && points.length >= 2, `${points.length}`);
  const full = { min: 0, max: 1, points: Array.from({ length: 20 }, (_, i) => ({ beat: i, value: 0 })) };
  assert.throws(() => mergeTouch(full, { points: ramp(30, 31, 10, 0, 1) }, { maxPoints: 20 }), /more than 20 points/);
});

const project = {
  id: 'p', version: 1, sample_rate: 48000,
  nodes: [
    { id: 'auto', type: 'automation', lanes: [{ id: 'cut', min: 0, max: 1, points: [] }, { id: 'pan', min: -1, max: 1, points: [{ beat: 0, value: 0 }] }] },
    { id: 'f', type: 'lowpass', params: { cutoff: 1000 } },
    { id: 'other', type: 'automation', lanes: [{ id: 'x', min: 0, max: 1, points: [{ beat: 0, value: 1 }, { beat: 1, value: 0 }] }] },
  ],
  connections: [{ from: 'auto.cut', to: 'f.cutoff', scale: 8000, offset: 200 }, { from: 'f.out', to: 'nowhere.in' }],
};

test('lane links and the lane value an input needs', () => {
  const links = laneLinks(project);
  assert.deepEqual(links, [{ node: 'auto', lane: 'cut', target: { node: 'f', param: 'cutoff' }, scale: 8000, offset: 200 }]);
  assert.equal(laneValueForInput(project, links[0], 4200), .5);
  // Version 2: the cable sums with the knob.
  assert.equal(laneValueForInput({ ...project, version: 2 }, links[0], 4200), (4200 - 1000 - 200) / 8000);
  assert.equal(laneValueForInput(project, { ...links[0], scale: 0 }, 1), null);
});

test('the knob part, the value heard, and the inverse', () => {
  const [link] = laneLinks(project);
  const v2 = { ...project, version: 2, nodes: project.nodes.map(n => n.id === 'f' ? { ...n, params: {} } : n) };
  assert.equal(knobValue(project, link), 1000, 'explicit param');
  assert.equal(knobValue(v2, link), 0, 'v2 patched: centred');
  assert.equal(knobValue({ ...v2, version: 1 }, link), 2000, 'v1: the default (lowpass cutoff)');
  const lane = { ...project, nodes: project.nodes.map(n => n.id === 'auto' ? { ...n, lanes: [{ id: 'cut', min: 0, max: 1, points: [{ beat: 0, value: 0 }, { beat: 4, value: 1 }] }] } : n) };
  assert.equal(heardValue(lane, link, 2), .5 * 8000 + 200, 'v1: the cable replaces the knob');
  assert.equal(heardValue({ ...lane, version: 2 }, link, 2), 1000 + .5 * 8000 + 200, 'v2: knob + cable');
  assert.equal(inputValueForLane({ ...lane, version: 2 }, link, laneValueForInput({ ...lane, version: 2 }, link, 3000)), 3000, 'inverse');
  assert.equal(inputValueForLane(project, link, 99), parameterSpec('lowpass', 'cutoff', 48000).max, 'clamped to the input range');
});

test("an oscillator's freq is not clamped before tune (as the engine's Late port)", () => {
  const p = { id: 'o', version: 2, sample_rate: 48000, nodes: [{ id: 'a', type: 'automation', lanes: [{ id: 'f', min: 0, max: 1e5, points: [] }] }, { id: 's', type: 'sine', params: {} }, { id: 'lp', type: 'lowpass', params: {} }],
    connections: [{ from: 'a.f', to: 's.freq' }, { from: 'a.f', to: 'lp.cutoff' }] };
  const [freq, cutoff] = laneLinks(p);
  assert.equal(inputValueForLane(p, freq, 50000), 50000, 'tune may bring it back into range');
  assert.equal(inputValueForLane(p, cutoff, 50000), parameterSpec('lowpass', 'cutoff', 48000).max);
});

test('applying touches and holding a lane copy the project', () => {
  const next = applyTouches(project, 'auto', 'cut', [{ points: ramp(0, 2, 20, 0, 1) }, { points: [{ beat: 4, value: .3 }, { beat: 5, value: .3 }] }]);
  assert.deepEqual(next.nodes[0].lanes[0].points, [{ beat: 0, value: 0 }, { beat: 2, value: 1 }, { beat: 4 - EDGE_BEATS, value: 1 }, { beat: 4, value: .3 }, { beat: 5, value: .3 }, { beat: 5 + EDGE_BEATS, value: 1 }]);
  assert.deepEqual(project.nodes[0].lanes[0].points, [], 'not mutated');
  assert.equal(next.nodes[2], project.nodes[2]);
  assert.deepEqual(holdLane(project, 'auto', 'pan', 3).nodes[0].lanes[1].points, [{ beat: 0, value: 1 }]);
  assert.throws(() => applyTouches(project, 'auto', 'nope', []), /not in the project/);
});

test('touch writes while moving; latch until stop; loop wraps split touches', () => {
  // Coarse ticks here: seekBeats (a forward jump that counts as a seek) is
  // raised so whole-beat steps are ordinary playback.
  const touch = createLaneRecorder({ mode: 'touch', seekBeats: 4 });
  touch.tick(1);
  touch.move(2, .1); touch.move(2.5, .2); touch.tick(3);
  touch.release(3.25);
  touch.tick(4); // not moving: nothing written
  touch.move(6, .9); touch.tick(7);
  assert.deepEqual(touch.stop(7.5).map(t => t.points), [
    [{ beat: 2, value: .1 }, { beat: 2.5, value: .2 }, { beat: 3.25, value: .2 }],
    [{ beat: 6, value: .9 }, { beat: 7.5, value: .9 }],
  ]);

  const latch = createLaneRecorder({ mode: 'latch', seekBeats: 4 });
  latch.move(1, .4); latch.release(1.5); latch.tick(3);
  latch.tick(.5); // loop wrap back to beat 0.5: the latched value keeps writing
  latch.tick(2);
  assert.deepEqual(latch.stop(2.5).map(t => t.points), [
    [{ beat: 1, value: .4 }, { beat: 3, value: .4 }],
    [{ beat: .5, value: .4 }, { beat: 2.5, value: .4 }],
  ]);

  // Audible-clock jitter (a small step back) is not a wrap.
  const jitter = createLaneRecorder({ mode: 'touch' });
  jitter.move(1, .1); jitter.move(1.2, .2); jitter.move(1.15, .3); jitter.move(1.3, .4); jitter.release();
  assert.deepEqual(jitter.stop(2).map(t => t.points.map(p => p.beat)), [[1, 1.2, 1.2, 1.3]]);

  // Forward: a reported seek splits beyond nearBeats; unreported only beyond seekBeats.
  const forward = createLaneRecorder({ mode: 'latch', seekBeats: 4, nearBeats: .25 });
  forward.move(1, .3); forward.tick(1.1); forward.tick(3); // 1.9 beats ahead, no seek reported
  forward.expectSeek(); forward.tick(3.1); forward.tick(9); forward.tick(9.1);
  assert.deepEqual(forward.stop(9.2).map(t => t.points.map(p => p.beat)), [[1, 3.1], [9, 9.2]]);
  const unreported = createLaneRecorder({ mode: 'latch', seekBeats: 4 });
  unreported.move(1, .3); unreported.tick(10);
  assert.equal(unreported.stop(10).length, 2, 'the fallback still catches a large jump');

  const released = createLaneRecorder({ mode: 'touch' });
  released.move(1, .4); released.release(); released.tick(3); released.tick(.5);
  assert.equal(released.stop(1).length, 1, 'a released touch does not restart on a wrap');
});
