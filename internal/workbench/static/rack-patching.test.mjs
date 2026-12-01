import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  portSignal, cableSignal, connectionTrim, trimText, setConnectionTrim, addConnection, removeConnection, addModule,
  proposeAutoRoutes, removeModule, macroNodes, macroRange, macroTrim, addMacro, addMacroTarget, freeInputs, addableTypes,
  midiMappings, matchMappings, learnMapping, removeMapping, updateMapping, ccToValue, defaultMappingRange, parameterSpec, reconnectProject, materializeDefaults, editParameter,
} from './rack-model.js';

const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const fixture = name => readFile(new URL(`../../../examples/${name}.json`, import.meta.url), 'utf8').then(JSON.parse);
const base = () => freeze({
  sample_rate: 48000, tracks: [{ id: 'lead' }, { id: 'bass' }],
  nodes: [
    { id: 'seq', type: 'sequence', track: 'lead' }, { id: 'bseq', type: 'sequence', track: 'bass' },
    { id: 'mix', type: 'mixer', params: { a: 0, b: 0, c: 0, d: 0 } }, { id: 'osc', type: 'saw', params: { freq: 440 } },
    { id: 'env', type: 'adsr' }, { id: 'amp', type: 'vca' },
  ],
  connections: [{ from: 'seq.freq', to: 'osc.freq' }, { from: 'osc.out', to: 'amp.in' }, { from: 'env.out', to: 'amp.gain' }, { from: 'amp.out', to: 'mix.a' }],
  output: { left: 'mix.out', right: 'mix.out', gain: 0.5 },
});

test('jacks and cables are classified as audio, pitch, gate or modulation', () => {
  assert.equal(portSignal('saw', 'out', 'output'), 'audio');
  assert.equal(portSignal('sequence', 'freq', 'output'), 'pitch');
  assert.equal(portSignal('sequence', 'trigger', 'output'), 'gate');
  assert.equal(portSignal('sequence', 'velocity', 'output'), 'mod');
  for (const type of ['adsr', 'constant', 'lfo', 'ahd']) assert.equal(portSignal(type, 'out', 'output'), 'mod', type);
  // Table: freq is pitch, ratio/level are control (modules agent's catalogue).
  assert.equal(portSignal('table', 'freq', 'output'), 'pitch');
  assert.equal(portSignal('table', 'ratio', 'output'), 'mod');
  assert.equal(portSignal('table', 'level', 'output'), 'mod');
  assert.equal(portSignal('lowpass', 'cutoff', 'input'), 'mod');
  assert.equal(portSignal('vca', 'in', 'input'), 'audio');
  assert.equal(portSignal('adsr', 'gate', 'input'), 'gate');
  assert.equal(portSignal('sine', 'freq', 'input'), 'pitch');

  assert.equal(cableSignal('saw', 'out', 'vca', 'in'), 'audio');
  assert.equal(cableSignal('sequence', 'freq', 'saw', 'freq'), 'pitch');
  assert.equal(cableSignal('table', 'freq', 'pulse', 'freq'), 'pitch');
  assert.equal(cableSignal('sine', 'out', 'saw', 'freq'), 'pitch', 'FM into a frequency input is pitch control');
  assert.equal(cableSignal('sequence', 'gate', 'adsr', 'gate'), 'gate');
  assert.equal(cableSignal('pulse', 'out', 'saw', 'reset'), 'gate', 'hard sync is a trigger');
  assert.equal(cableSignal('adsr', 'out', 'vca', 'gain'), 'mod');
  assert.equal(cableSignal('lfo', 'out', 'lowpass', 'cutoff'), 'mod');
  assert.equal(cableSignal('ahd', 'out', 'vca', 'in'), 'mod', 'an envelope into an audio input is still control');
  assert.equal(cableSignal('table', 'level', 'vca', 'gain'), 'mod');
  assert.equal(cableSignal('sine', 'out', 'vca', 'gain'), 'mod');
});

test('cable trims default, validate, omit defaults and never mutate the draft', () => {
  const project = base();
  assert.deepEqual(connectionTrim(project.connections[0]), { scale: 1, offset: 0, trimmed: false });
  const trimmed = setConnectionTrim(project, 0, { scale: 100, offset: 440 });
  assert.deepEqual(trimmed.connections[0], { from: 'seq.freq', to: 'osc.freq', scale: 100, offset: 440 });
  assert.deepEqual(connectionTrim(trimmed.connections[0]), { scale: 100, offset: 440, trimmed: true });
  assert.equal(trimText(connectionTrim(trimmed.connections[0])), '×100 +440');
  assert.equal(trimText({ scale: 1, offset: -2.5, trimmed: true }), '−2.5');
  const reset = setConnectionTrim(trimmed, 0, { scale: 1, offset: 0 });
  assert.deepEqual(reset.connections[0], { from: 'seq.freq', to: 'osc.freq' }, 'defaults are omitted');
  for (const bad of [NaN, Infinity, 1e6 + 1, '2']) {
    assert.throws(() => setConnectionTrim(project, 0, { scale: bad, offset: 0 }), /scale/);
    assert.throws(() => setConnectionTrim(project, 0, { scale: 1, offset: bad }), /offset/);
  }
  assert.throws(() => setConnectionTrim(project, 9, { scale: 2 }), /no longer exists/);
  assert.equal(project.connections[0].scale, undefined);
});

test('cables can be added and removed with route validation', () => {
  const project = base();
  const added = addConnection(project, 'env.out', 'mix.b', { scale: 0.5 });
  assert.deepEqual(added.connections.at(-1), { from: 'env.out', to: 'mix.b', scale: 0.5 });
  assert.throws(() => addConnection(project, 'env.out', 'mix.a'), /occupied/);
  assert.throws(() => addConnection(project, 'mix.out', 'osc.freq'), /occupied/);
  assert.throws(() => addConnection(project, 'mix.out', 'env.gate'), /cycle/);
  assert.throws(() => addConnection(project, 'env.nope', 'mix.b'), /Unknown output/);
  assert.equal(removeConnection(project, 1).connections.length, 3);
  assert.deepEqual(freeInputs(project).slice(0, 4), ['mix.b', 'mix.c', 'mix.d', 'mix.gain_a']);
});

test('the knob is rebased on every patch change (v2): a default cleared when patched, kept in range or dropped when unpatched', () => {
  const project = { version: 2, sample_rate: 48000, nodes: [
    { id: 'lfo', type: 'lfo', params: { rate: 2 } },
    { id: 'lp', type: 'lowpass', params: { in: 0, cutoff: 2000 } },
    { id: 'osc', type: 'pulse', params: { freq: 440, tune: 3, duty: 0.99 } },
    { id: 'crush', type: 'bitcrush', params: { bits: 16 } },
  ], connections: [], output: { left: 'lp.out', right: 'lp.out', gain: 0.5 } };
  // A knob at its default is cleared: the cable alone sets the value.
  const centred = addConnection(project, 'lfo.out', 'lp.cutoff', { scale: 500, offset: 1000 });
  assert.deepEqual(centred.nodes[1].params, { in: 0 });
  // A moved knob stays and sums; knobs at the top of their range stay valid patched
  // (Go and knobBounds allow [min(−span, lo), max(span, hi)]) and can still be edited.
  assert.deepEqual(addConnection(project, 'lfo.out', 'osc.tune').nodes[2].params, { freq: 440, tune: 3, duty: 0.99 });
  const duty = addConnection(project, 'lfo.out', 'osc.duty'), bits = addConnection(project, 'lfo.out', 'crush.bits');
  assert.equal(duty.nodes[2].params.duty, 0.99); assert.equal(bits.nodes[3].params.bits, 16);
  assert.equal(editParameter(bits, { nodeIndex: 3, name: 'bits', value: 16 }).nodes[3].params.bits, 16);
  assert.equal(editParameter(duty, { nodeIndex: 2, name: 'duty', value: -0.98 }).nodes[2].params.duty, -0.98);
  assert.throws(() => editParameter(duty, { nodeIndex: 2, name: 'duty', value: -0.99 }), /must be finite/);
  // Moving a cable's destination: the new input applies the rule, the old one keeps an in-range knob.
  const offset = editParameter(centred, { nodeIndex: 1, name: 'cutoff', value: 300 });
  const moved = reconnectProject(offset, { connectionIndex: 0, end: 'to', ref: 'osc.freq' });
  assert.deepEqual(moved.nodes[2].params, { tune: 3, duty: 0.99 });
  assert.equal(moved.nodes[1].params.cutoff, 300, 'an in-range knob becomes the value');
  // A negative offset cannot be an unpatched value: removing the cable or its module drops it.
  const negative = editParameter(centred, { nodeIndex: 1, name: 'cutoff', value: -500 });
  assert.equal(Object.hasOwn(removeConnection(negative, 0).nodes[1].params, 'cutoff'), false);
  assert.equal(Object.hasOwn(removeModule(negative, 0).project.nodes[0].params, 'cutoff'), false);
  assert.equal(project.nodes[1].params.cutoff, 2000, 'the original is untouched');
  // Materialisation leaves patched inputs without a knob.
  const loaded = structuredClone(centred); materializeDefaults(loaded);
  assert.equal(Object.hasOwn(loaded.nodes[1].params, 'cutoff'), false);
  assert.equal(loaded.nodes[0].params.depth, 1);
});

test('auto-routing proposes predictable, non-destructive default cables', () => {
  const project = base();
  assert.equal(addableTypes().includes('sequence'), false);
  // A new oscillator: the first sequence's pitch, output into the first free mixer input.
  let r = addModule(project, 'pulse');
  assert.equal(r.id, 'pulse_1');
  // base() has no version (v1 rules): the materialised freq knob stays. In a v2
  // project it is centred, so the sequence's pitch alone sets freq.
  assert.deepEqual(r.project.nodes.at(-1), { id: 'pulse_1', type: 'pulse', params: { freq: 440, tune: 0, duty: 0.5, reset: 0 } });
  assert.deepEqual(addModule({ ...project, version: 2 }, 'pulse').project.nodes.at(-1).params, { tune: 0, duty: 0.5, reset: 0 });
  assert.deepEqual(r.routes, [{ from: 'seq.freq', to: 'pulse_1.freq' }, { from: 'pulse_1.out', to: 'mix.b' }]);
  assert.deepEqual(r.project.connections.slice(0, 4), project.connections, 'existing cables are untouched');
  // The focused track picks the sequence.
  assert.deepEqual(addModule(project, 'sine', { track: 'bass' }).routes[0], { from: 'bseq.freq', to: 'sine_1.freq' });
  // An envelope gets gate and trigger.
  assert.deepEqual(addModule(project, 'adsr').routes, [{ from: 'seq.gate', to: 'adsr_1.gate' }, { from: 'seq.trigger', to: 'adsr_1.trigger' }]);
  // Noise is not pitched by the sequence.
  assert.deepEqual(addModule(project, 'noise').routes, [{ from: 'noise_1.out', to: 'mix.b' }]);
  // A filter takes the last unpatched oscillator and feeds the mixer.
  const withOsc = addModule(project, 'triangle', { autoRoute: false }).project;
  assert.deepEqual(addModule(withOsc, 'lowpass').routes, [{ from: 'triangle_1.out', to: 'lowpass_1.in' }, { from: 'lowpass_1.out', to: 'mix.b' }]);
  // Modulators: a table follows the track's pitch and trigger, an AHD its trigger, an LFO runs free.
  assert.deepEqual(addModule(project, 'table').routes, [{ from: 'seq.freq', to: 'table_1.freq' }, { from: 'seq.trigger', to: 'table_1.trigger' }]);
  assert.deepEqual(addModule(project, 'ahd').routes, [{ from: 'seq.trigger', to: 'ahd_1.trigger' }]);
  assert.deepEqual(addModule(project, 'lfo').routes, []);
  // Control modules get no output cable; constants nothing at all.
  assert.deepEqual(addModule(project, 'constant').routes, []);
  // Turned off: no cables. Ids stay unique.
  const plain = addModule(project, 'pulse', { autoRoute: false });
  assert.deepEqual(plain.routes, []);
  assert.equal(addModule(plain.project, 'pulse').id, 'pulse_2');
  // A full mixer is never replaced.
  let full = project;
  for (const port of ['b', 'c', 'd']) full = addConnection(full, 'env.out', `mix.${port}`);
  r = addModule(full, 'saw');
  assert.deepEqual(r.routes, [{ from: 'seq.freq', to: 'saw_1.freq' }]);
  // Without a sequence, nothing is invented.
  const bare = freeze({ ...base(), nodes: base().nodes.filter(n => n.type !== 'sequence'), connections: [] });
  assert.deepEqual(proposeAutoRoutes(addModule(bare, 'adsr', { autoRoute: false }).project, 4), []);
  assert.throws(() => addModule(project, 'sequence'), /Choose/);
  assert.throws(() => addModule(project, 'nope'), /Choose/);
});

test('auto-routing works on the real examples and keeps them valid', async () => {
  for (const name of ['lantern-duel', 'neon-dojo']) {
    const project = freeze(await fixture(name));
    for (const type of addableTypes()) {
      const r = addModule(project, type);
      assert.equal(r.project.nodes.length, project.nodes.length + 1);
      assert.equal(r.project.connections.length, project.connections.length + r.routes.length, `${name} ${type}`);
    }
  }
});

test('removing a module removes its cables but not the stereo output source', () => {
  const project = base();
  const r = removeModule(project, 4);
  assert.equal(r.id, 'env'); assert.equal(r.cables, 1);
  assert.equal(r.project.connections.some(c => c.from.startsWith('env.')), false);
  assert.throws(() => removeModule(project, 2), /stereo output/);
});

test('macros are constants feeding cables; new macros keep the sound', () => {
  const project = base();
  assert.deepEqual(macroNodes(project), []);
  const m = addMacro(project, 'osc.reset');
  assert.equal(m.id, 'macro_1');
  const r = addMacro(project, 'mix.b');
  const node = r.project.nodes.at(-1), cable = r.project.connections.at(-1);
  assert.equal(node.type, 'constant');
  assert.equal(cable.from, 'macro_1.out'); assert.equal(cable.to, 'mix.b');
  // value × scale + offset equals the input's previous base value.
  const sounding = node.params.value * cable.scale + (cable.offset ?? 0);
  assert.ok(Math.abs(sounding - 0) < 1e-9, `macro sounds ${sounding}`);
  assert.deepEqual(macroNodes(r.project), [{ index: 6, id: 'macro_1', value: node.params.value, targets: ['mix.b'] }]);
  // One macro drives a second input; its trim keeps that input's base value too.
  const two = addMacroTarget(r.project, 'macro_1', 'osc.reset');
  const second = connectionTrim(two.connections.at(-1));
  assert.ok(Math.abs(node.params.value * second.scale + second.offset - 0) < 1e-9);
  assert.deepEqual(macroNodes(two)[0].targets, ['mix.b', 'osc.reset']);
  assert.throws(() => addMacro(project, 'mix.a'), /already has a cable/);
  assert.throws(() => addMacro(project, 'mix.zz'), /Unknown input/);
  // Log controls sweep about 0..2×value, starting at the control's minimum.
  const spec = parameterSpec('lowpass', 'cutoff', 48000);
  assert.deepEqual(macroTrim(spec, 1000), { scale: 2000, offset: 1, value: 0.4995 });
  assert.deepEqual(macroTrim(parameterSpec('saw', 'freq', 48000), 440), { scale: 880, offset: 0, value: 0.5 });
  assert.deepEqual(macroRange(0.3), { min: 0, max: 1 });
  assert.deepEqual(macroRange(440), { min: 0, max: 1000 });
  assert.deepEqual(macroRange(-3), { min: -10, max: 0 });
});

test('MIDI CC values scale linearly, or geometrically for log controls, and clamp', () => {
  const linear = { min: 0, max: 1 }, spec = parameterSpec('pulse', 'duty', 48000);
  assert.equal(ccToValue(linear, 0, spec), 0.01, 'clamped to the control');
  assert.equal(ccToValue(linear, 127, spec), 0.99);
  assert.equal(ccToValue({ min: 0, max: 1 }, 127 / 2, null), 0.5);
  assert.equal(ccToValue({ min: 1, max: 0 }, 127, null), 0, 'inverted');
  const cutoff = parameterSpec('lowpass', 'cutoff', 48000);
  assert.equal(ccToValue({ min: 100, max: 10000 }, 63.5, cutoff), 1000, 'geometric midpoint');
  assert.equal(ccToValue({ min: 0, max: 15.4 }, 127, parameterSpec('wavetable', 'bits', 48000)), 15, 'integer controls round');
  assert.deepEqual(defaultMappingRange('lowpass', 'cutoff', 2000, 48000), { min: 500, max: 8000 });
  assert.deepEqual(defaultMappingRange('pulse', 'duty', 0.5, 48000), { min: 0.01, max: 0.99 });
  assert.deepEqual(defaultMappingRange('constant', 'value', 0.2, 48000), { min: 0, max: 1 });
  assert.deepEqual(defaultMappingRange('vca', 'in', 0, 48000), { min: -1, max: 1 });
});

test('MIDI map edits: learn replaces a parameter mapping, remove, update, match', () => {
  const project = base();
  const one = learnMapping(project, { cc: 74, node: 'osc', param: 'freq', min: 110, max: 1760 });
  assert.deepEqual(one._ui.midi_map, [{ cc: 74, node: 'osc', param: 'freq', min: 110, max: 1760 }]);
  const two = learnMapping(one, { cc: 74, channel: 2, node: 'amp', param: 'gain', min: 0, max: 1 });
  const again = learnMapping(two, { cc: 1, node: 'osc', param: 'freq', min: 50, max: 500 });
  assert.deepEqual(again._ui.midi_map.map(m => `${m.cc}:${m.node}.${m.param}`), ['74:amp.gain', '1:osc.freq'], 'one mapping per parameter');
  assert.deepEqual(matchMappings(two, { cc: 74, channel: 0 }).map(m => m.node), ['osc'], 'channel-specific mapping ignores other channels');
  assert.deepEqual(matchMappings(two, { cc: 74, channel: 2 }).map(m => m.node), ['osc', 'amp'], 'one CC can drive several parameters');
  const updated = updateMapping(two, 1, { min: -1, channel: null });
  assert.deepEqual(updated._ui.midi_map[1], { cc: 74, node: 'amp', param: 'gain', min: -1, max: 1 });
  assert.throws(() => updateMapping(two, 0, { max: NaN }), /finite/);
  assert.throws(() => updateMapping(two, 0, { channel: 16 }), /channel/);
  const removed = removeMapping(removeMapping(two, 0), 0);
  assert.equal(removed._ui.midi_map, undefined, 'an empty map is omitted');
  assert.throws(() => removeMapping(two, 5), /no longer exists/);
  for (const bad of [{ cc: 128 }, { cc: 1, channel: 16 }, { cc: 1, node: 'a.b' }, { cc: 1, min: Infinity }]) {
    assert.throws(() => learnMapping(project, { cc: 1, node: 'osc', param: 'freq', min: 0, max: 1, ...bad }), /MIDI mapping/);
  }
  let full = project;
  for (let i = 0; i < 128; i++) full = learnMapping(full, { cc: 1, node: 'osc', param: `p${i}`, min: 0, max: 1 });
  assert.throws(() => learnMapping(full, { cc: 1, node: 'osc', param: 'extra', min: 0, max: 1 }), /128/);
  // Malformed entries are skipped when reading.
  assert.deepEqual(midiMappings({ _ui: { midi_map: [{ cc: 'x' }, { cc: 3, node: 'n', param: 'p', min: 0, max: 1 }] } }).map(m => m.index), [1]);
  assert.equal(project._ui, undefined);
});
