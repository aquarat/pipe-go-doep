import test from 'node:test';
import assert from 'node:assert/strict';
import {
  laneValue, segmentValue, laneSamples, snapBeat, insertPoint, deletePoints, setCurve, movePoints, beatDeltaLimits,
  pointsInBox, copyPoints, pastePoints, laneProblem, automationNodes, automationOutputs, laneTargets, editLanePoints,
  addAutomationNode, addLane, renameLane, removeLane, setLaneRange, automateKnob, automateProblem, laneRangeFor, MIN_GAP,
} from './automation-model.js';
import { addConnection, reconnectProject, moduleOutputs } from './rack-model.js';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);
// The SPEC2 §B example lane.
const lane = { id: 'cutoff', min: 200, max: 8000, points: [
  { beat: 0, value: 400 }, { beat: 16, value: 6000, curve: 'smooth' }, { beat: 24, value: 6000, curve: 'step' }] };

test('lane values follow the spec: hold before/after, linear default, smooth cosine, step, exp', () => {
  assert.equal(laneValue(lane, -1), 400);
  assert.equal(laneValue(lane, 0), 400);
  close(laneValue(lane, 8), 3200); // linear midpoint
  assert.equal(laneValue(lane, 16), 6000);
  close(laneValue(lane, 20), 6000); // smooth between equal values
  assert.equal(laneValue(lane, 100), 6000);
  assert.equal(laneValue({ min: 3, max: 9, points: [] }, 5), 3, 'no points → min');
  const s = { beat: 0, value: 0, curve: 'smooth' }, e = { beat: 4, value: 10 };
  close(segmentValue(s, e, 1), 10 * (1 - Math.cos(Math.PI / 4)) / 2);
  close(segmentValue(s, e, 2), 5);
  assert.equal(segmentValue({ beat: 0, value: 2, curve: 'step' }, { beat: 1, value: 9 }, 0.999), 2);
  close(segmentValue({ beat: 0, value: 100, curve: 'exp' }, { beat: 2, value: 400 }, 1), 200);
  close(segmentValue({ beat: 0, value: 0, curve: 'exp' }, { beat: 2, value: 400 }, 1), 200, 1e-9); // ≤0 → linear
  close(segmentValue({ beat: 0, value: -4, curve: 'exp' }, { beat: 2, value: 4 }, 1), 0);
  // Extreme valid values stay finite and in range (b/a overflowed to Infinity).
  for (const [a, b] of [[1e-310, 1e6], [1e6, 1e-320]]) for (const beat of [0, 0.5, 1.98]) {
    const v = segmentValue({ beat: 0, value: a, curve: 'exp' }, { beat: 2, value: b }, beat);
    assert.ok(Number.isFinite(v) && v >= Math.min(a, b) * (1 - 1e-9) && v <= Math.max(a, b) * (1 + 1e-9), `${a}→${b} at ${beat}: ${v}`);
  }
  // A step holds until the next point, which then takes over exactly at its beat.
  const stepped = { min: 0, max: 10, points: [{ beat: 0, value: 1, curve: 'step' }, { beat: 2, value: 7 }] };
  assert.equal(laneValue(stepped, 1.9999), 1);
  assert.equal(laneValue(stepped, 2), 7);
});

test('samples draw steps as vertical jumps and curves densely', () => {
  const stepped = { min: 0, max: 10, points: [{ beat: 1, value: 1, curve: 'step' }, { beat: 3, value: 7 }] };
  assert.deepEqual(laneSamples(stepped, 0, 4), [[0, 1], [1, 1], [3, 1], [3, 7], [4, 7]]);
  const curved = laneSamples(lane, 16, 24, 1);
  assert.ok(curved.length >= 8);
  for (const [beat, value] of curved) close(value, laneValue(lane, beat));
  assert.deepEqual(laneSamples({ min: 2, max: 5, points: [] }, 0, 8), [[0, 2], [8, 2]]);
});

test('point editing keeps beats strictly increasing and values in range', () => {
  const points = [{ beat: 0, value: 0 }, { beat: 4, value: 1, curve: 'smooth' }, { beat: 8, value: 0 }];
  let r = insertPoint(points, { beat: 6, value: 2 }, { min: 0, max: 1 });
  assert.equal(r.index, 2); assert.deepEqual(r.points[2], { beat: 6, value: 1, curve: 'smooth' }, 'clamped, inherits segment curve');
  r = insertPoint(points, { beat: 4, value: 0.5 }, { min: 0, max: 1 });
  assert.equal(r.points.length, 3); assert.equal(r.points[1].value, 0.5); assert.equal(r.points[1].curve, 'smooth');
  assert.equal(points[1].value, 1, 'input untouched');
  assert.throws(() => insertPoint(points, { beat: -1, value: 0 }));
  assert.deepEqual(deletePoints(points, [0, 2]), [{ beat: 4, value: 1, curve: 'smooth' }]);
  assert.deepEqual(setCurve(points, [1], 'linear')[1], { beat: 4, value: 1 });
  assert.equal(setCurve(points, [0], 'exp')[0].curve, 'exp');
  assert.throws(() => setCurve(points, [0], 'wobble'));
  assert.equal(snapBeat(1.3, 0.25), 1.25); assert.equal(snapBeat(1.3, 0), 1.3); assert.equal(snapBeat(-3, 1), 0);
});

test('moving points stops at unselected neighbours and snaps the anchor to the grid', () => {
  const points = [{ beat: 0, value: 0 }, { beat: 4, value: .5 }, { beat: 8, value: 1 }];
  assert.deepEqual(beatDeltaLimits(points, [1]), { low: -4 + MIN_GAP, high: 4 - MIN_GAP });
  let r = movePoints(points, [1], { dBeat: 10, dValue: 1, min: 0, max: 1 });
  close(r.points[1].beat, 8 - MIN_GAP); assert.equal(r.points[1].value, 1);
  r = movePoints(points, [1], { dBeat: 1.3, grid: 1 });
  assert.equal(r.points[1].beat, 5);
  r = movePoints(points, [1, 2], { dBeat: 2 });
  assert.deepEqual(r.points.map(p => p.beat), [0, 6, 10], 'a run moves together, right end is free');
  r = movePoints(points, [0, 1], { dBeat: -3 });
  assert.deepEqual(r.points.map(p => p.beat), [0, 4, 8], 'never below beat 0');
  r = movePoints(points, [2], { dBeat: 0.7, grid: 0.5, anchor: 2 });
  assert.equal(r.points[2].beat, 8.5);
});

test('box select, copy and paste (same range keeps values, other ranges map by position)', () => {
  const points = [{ beat: 0, value: 0 }, { beat: 2, value: 5, curve: 'step' }, { beat: 3, value: 10 }, { beat: 9, value: 2 }];
  assert.deepEqual(pointsInBox(points, { beat0: 3.5, beat1: 1, value0: 11, value1: 4 }), [1, 2]);
  const clip = copyPoints(points, [2, 1], { min: 0, max: 10 });
  assert.equal(clip.span, 1); assert.equal(clip.points[0].curve, 'step');
  let r = pastePoints(points, clip, 8.5, { min: 0, max: 10 });
  assert.deepEqual(r.points.map(p => [p.beat, p.value]), [[0, 0], [2, 5], [3, 10], [8.5, 5], [9.5, 10]], 'pasted span replaces the point at 9');
  assert.deepEqual(r.indices, [3, 4]);
  r = pastePoints([], clip, 0, { min: 100, max: 200 });
  assert.deepEqual(r.points.map(p => p.value), [150, 200]);
  assert.equal(copyPoints(points, [], {}), null);
});

test('lane problems mirror the Go validation rules', () => {
  assert.equal(laneProblem(lane), '');
  assert.match(laneProblem({ ...lane, id: '9x' }), /identifier/);
  assert.match(laneProblem({ ...lane, min: 5, max: 5 }), /min < max/);
  assert.match(laneProblem({ ...lane, max: 2e6 }), /1e6/);
  assert.match(laneProblem({ ...lane, points: [{ beat: 1, value: 300 }, { beat: 1, value: 400 }] }), /increasing/);
  assert.match(laneProblem({ ...lane, points: [{ beat: 1, value: 1 }] }), /outside/);
  assert.match(laneProblem({ ...lane, points: [{ beat: 1, value: 300, curve: 'cubic' }] }), /curve/);
});

const base = () => ({
  version: 2, sample_rate: 48000, bpm: 120, beats: 16,
  nodes: [
    { id: 'seq', type: 'sequence', track: 'lead' },
    { id: 'osc', type: 'saw', params: { freq: 440 } },
    { id: 'filter', type: 'lowpass', params: { cutoff: 1200 } },
    { id: 'lfo', type: 'lfo', params: { rate: 1, shape: 0 } },
  ],
  connections: [{ from: 'seq.freq', to: 'osc.freq' }, { from: 'osc.out', to: 'filter.in' }],
  output: { left: 'filter.out', right: 'filter.out', gain: 0.5 },
  _ui: { scope: { inputs: { y1: { node: 'automation', port: 'filter_cutoff', direction: 'output' } } } },
});

test('automate this knob: new module, lane in the control range, first point, cable, knob part cleared', () => {
  const project = base();
  const r = automateKnob(project, 2, 'cutoff');
  assert.equal(r.created, true); assert.equal(r.node, 'automation'); assert.equal(r.lane, 'filter_cutoff');
  const auto = r.project.nodes[r.nodeIndex];
  assert.deepEqual(auto, { id: 'automation', type: 'automation', lanes: [{ id: 'filter_cutoff', min: 1, max: 21600, points: [{ beat: 0, value: 1200 }] }] });
  assert.deepEqual(r.project.connections.at(-1), { from: 'automation.filter_cutoff', to: 'filter.cutoff' });
  assert.equal('cutoff' in r.project.nodes[2].params, false, 'knob part is 0 (absent) so the lane is absolute');
  assert.equal(project.nodes.length, 4, 'input untouched');
  assert.deepEqual(moduleOutputs(auto), ['filter_cutoff']);
  // A second knob joins the module already feeding that module… then the first with room.
  const again = automateKnob(r.project, 3, 'rate');
  assert.equal(again.created, false); assert.equal(again.nodeIndex, r.nodeIndex); assert.equal(again.lane, 'lfo_rate');
  assert.deepEqual(again.project.nodes[r.nodeIndex].lanes[1].points, [{ beat: 0, value: 1 }]);
  assert.equal(again.project.nodes[r.nodeIndex].lanes[1].max, 1000);
  assert.throws(() => automateKnob(r.project, 2, 'cutoff'), /already has a cable from automation\.filter_cutoff/);
  assert.match(automateProblem(project, 3, 'shape'), /static setting/);
  assert.throws(() => automateKnob(project, 3, 'shape'), /cannot be automated/);
  assert.match(automateProblem(project, 9, 'x'), /no longer exists/);
});

test('unbounded controls get a lane range around their value', () => {
  assert.deepEqual(laneRangeFor('constant', 'value', 0.3), { min: -1, max: 1 });
  assert.deepEqual(laneRangeFor('constant', 'value', 250), { min: -1000, max: 1000 });
  assert.deepEqual(laneRangeFor('pulse', 'duty', 0.5), { min: 0.01, max: 0.99 });
});

test('lane edits: add, rename (cables, outputs, probes follow), range clamps, remove takes cables', () => {
  let { project, index } = addAutomationNode(base());
  assert.equal(project.nodes[index].id, 'automation');
  ({ project } = addLane(project, index, { id: 'filter_cutoff', min: 100, max: 5000, points: [{ beat: 0, value: 6000 }] }));
  assert.equal(project.nodes[index].lanes[0].points[0].value, 5000, 'clamped');
  project = addConnection(project, 'automation.filter_cutoff', 'filter.cutoff');
  assert.equal('cutoff' in project.nodes[2].params, true, 'a non-default knob stays (it is summed)');
  assert.deepEqual(laneTargets(project, 'automation', 'filter_cutoff').map(t => t.to), ['filter.cutoff']);
  assert.deepEqual(automationNodes(project).map(n => n.id), ['automation']);
  project = renameLane(project, index, 0, 'sweep');
  assert.equal(project.connections.at(-1).from, 'automation.sweep');
  assert.equal(project._ui.scope.inputs.y1.port, 'sweep');
  assert.deepEqual(automationOutputs(project.nodes[index]), ['sweep']);
  assert.throws(() => renameLane(project, index, 0, 'bad id'), /identifier/);
  ({ project } = addLane(project, index, { id: 'sweep' }));
  assert.equal(project.nodes[index].lanes[1].id, 'sweep_2');
  assert.throws(() => renameLane(project, index, 1, 'sweep'), /already has a lane/);
  project = setLaneRange(project, index, 0, { min: 0, max: 1000 });
  assert.equal(project.nodes[index].lanes[0].points[0].value, 1000);
  assert.throws(() => setLaneRange(project, index, 0, { min: 3, max: 1 }));
  const removed = removeLane(project, index, 0);
  assert.equal(removed.cables, 1); assert.equal(removed.project.nodes[index].lanes.length, 1);
  assert.equal(removed.project.connections.some(c => c.from.startsWith('automation.sweep.')), false);
  for (let i = 0; i < 6; i++) ({ project } = addLane(project, index));
  assert.throws(() => addLane(project, index), /at most 8 lanes/);
});

test('editLanePoints applies a point function to the latest project and validates', () => {
  let { project, index } = addAutomationNode(base());
  ({ project } = addLane(project, index, { min: 0, max: 1 }));
  const next = editLanePoints(project, index, 0, points => insertPoint(points, { beat: 2, value: 3 }).points);
  assert.deepEqual(next.nodes[index].lanes[0].points, [{ beat: 2, value: 1 }]);
  assert.throws(() => editLanePoints(project, index, 0, () => [{ beat: 2, value: 0 }, { beat: 1, value: 0 }]), /increasing/);
  assert.throws(() => editLanePoints(project, 1, 0, p => p), /no longer exists/);
});

test('rack-model routes accept lane outputs and settle default knobs when patching under v2', () => {
  let { project, index } = addAutomationNode(base());
  ({ project } = addLane(project, index, { id: 'pitch', min: 0, max: 1000 }));
  project.nodes[3].params.rate = 1; // lfo.rate at its default 1
  const patched = addConnection(project, 'automation.pitch', 'lfo.rate');
  assert.equal('rate' in patched.nodes[3].params, false, 'default knob stores nothing (0)');
  assert.throws(() => addConnection(project, 'automation.nope', 'lfo.depth'), /Unknown output/);
  const moved = reconnectProject(patched, { connectionIndex: 2, end: 'to', ref: 'lfo.depth' });
  assert.equal(moved.connections[2].to, 'lfo.depth');
  const v1 = { ...project, version: 1 };
  assert.equal('rate' in addConnection(v1, 'automation.pitch', 'lfo.rate').nodes[3].params, true, 'v1 keeps params as they were');
});

test('removing a lane: never the last one, its probes go, and a knob it fed is rebased', () => {
  let { project, index } = addAutomationNode(base());
  ({ project } = addLane(project, index, { id: 'a', min: 0, max: 5000 }));
  assert.throws(() => removeLane(project, index, 0), /at least one lane/);
  ({ project } = addLane(project, index, { id: 'b', min: 0, max: 1 }));
  project = addConnection(project, 'automation.a', 'filter.cutoff');
  project.nodes[2].params.cutoff = -500; // a negative offset only makes sense while patched
  project._ui.scope.inputs = { y1: { node: 'automation', port: 'a', direction: 'output' }, y2: { node: 'automation', port: 'b', direction: 'output' } };
  const removed = removeLane(project, index, 0).project;
  assert.equal('cutoff' in removed.nodes[2].params, false, 'an out-of-range offset is dropped: the input returns to its default');
  assert.deepEqual(Object.keys(removed._ui.scope.inputs), ['y2']);
  project.nodes[2].params.cutoff = 900;
  assert.equal(removeLane(project, index, 0).project.nodes[2].params.cutoff, 900, 'an in-range knob becomes the value');
});

test('point beats stay within Go\'s 0..1e6', () => {
  assert.equal(snapBeat(2e6, 0.25), 1e6); assert.equal(snapBeat(3e6, 0), 1e6);
  assert.equal(insertPoint([], { beat: 5e6, value: 0 }).points[0].beat, 1e6);
  assert.match(laneProblem({ id: 'x', min: 0, max: 1, points: [{ beat: 1e6 + 1, value: 0 }] }), /0\.\.1e6/);
});
