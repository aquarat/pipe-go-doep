import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODULES, moduleOutputs, newLane, addModule, addConnection, reconnectProject, proposeAutoRoutes, portSignal,
  materializeDefaults, freeInputs, MAX_LANES,
} from './rack-model.js';

const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const project = () => freeze({
  sample_rate: 48000, tracks: [{ id: 'lead' }],
  nodes: [
    { id: 'seq', type: 'sequence', track: 'lead' }, { id: 'osc', type: 'saw' }, { id: 'filter', type: 'lowpass' },
    { id: 'auto', type: 'automation', lanes: [{ id: 'cutoff', min: 200, max: 8000, points: [{ beat: 0, value: 400 }] }, { id: 'level', min: 0, max: 1, points: [] }] },
  ],
  connections: [{ from: 'seq.freq', to: 'osc.freq' }, { from: 'osc.out', to: 'filter.in' }, { from: 'auto.cutoff', to: 'filter.cutoff' }],
  output: { left: 'filter.out', right: 'filter.out', gain: 0.5 },
});

test('automation outputs are the node\'s lane ids', () => {
  assert.equal(MODULES.automation.dynamicOutputs, true);
  assert.deepEqual(MODULES.automation.inputs, {});
  assert.deepEqual(moduleOutputs(project().nodes[3]), ['cutoff', 'level']);
  assert.deepEqual(moduleOutputs({ type: 'automation' }), []);
  // Malformed lanes and duplicates contribute no ports; other types are unchanged.
  assert.deepEqual(moduleOutputs({ type: 'automation', lanes: [null, { id: 'a.b' }, { id: 'x' }, { id: 'x' }, { id: 3 }] }), ['x']);
  assert.deepEqual(moduleOutputs({ type: 'saw' }), ['out']);
  assert.deepEqual(moduleOutputs({ type: 'pan' }), ['left', 'right']);
  assert.deepEqual(moduleOutputs({ type: 'missing' }), []);
  assert.deepEqual(moduleOutputs(null), []);
  assert.equal(MAX_LANES, 8);
  assert.equal(portSignal('automation', 'cutoff', 'output'), 'mod');
});

test('cables and the stereo output validate against lane ids', () => {
  const p = project();
  const added = addConnection(p, 'auto.level', 'osc.reset');
  assert.equal(added.connections.at(-1).to, 'osc.reset');
  assert.throws(() => addConnection(p, 'auto.out', 'osc.reset'), /Unknown output port: auto.out/);
  assert.throws(() => addConnection(p, 'auto.missing', 'osc.reset'), /Unknown output/);
  assert.equal(reconnectProject(p, { outputChannel: 'right', end: 'from', ref: 'auto.level' }).output.right, 'auto.level');
  assert.throws(() => reconnectProject(p, { connectionIndex: 2, end: 'from', ref: 'auto.gone' }), /Unknown output/);
  assert.equal(freeInputs(p).some(ref => ref.startsWith('auto.')), false, 'automation has no inputs');
});

test('adding an automation module gives it one lane and no params or cables', () => {
  const r = addModule(project(), 'automation');
  assert.deepEqual(r.project.nodes.at(-1), { id: 'automation_1', type: 'automation', lanes: [newLane('lane_1')] });
  assert.deepEqual(r.routes, []);
  assert.deepEqual(proposeAutoRoutes(project(), 3), []);
  const copy = structuredClone(r.project);
  materializeDefaults(copy);
  assert.equal(Object.hasOwn(copy.nodes.at(-1), 'params'), false, 'no defaults to materialize (Go rejects params on automation)');
});
