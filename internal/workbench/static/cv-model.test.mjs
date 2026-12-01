import test from 'node:test';
import assert from 'node:assert/strict';
import {
  knobBounds, knobFraction, knobAngle, knobStep, summedValue, knobValue, migrateToV2, patchedSources,
  localSourceValue, localInputValue, planMeters, createMeterBuffer, sums,
} from './cv-model.js';
import { parameterSpec, editParameter, materializeDefaults, addMacro } from './rack-model.js';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);
const cutoff = parameterSpec('lowpass', 'cutoff', 48000), duty = parameterSpec('pulse', 'duty', 48000);

test('knob bounds and dial positions: unipolar unpatched, bipolar centred offset when patched', () => {
  assert.deepEqual(knobBounds(duty, false), { min: 0.01, max: 0.99, bipolar: false });
  const b = knobBounds(duty, true);
  // Go's rule: [min(−span, lo), max(span, hi)], so a value valid unpatched stays valid patched.
  close(b.min, -0.98); close(b.max, 0.99); assert.equal(b.bipolar, true);
  assert.deepEqual(knobBounds(cutoff, true), { min: -cutoff.max + 1, max: cutoff.max, bipolar: true });
  assert.equal(knobAngle(duty, 0, true), 0, 'knob 0 is centred (straight up)');
  close(knobAngle(duty, 0.99, true), 135); close(knobAngle(duty, -0.98, true), -0.98 / 0.99 * 135);
  const bits = knobBounds(parameterSpec('wavetable', 'bits', 48000), true);
  assert.deepEqual([bits.min, bits.max], [-15, 16]);
  close(knobAngle(duty, 0.01, false), -135); close(knobAngle(duty, 0.99, false), 135);
  close(knobFraction(duty, 0.5, false), 0.5);
  // Log-hinted: signed log1p keeps small offsets reachable.
  const f = knobFraction(cutoff, 100, true);
  assert.ok(f > 0.4 && f < 0.6, `${f}`);
  close(knobFraction(cutoff, -100, true), -f);
  assert.equal(knobBounds(null, true), null);
});

test('knob steps: proportional for log knobs, linear offsets when patched', () => {
  close(knobStep(duty, 0.5, 1, false), 0.501);
  assert.ok(knobStep(cutoff, 1000, 1, false) > 1000);
  close(knobStep(cutoff, 0, 1, true), 1); // step 1 from 0
  close(knobStep(cutoff, 1000, -1, true), 975);
  close(knobStep(duty, 0, -1, true), -0.001);
});

test('summed value: knob + source × scale + offset, clamped to the control', () => {
  assert.equal(summedValue(cutoff, 500, 1, { scale: 1000, offset: 0 }), 1500);
  assert.equal(summedValue(cutoff, 0, -5, { scale: 1, offset: 0 }), 1, 'clamped to min');
  assert.equal(summedValue(duty, 0.25, 2), 0.99);
  assert.equal(summedValue(null, 1, 2, { scale: 2, offset: 1 }), 6);
});

const project = () => ({
  version: 2, sample_rate: 48000, bpm: 120, beats: 8,
  nodes: [
    { id: 'auto', type: 'automation', lanes: [{ id: 'sweep', min: 0, max: 1000, points: [{ beat: 0, value: 0 }, { beat: 4, value: 1000 }] }] },
    { id: 'k', type: 'constant', params: { value: 0.25 } },
    { id: 'lfo', type: 'lfo', params: { rate: 2 } },
    { id: 'osc', type: 'pulse', params: { freq: 220, duty: 0.1 } },
    { id: 'filter', type: 'lowpass', params: { cutoff: 300 } },
  ],
  connections: [
    { from: 'auto.sweep', to: 'filter.cutoff', scale: 2 },
    { from: 'k.out', to: 'osc.duty' },
    { from: 'lfo.out', to: 'osc.freq', scale: 10 },
    { from: 'osc.out', to: 'filter.in' },
  ],
  output: { left: 'filter.out', right: 'filter.out', gain: 1 },
});

test('knob value and patched sources', () => {
  const p = project();
  assert.deepEqual(knobValue(p, p.nodes[4], 'cutoff'), { value: 300, explicit: true });
  delete p.nodes[4].params.cutoff;
  assert.deepEqual(knobValue(p, p.nodes[4], 'cutoff'), { value: 0, explicit: false }, 'patched v2 without param → 0');
  assert.deepEqual(knobValue({ ...p, version: 1 }, p.nodes[4], 'cutoff'), { value: 2000, explicit: false });
  assert.deepEqual(knobValue(p, p.nodes[2], 'depth'), { value: 1, explicit: false });
  const sources = patchedSources(project());
  assert.deepEqual(sources.map(s => `${s.from.node}.${s.from.port}→${s.node}.${s.port}`), ['auto.sweep→filter.cutoff', 'k.out→osc.duty', 'lfo.out→osc.freq', 'osc.out→filter.in']);
  assert.equal(sources[0].knob, 300); assert.equal(sources[0].trim.scale, 2);
});

test('local values: automation lanes and constants at a beat, summed with knob and trim', () => {
  const p = project(), [sweep, duty, freq] = patchedSources(p);
  assert.equal(localSourceValue(p, sweep.from, 2), 500);
  assert.equal(localInputValue(p, sweep, 2), 300 + 1000, 'knob 300 + 500 × 2');
  assert.equal(localInputValue(p, duty, 0), 0.35);
  assert.equal(localInputValue(p, freq, 0), null, 'an LFO needs the engine');
  assert.equal(localInputValue({ ...p, version: 1 }, sweep, 2), 1000, 'v1: cable replaces the knob');
});

test('meter plan: local sources first-class, others take free probe channels in order', () => {
  const p = project();
  const plan = planMeters(p, [{ node: 'filter', port: 'cutoff' }, { node: 'osc', port: 'freq' }, { node: 'filter', port: 'in' }, { node: 'osc', port: 'duty' }, { node: 'osc', port: 'freq' }, { node: 'lfo', port: 'rate' }], ['y3', 'y4']);
  assert.deepEqual(plan.local.map(s => `${s.node}.${s.port}`), ['filter.cutoff', 'osc.duty']);
  assert.deepEqual(plan.probes, [{ channel: 'y3', node: 'osc', port: 'freq', direction: 'input', nodeIndex: 3 }, { channel: 'y4', node: 'filter', port: 'in', direction: 'input', nodeIndex: 4 }]);
  assert.deepEqual(planMeters(p, [{ node: 'osc', port: 'freq' }], []).probes, []);
});

test('meter buffer reads the latest block covering the audible frame', () => {
  const buffer = createMeterBuffer(2);
  const block = (position, values) => ({ position, frames: values.length, channels: ['y1', 'y3'], data: Float32Array.from(values.flatMap(v => [0, v])) });
  buffer.push(block(0, [1, 2, 3, 4])); buffer.push(block(4, [5, 6, 7, 8]));
  assert.equal(buffer.valueAt('y3', 2), 3); assert.equal(buffer.valueAt('y3', 5.5), 6);
  assert.equal(buffer.valueAt('y2', 2), null); assert.equal(buffer.valueAt('y3', -1), null);
  assert.equal(buffer.valueAt('y3', 1000), null, 'stale');
  buffer.push(block(8, [9, 9, 9, 9]));
  assert.equal(buffer.valueAt('y3', 2), null, 'evicted');
  buffer.reset(); assert.equal(buffer.valueAt('y3', 9), null);
});

test('v1 → v2 migration deletes params on patched inputs only', () => {
  const p = { ...project(), version: 1 };
  assert.equal(migrateToV2(p), true);
  assert.equal(p.version, 2); assert.equal(sums(p), true);
  assert.equal('cutoff' in p.nodes[4].params, false); assert.equal('duty' in p.nodes[3].params, false);
  assert.equal(p.nodes[2].params.rate, 2, 'unpatched kept');
  assert.equal(migrateToV2(p), false, 'already v2');
  assert.equal(migrateToV2({ version: 7 }), false);
});

test('rack edits under v2: bipolar knob on patched inputs, no materialised knob, macros carry the value', () => {
  const p = project();
  delete p.nodes[4].params.cutoff;
  assert.equal(materializeDefaults(p), true); // lfo depth/offset etc.
  assert.equal('cutoff' in p.nodes[4].params, false, 'patched input is not materialised under v2');
  assert.equal(editParameter(p, { nodeIndex: 4, name: 'cutoff', value: -500 }).nodes[4].params.cutoff, -500);
  assert.throws(() => editParameter(p, { nodeIndex: 4, name: 'cutoff', value: -30000 }), /must be finite/);
  assert.throws(() => editParameter({ ...p, version: 1 }, { nodeIndex: 4, name: 'cutoff', value: -500 }), /must be finite/);
  assert.throws(() => editParameter(p, { nodeIndex: 2, name: 'depth', value: -2e6 }), /must be finite/);
  const v1 = { ...project(), version: 1 };
  materializeDefaults(v1);
  assert.equal(v1.nodes[3].params.freq, 220, 'v1 unchanged');
  // A macro's trim reproduces the whole value, so the knob part goes.
  const macro = addMacro(p, 'lfo.depth');
  assert.equal('depth' in macro.project.nodes[2].params, false);
});
