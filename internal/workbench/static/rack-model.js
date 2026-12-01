// Port order/defaults mirror internal/dsp/dsp.go and engine.sequence. Every
// input has a knob (its param) and a jack; in score format v2 a patched input
// receives knob + cable, where an absent knob counts as 0. params are static.
export const MODULES = {
  sequence: { inputs: {}, outputs: ['freq', 'gate', 'velocity', 'trigger'], family: 'sequence', title: 'Track sequencer' },
  constant: { inputs: { value: 0 }, family: 'control', title: 'Constant voltage' },
  sine: { inputs: { freq: 440, tune: 0, reset: 0 }, family: 'oscillator', title: 'Sine oscillator' },
  pulse: { inputs: { freq: 440, tune: 0, duty: 0.5, reset: 0 }, family: 'oscillator', title: 'Pulse oscillator' },
  triangle: { inputs: { freq: 440, tune: 0, reset: 0 }, family: 'oscillator', title: 'Triangle oscillator' },
  saw: { inputs: { freq: 440, tune: 0, reset: 0 }, family: 'oscillator', title: 'Saw oscillator' },
  wavetable: { inputs: { freq: 440, tune: 0, bits: 4, reset: 0 }, family: 'oscillator', title: 'Wavetable oscillator' },
  noise: { inputs: { freq: 8000, reset: 0 }, params: { short: 0 }, family: 'oscillator', title: 'Clocked noise' },
  adsr: { inputs: { gate: 0, trigger: 0, attack: 0.01, decay: 0.1, sustain: 0.7, release: 0.2 }, family: 'envelope', title: 'ADSR envelope' },
  vca: { inputs: { in: 0, gain: 1 }, family: 'amplifier', title: 'Voltage amplifier' },
  mixer: { inputs: { a: 0, b: 0, c: 0, d: 0, gain_a: 1, gain_b: 1, gain_c: 1, gain_d: 1 }, family: 'mixer', title: 'Four-channel mixer' },
  pan: { inputs: { in: 0, pan: 0 }, outputs: ['left', 'right'], family: 'mixer', title: 'Stereo panner' },
  lowpass: { inputs: { in: 0, cutoff: 2000 }, family: 'filter', title: 'Low-pass · 12 dB/oct' },
  delay: { inputs: { in: 0, time: 0.25, feedback: 0.3, mix: 0.25 }, family: 'effect', title: 'Fractional delay' },
  drive: { inputs: { in: 0, amount: 2 }, family: 'effect', title: 'Saturation drive' },
  bitcrush: { inputs: { in: 0, bits: 8, rate: 8000 }, family: 'effect', title: 'Bit depth / sample hold' },
  // Table rows live in node.rows (edited in the JSON pane); length 0 = all rows.
  table: { inputs: { freq: 440, trigger: 0, step: 0.05 }, outputs: ['freq', 'ratio', 'level'], params: { step_beats: 0, loop: 0, length: 0 }, family: 'control', title: 'Table · row transpose / level steps' },
  lfo: { inputs: { rate: 1, trigger: 0, depth: 1, offset: 0 }, params: { shape: 0, sync_beats: 0, mode: 0 }, family: 'control', title: 'LFO · sine tri saw square random drunk' },
  ahd: { inputs: { trigger: 0, attack: 0.005, hold: 0, decay: 0.2 }, params: { curve: 0 }, family: 'envelope', title: 'AHD envelope · one-shot' },
  // Breakpoint lanes on the song clock (node.lanes); one output per lane, named
  // by lane id, so outputs are per node: use moduleOutputs(node), not .outputs.
  automation: { inputs: {}, outputs: [], dynamicOutputs: true, family: 'control', title: 'Automation · song-time lanes' },
};

// Score format v2 sums knob and cable (Eurorack style); v1 lets the cable replace the knob.
export const sums = project => object(project) && typeof project.version === 'number' && project.version >= 2;
/** Inputs that have a cable, as a Set of "node.port". */
export const patchedInputs = project => new Set((object(project) && Array.isArray(project.connections) ? project.connections : []).map(c => object(c) && typeof c.to === 'string' ? c.to : '').filter(Boolean));
/**
 * Knob editing bounds, the same rule as Go (score format v2): the control's
 * range unpatched; patched (the knob is then an offset added to the cable)
 * [min(−span, lo), max(span, hi)] with span = hi − lo, so any value valid
 * unpatched stays valid when patched. One definition, re-exported by cv-model.js.
 */
export function knobBounds(spec, patched) {
  if (!spec) return null;
  if (!patched) return { min: spec.min, max: spec.max, bipolar: false };
  const span = spec.max - spec.min;
  return { min: Math.min(-span, spec.min), max: Math.max(span, spec.max), bipolar: true };
}
/**
 * The knob rule on every patch change (v2). A knob valid unpatched is valid
 * patched (knobBounds), but not the other way round, so:
 * - Newly patched: a knob still at the port default is cleared (0), so a new
 *   cable never adds the old default on top of its signal; a knob the user
 *   moved stays and is summed with the cable (Eurorack style).
 * - Newly unpatched: a knob inside the control's range stays (it becomes the
 *   value); one outside it (a negative offset, say) is dropped, so the input
 *   returns to its default.
 * `before` is the project before the edit; mutates and returns `candidate`.
 */
export function rebaseKnobs(before, candidate) {
  if (!sums(candidate)) return candidate;
  const was = patchedInputs(before), now = patchedInputs(candidate);
  const nodes = Array.isArray(candidate.nodes) ? candidate.nodes : [];
  const knob = ref => {
    const [id, port] = ref.split('.'), node = nodes.find(n => object(n) && n.id === id), spec = moduleSpec(node?.type);
    return spec && own(spec.inputs, port) && object(node.params) && own(node.params, port) ? { node, port } : null;
  };
  for (const ref of now) if (!was.has(ref)) { const k = knob(ref); if (k && k.node.params[k.port] === moduleSpec(k.node.type).inputs[k.port]) delete k.node.params[k.port]; }
  for (const ref of was) {
    if (now.has(ref)) continue;
    const k = knob(ref); if (!k) continue;
    const spec = parameterSpec(k.node.type, k.port, candidate.sample_rate), v = k.node.params[k.port];
    if (!spec || typeof v !== 'number' || !(v >= spec.min && v <= spec.max) || (spec.integer && !Number.isInteger(v))) delete k.node.params[k.port];
  }
  return candidate;
}
export const settlePatchedKnobs = rebaseKnobs;

const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// Unlike JS $, this end assertion cannot match before a trailing newline.
const identifier = /^[A-Za-z_][A-Za-z0-9_-]{0,63}(?![\s\S])/;
const validRate = sr => Number.isInteger(sr) && sr >= 8000 && sr <= 96000;
const moduleSpec = type => typeof type === 'string' && own(MODULES, type) ? MODULES[type] : null;
// Automation limits mirror internal/score/automation.go.
export const MAX_LANES = 8, MAX_LANE_POINTS = 4096;

/** A node's output port names: an automation node's lane ids, else its type's outputs. */
export function moduleOutputs(node) {
  const spec = object(node) ? moduleSpec(node.type) : null;
  if (!spec) return [];
  if (!spec.dynamicOutputs) return spec.outputs || ['out'];
  const ids = (Array.isArray(node.lanes) ? node.lanes : []).map(lane => object(lane) ? lane.id : '');
  return [...new Set(ids.filter(id => typeof id === 'string' && identifier.test(id)))];
}

/** A fresh automation lane: an empty lane is held at min until it has points. */
export const newLane = (id, min = 0, max = 1) => ({ id, min, max, points: [] });

/** Bounds are constructor bounds, not runtime clamps. step/log are UI hints only. */
export function parameterSpec(type, name, sampleRate = 48000) {
  if (!validRate(sampleRate) || typeof name !== 'string') return null;
  if (type === 'output') return name === 'gain'
    ? { min: 0, max: 16, default: 0, integer: false, step: 0.01, log: false } : null;
  const module = moduleSpec(type);
  if (!module) return null;
  const defaults = { ...module.inputs, ...module.params };
  if (!own(defaults, name)) return null;
  let min = 0, max = 1, step = 0.01, log = false, integer = false;
  switch (name) {
    case 'value': case 'in': case 'a': case 'b': case 'c': case 'd': case 'depth': case 'offset':
      min = -1000000; max = 1000000; break;
    case 'freq': case 'rate': case 'cutoff':
      min = name === 'cutoff' ? 1 : 0;
      max = type === 'noise' || name === 'rate' ? sampleRate : 0.45 * sampleRate;
      if (type === 'table') max = 1000000;
      if (type === 'lfo') { max = 1000; step = 0.01; log = true; break; }
      step = 1; log = true; break;
    case 'step': min = 0.001; max = 10; step = 0.001; log = true; break;
    case 'step_beats': max = 64; step = 0.0625; break;
    case 'sync_beats': max = 1024; step = 0.0625; log = true; break;
    case 'loop': min = -1; max = 15; integer = true; step = 1; break;
    case 'length': max = 16; integer = true; step = 1; break;
    case 'shape': max = 6; integer = true; step = 1; break;
    case 'mode': max = 2; integer = true; step = 1; break;
    case 'curve': integer = true; step = 1; break;
    case 'hold': max = 60; step = 0.001; log = true; break;
    case 'duty': min = 0.01; max = 0.99; step = 0.001; break;
    case 'bits': min = 1; max = 16; integer = type === 'wavetable'; step = integer ? 1 : 0.1; break;
    case 'short': integer = true; step = 1; break;
    case 'attack': case 'decay': case 'release': max = 60; step = 0.001; log = true; break;
    case 'gain': case 'gain_a': case 'gain_b': case 'gain_c': case 'gain_d': min = -16; max = 16; break;
    case 'pan': min = -1; break;
    case 'tune': min = -48; max = 48; step = 0.01; break;
    case 'time': max = 2; step = 0.001; log = true; break;
    case 'feedback': min = -0.99; max = 0.99; step = 0.001; break;
    case 'amount': max = 100; step = 0.1; break;
  }
  return { min, max, default: defaults[name], integer, step, log };
}

/** Materialization adds defaults only; even explicit invalid values stay editable. */
export function materializeDefaults(project) {
  if (!object(project)) return false;
  let changed = false;
  const patched = new Set((Array.isArray(project.connections) ? project.connections : []).map(c => object(c) ? c.to : ''));
  for (const node of Array.isArray(project.nodes) ? project.nodes : []) {
    if (!object(node)) continue;
    const module = moduleSpec(node.type);
    if (!module) continue;
    const defaults = { ...module.inputs, ...module.params };
    // v2: a patched input's knob is an offset; an absent knob is 0, not the default.
    if (sums(project)) for (const port of Object.keys(module.inputs)) if (patchedInputs(project).has(`${node.id}.${port}`)) delete defaults[port];
    if (!Object.keys(defaults).length) continue;
    // null params decodes as an empty map in Go. Other malformed containers stay intact.
    if (!own(node, 'params') || node.params === null) { node.params = {}; changed = true; }
    if (!object(node.params)) continue;
    for (const [name, value] of Object.entries(defaults)) {
      // A patched input's absent knob means 0 (v2 summing), not the default.
      if (!own(node.params, name) && !patched.has(`${node.id}.${name}`)) { node.params[name] = value; changed = true; }
    }
  }
  if (!own(project, 'output') || project.output === null) { project.output = {}; changed = true; }
  if (object(project.output) && !own(project.output, 'gain')) {
    // score.Output.Gain is a Go float64, so omission means zero, not unity.
    project.output.gain = 0; changed = true;
  }
  return changed;
}

function requireProject(project) {
  if (!object(project)) throw Error('A project must be a JSON object.');
}

/** Return an independent candidate or throw; never partially mutate the draft. */
export function editParameter(project, change) {
  requireProject(project);
  if (!object(change)) throw Error('A parameter edit is required.');
  const { nodeIndex, name, value } = change;
  let type;
  if (nodeIndex === null) {
    type = 'output';
    if (project.output != null && !object(project.output)) throw Error('Output must be an object.');
  } else {
    if (!Number.isInteger(nodeIndex) || nodeIndex < 0 || !Array.isArray(project.nodes) || nodeIndex >= project.nodes.length || !object(project.nodes[nodeIndex])) {
      throw Error('The selected node no longer exists.');
    }
    const node = project.nodes[nodeIndex];
    type = node.type;
    if (!moduleSpec(type)) throw Error('Unknown module type.');
    if (node.params != null && !object(node.params)) throw Error('Node params must be an object.');
  }
  const found = parameterSpec(type, name, project.sample_rate);
  if (!found) throw Error('Unknown parameter or invalid sample rate.');
  // A patched input's knob under v2 is a bipolar offset (see knobBounds).
  const patched = nodeIndex !== null && sums(project) && own(MODULES[type].inputs, name) && patchedInputs(project).has(`${project.nodes[nodeIndex].id}.${name}`);
  const spec = { ...found, ...knobBounds(found, patched) };
  if (typeof value !== 'number' || !Number.isFinite(value) || value < spec.min || value > spec.max || (spec.integer && !Number.isInteger(value))) {
    throw Error(`${name} must be finite in [${spec.min}, ${spec.max}]${spec.integer ? ' and integer-valued' : ''}.`);
  }
  const candidate = structuredClone(project);
  if (nodeIndex === null) { candidate.output ??= {}; candidate.output.gain = value; }
  else { candidate.nodes[nodeIndex].params ??= {}; candidate.nodes[nodeIndex].params[name] = value; }
  return candidate;
}

function validateRoutes(project) {
  if (!Array.isArray(project.nodes)) throw Error('Nodes must be an array.');
  const nodes = new Map();
  for (const node of project.nodes) {
    if (!object(node) || typeof node.id !== 'string' || !identifier.test(node.id) || nodes.has(node.id)) {
      throw Error('Invalid or duplicate node id.');
    }
    nodes.set(node.id, node);
  }
  function endpoint(ref, direction) {
    const parts = typeof ref === 'string' ? ref.split('.') : [];
    if (parts.length !== 2 || !parts.every(part => identifier.test(part))) throw Error('Invalid node.port reference.');
    const [id, port] = parts, node = nodes.get(id), module = moduleSpec(node?.type);
    const ports = module ? direction === 'from' ? moduleOutputs(node) : Object.keys(module.inputs) : [];
    if (!ports.includes(port)) throw Error(`Unknown ${direction === 'from' ? 'output' : 'input'} port: ${ref}.`);
    return id;
  }
  const connections = project.connections ?? [];
  if (!Array.isArray(connections)) throw Error('Connections must be an array.');
  const occupied = new Set(), outgoing = new Map(), incoming = new Map();
  for (const id of nodes.keys()) { outgoing.set(id, []); incoming.set(id, 0); }
  for (const connection of connections) {
    if (!object(connection)) throw Error('Invalid connection.');
    const from = endpoint(connection.from, 'from'), to = endpoint(connection.to, 'to');
    if (occupied.has(connection.to)) throw Error(`Input ${connection.to} is already occupied.`);
    occupied.add(connection.to);
    outgoing.get(from).push(to); incoming.set(to, incoming.get(to) + 1);
  }
  if (!object(project.output)) throw Error('Output must be an object.');
  for (const channel of ['left', 'right']) endpoint(project.output[channel], 'from');
  // Iterative topological traversal also handles parallel dependencies and long drafts.
  const ready = [...nodes.keys()].filter(id => incoming.get(id) === 0);
  for (let i = 0; i < ready.length; i++) {
    for (const to of outgoing.get(ready[i])) {
      incoming.set(to, incoming.get(to) - 1);
      if (incoming.get(to) === 0) ready.push(to);
    }
  }
  if (ready.length !== nodes.size) throw Error('Reconnection would create a graph cycle.');
}

/** Reconnect exactly one selected cable end, retaining fan-out and stereo routing. */
export function reconnectProject(project, change) {
  requireProject(project);
  if (!object(change) || !['from', 'to'].includes(change.end)) throw Error('Select a cable end.');
  const candidate = structuredClone(project);
  if (own(change, 'outputChannel')) {
    if (own(change, 'connectionIndex') || !['left', 'right'].includes(change.outputChannel) || change.end !== 'from') {
      throw Error('An output cable has a fixed destination; select its left or right source.');
    }
    if (!object(candidate.output)) throw Error('Output must be an object.');
    candidate.output[change.outputChannel] = change.ref;
  } else {
    const index = change.connectionIndex;
    if (!Number.isInteger(index) || index < 0 || !Array.isArray(candidate.connections) || index >= candidate.connections.length || !object(candidate.connections[index])) {
      throw Error('The selected connection no longer exists.');
    }
    candidate.connections[index][change.end] = change.ref;
  }
  validateRoutes(candidate);
  return rebaseKnobs(project, candidate);
}

// ---------------------------------------------------------------------------
// Patching aids: signal classes, cable trims, adding modules with automatic
// routing, macros and MIDI CC maps. Every edit returns an independent
// candidate (or throws) and never mutates the supplied project.

const CONTROL_TYPES = new Set(['sequence', 'constant', 'adsr', 'ahd', 'lfo', 'table', 'automation']);
const AUDIO_INPUTS = ['in', 'a', 'b', 'c', 'd'], GATE_PORTS = ['gate', 'trigger', 'reset'];
const PITCH_OUTPUTS = { sequence: 'freq', table: 'freq' };
const MIXER_INPUTS = ['a', 'b', 'c', 'd'];
export const MAX_NODES = 128, MAX_CONNECTIONS = 1024, MAX_TRIM = 1e6, MAX_MIDI_MAPPINGS = 128;

/** One of audio, pitch, gate or mod for a module jack. */
export function portSignal(type, port, direction) {
  if (direction === 'input') {
    if (port === 'freq') return 'pitch';
    if (GATE_PORTS.includes(port)) return 'gate';
    return AUDIO_INPUTS.includes(port) ? 'audio' : 'mod';
  }
  if (PITCH_OUTPUTS[type] === port) return 'pitch';
  if (type === 'sequence' && GATE_PORTS.includes(port)) return 'gate';
  return CONTROL_TYPES.has(type) ? 'mod' : 'audio';
}

/** A cable's class: what the destination does with what the source makes. */
export function cableSignal(fromType, fromPort, toType, toPort) {
  if (GATE_PORTS.includes(toPort)) return 'gate';
  const source = portSignal(fromType, fromPort, 'output');
  if (toPort === 'freq' || source === 'pitch') return 'pitch';
  if (AUDIO_INPUTS.includes(toPort)) return source === 'audio' ? 'audio' : 'mod';
  return 'mod';
}

const finiteIn = (value, limit) => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit;
const nodeList = project => Array.isArray(project.nodes) ? project.nodes : [];
const connectionList = project => Array.isArray(project.connections) ? project.connections : [];

/** {scale, offset, trimmed}; absent fields are the defaults 1 and 0. */
export function connectionTrim(connection) {
  const c = object(connection) ? connection : {};
  const scale = finiteIn(c.scale, MAX_TRIM) ? c.scale : 1, offset = finiteIn(c.offset, MAX_TRIM) ? c.offset : 0;
  return { scale, offset, trimmed: scale !== 1 || offset !== 0 };
}

/** Short trim text such as "×100 +440"; empty when untrimmed. */
export function trimText(trim) {
  if (!trim?.trimmed) return '';
  const n = v => String(Number(v.toPrecision(4)));
  return [trim.scale !== 1 ? `×${n(trim.scale)}` : '', trim.offset !== 0 ? `${trim.offset > 0 ? '+' : '−'}${n(Math.abs(trim.offset))}` : ''].filter(Boolean).join(' ');
}

function applyTrim(connection, { scale = 1, offset = 0 } = {}) {
  for (const [key, value, fallback] of [['scale', scale, 1], ['offset', offset, 0]]) {
    if (!finiteIn(value, MAX_TRIM)) throw Error(`${key} must be a finite number in -1e6..1e6.`);
    if (value === fallback) delete connection[key]; else connection[key] = value;
  }
}

/** Set (or with defaults, remove) one connection's scale/offset. */
export function setConnectionTrim(project, index, trim) {
  requireProject(project);
  const candidate = structuredClone(project);
  if (!Number.isInteger(index) || index < 0 || !object(connectionList(candidate)[index])) throw Error('The selected connection no longer exists.');
  applyTrim(candidate.connections[index], trim);
  return candidate;
}

export function addConnection(project, from, to, trim) {
  requireProject(project);
  const candidate = structuredClone(project);
  candidate.connections = connectionList(candidate);
  if (candidate.connections.length >= MAX_CONNECTIONS) throw Error(`A project has at most ${MAX_CONNECTIONS} connections.`);
  const connection = { from, to };
  if (trim) applyTrim(connection, trim);
  candidate.connections.push(connection);
  validateRoutes(candidate);
  return rebaseKnobs(project, candidate);
}

export function removeConnection(project, index) {
  requireProject(project);
  const candidate = structuredClone(project);
  if (!Number.isInteger(index) || index < 0 || index >= connectionList(candidate).length) throw Error('The selected connection no longer exists.');
  candidate.connections.splice(index, 1);
  return rebaseKnobs(project, candidate);
}

/** Module types the rack can add (a sequence needs a track, so it is not offered). */
export const addableTypes = () => Object.keys(MODULES).filter(type => type !== 'sequence');

function freshID(project, base) {
  const ids = new Set(nodeList(project).map(n => object(n) ? n.id : ''));
  for (let n = 1; ; n++) if (!ids.has(`${base}_${n}`)) return `${base}_${n}`;
}
const occupiedInputs = project => new Set(connectionList(project).map(c => object(c) ? c.to : ''));
// Audio sources whose output feeds nothing yet (no cable and not the stereo output).
function freeAudioSources(project, skip) {
  const used = new Set([...connectionList(project).map(c => object(c) ? c.from : ''), object(project.output) ? project.output.left : '', object(project.output) ? project.output.right : '']);
  return nodeList(project).filter(n => object(n) && n.id !== skip && MODULES[n.type]?.family === 'oscillator' && !CONTROL_TYPES.has(n.type) && !used.has(`${n.id}.out`));
}

/**
 * Default cables for the node at nodeIndex, Reason-style but never replacing a
 * cable: the track's sequence feeds pitched freq, gate and trigger inputs; an
 * audio input takes the last unpatched oscillator; an audio output goes to the
 * first free mixer input. `track` picks the sequence (default: the first one).
 */
export function proposeAutoRoutes(project, nodeIndex, { track = '' } = {}) {
  requireProject(project);
  const nodes = nodeList(project), node = nodes[nodeIndex], spec = object(node) ? moduleSpec(node.type) : null;
  if (!spec || node.type === 'sequence') return [];
  const sequences = nodes.filter(n => object(n) && n.type === 'sequence');
  const seq = sequences.find(n => track && n.track === track) || sequences[0];
  const occupied = occupiedInputs(project), routes = [];
  const want = (from, to) => { if (!occupied.has(to)) { occupied.add(to); routes.push({ from, to }); } };
  const pitched = (spec.family === 'oscillator' && node.type !== 'noise') || node.type === 'table';
  for (const port of Object.keys(spec.inputs)) {
    const to = `${node.id}.${port}`;
    if (seq && port === 'freq' && pitched) want(`${seq.id}.freq`, to);
    else if (seq && port === 'gate') want(`${seq.id}.gate`, to);
    else if (seq && port === 'trigger' && node.type !== 'lfo') want(`${seq.id}.trigger`, to);
    else if (port === 'in') { const source = freeAudioSources(project, node.id).at(-1); if (source) want(`${source.id}.out`, to); }
  }
  const outputs = moduleOutputs(node);
  if (outputs.includes('out') && portSignal(node.type, 'out', 'output') === 'audio' && node.type !== 'mixer') {
    const mixer = nodes.find(n => object(n) && n.type === 'mixer' && n.id !== node.id && MIXER_INPUTS.some(p => !occupied.has(`${n.id}.${p}`)));
    if (mixer) want(`${node.id}.out`, `${mixer.id}.${MIXER_INPUTS.find(p => !occupied.has(`${mixer.id}.${p}`))}`);
  }
  // Keep only routes that are valid in order (ports exist, no cycle).
  const kept = [];
  let candidate = project;
  for (const route of routes) {
    try { candidate = addConnection(candidate, route.from, route.to); kept.push(route); } catch { /* skipped */ }
  }
  return kept;
}

/** Add a module with materialized defaults; with autoRoute, also its default cables. */
export function addModule(project, type, { autoRoute = true, track = '' } = {}) {
  requireProject(project);
  const spec = moduleSpec(type);
  if (!spec || type === 'sequence') throw Error('Choose a module type to add.');
  if (nodeList(project).length >= MAX_NODES) throw Error(`A project has at most ${MAX_NODES} modules.`);
  let candidate = structuredClone(project);
  candidate.nodes = nodeList(candidate);
  const id = freshID(candidate, type), index = candidate.nodes.length;
  // An automation node needs a lane (and takes no params); the lane editor fills it.
  candidate.nodes.push(spec.dynamicOutputs ? { id, type, lanes: [newLane('lane_1')] } : { id, type, params: { ...spec.inputs, ...spec.params } });
  const routes = autoRoute ? proposeAutoRoutes(candidate, index, { track }) : [];
  for (const route of routes) candidate = addConnection(candidate, route.from, route.to);
  return { project: candidate, id, index, routes };
}

/** Remove a module and its cables. Scope probes and MIDI mappings to it stay, dangling. */
export function removeModule(project, index) {
  requireProject(project);
  const node = nodeList(project)[index];
  if (!object(node)) throw Error('The selected module no longer exists.');
  const output = object(project.output) ? project.output : {};
  if ([output.left, output.right].some(ref => typeof ref === 'string' && ref.split('.')[0] === node.id)) {
    throw Error(`${node.id} feeds the stereo output; route the output elsewhere first.`);
  }
  const candidate = structuredClone(project), ends = c => object(c) ? [c.from, c.to].map(ref => typeof ref === 'string' ? ref.split('.')[0] : '') : [];
  candidate.nodes.splice(index, 1);
  const before = connectionList(candidate).length;
  if (Array.isArray(candidate.connections)) candidate.connections = candidate.connections.filter(c => !ends(c).includes(node.id));
  rebaseKnobs(project, candidate);
  return { project: candidate, id: node.id, cables: before - connectionList(candidate).length };
}

/** Macros: constant nodes whose output feeds at least one cable. */
export function macroNodes(project) {
  const result = [];
  nodeList(object(project) ? project : {}).forEach((node, index) => {
    if (!object(node) || node.type !== 'constant') return;
    const targets = connectionList(project).filter(c => object(c) && c.from === `${node.id}.out`).map(c => c.to);
    const value = object(node.params) && typeof node.params.value === 'number' ? node.params.value : 0;
    if (targets.length) result.push({ index, id: node.id, value, targets });
  });
  return result;
}

/** Knob range for a macro value: 0..1, or the power-of-ten span holding the value. */
export function macroRange(value) {
  if (!Number.isFinite(value) || (value >= 0 && value <= 1)) return { min: 0, max: 1 };
  const span = 10 ** Math.ceil(Math.log10(Math.abs(value) * 1.000001));
  return value > 0 ? { min: 0, max: Math.min(span, MAX_TRIM) } : { min: Math.max(-span, -MAX_TRIM), max: 0 };
}

function inputBase(project, ref) {
  const [id, port] = typeof ref === 'string' ? ref.split('.') : [];
  const node = nodeList(project).find(n => object(n) && n.id === id), spec = node && moduleSpec(node.type);
  if (!spec || !own(spec.inputs, port)) throw Error(`Unknown input ${ref}.`);
  const value = object(node.params) && typeof node.params[port] === 'number' ? node.params[port] : spec.inputs[port];
  return { node, port, value, spec: parameterSpec(node.type, port, project.sample_rate) };
}

/**
 * Trim that lets a 0..1 macro sweep a useful range of an input. With a fixed
 * macro value the offset keeps the input at its current base value; without
 * one, the value is chosen so that adding the macro does not change the sound.
 */
export function macroTrim(spec, base, value = null) {
  const min = spec?.min ?? -MAX_TRIM, max = spec?.max ?? MAX_TRIM;
  const scale = spec?.log ? 2 * Math.max(base, 1) : Math.min(max - min, 2 * Math.max(Math.abs(base), 1));
  if (value === null) {
    const offset = Math.min(Math.max(base - scale / 2, min), Math.max(min, max - scale));
    return { scale, offset, value: (base - offset) / scale };
  }
  return { scale, offset: base - value * scale, value };
}

/** New constant macro_N patched into a free input, without changing its sound. */
export function addMacro(project, target) {
  requireProject(project);
  if (occupiedInputs(project).has(target)) throw Error(`${target} already has a cable.`);
  const base = inputBase(project, target), trim = macroTrim(base.spec, base.value);
  let candidate = structuredClone(project);
  if (nodeList(candidate).length >= MAX_NODES) throw Error(`A project has at most ${MAX_NODES} modules.`);
  candidate.nodes = nodeList(candidate);
  const id = freshID(candidate, 'macro'), index = candidate.nodes.length;
  candidate.nodes.push({ id, type: 'constant', params: { value: Number(trim.value.toPrecision(12)) } });
  candidate = clearKnob(addConnection(candidate, `${id}.out`, target, { scale: trim.scale, offset: trim.offset }), target);
  return { project: candidate, id, index };
}

/** Patch an existing macro into another free input, keeping that input's sound. */
export function addMacroTarget(project, macroID, target) {
  requireProject(project);
  const macro = macroNodes(project).find(m => m.id === macroID) || nodeList(project).find(n => object(n) && n.id === macroID && n.type === 'constant');
  if (!macro) throw Error('That macro no longer exists.');
  const value = typeof macro.value === 'number' ? macro.value : object(macro.params) && typeof macro.params.value === 'number' ? macro.params.value : 0;
  const base = inputBase(project, target), trim = macroTrim(base.spec, base.value, value);
  return clearKnob(addConnection(project, `${macroID}.out`, target, { scale: trim.scale, offset: trim.offset }), target);
}
// v2: a macro's trim already reproduces the input's whole value, so its knob part goes (0).
function clearKnob(candidate, ref) {
  if (!sums(candidate)) return candidate;
  const [id, port] = ref.split('.'), node = nodeList(candidate).find(n => object(n) && n.id === id);
  if (object(node?.params)) delete node.params[port];
  return candidate;
}

/** Free (unpatched) inputs of known modules, as node.port references. */
export function freeInputs(project) {
  const occupied = occupiedInputs(project), result = [];
  for (const node of nodeList(project)) {
    const spec = object(node) && moduleSpec(node.type);
    if (spec) for (const port of Object.keys(spec.inputs)) if (!occupied.has(`${node.id}.${port}`)) result.push(`${node.id}.${port}`);
  }
  return result;
}

// MIDI CC maps (_ui.midi_map) ---------------------------------------------------

const validMapping = m => object(m) && Number.isInteger(m.cc) && m.cc >= 0 && m.cc <= 127 &&
  (m.channel === undefined || (Number.isInteger(m.channel) && m.channel >= 0 && m.channel <= 15)) &&
  typeof m.node === 'string' && identifier.test(m.node) && typeof m.param === 'string' && identifier.test(m.param) &&
  finiteIn(m.min, 1e9) && finiteIn(m.max, 1e9);

/** Well-formed mappings with their index in _ui.midi_map. */
export function midiMappings(project) {
  const map = object(project) && object(project._ui) && Array.isArray(project._ui.midi_map) ? project._ui.midi_map : [];
  return map.map((m, index) => ({ ...m, index })).filter(validMapping);
}

/** Mappings a CC event drives: same CC, and the same channel unless the mapping takes any. */
export const matchMappings = (project, { cc, channel }) => midiMappings(project).filter(m => m.cc === cc && (m.channel === undefined || m.channel === channel));

/**
 * Default CC range for a control: a macro's knob range, two octaves around a
 * log value, else the control's range. A patched input under v2 (`patched`:
 * its knob is an offset added to the cable) maps over its knob bounds,
 * ±(max − min) centred on 0, so CC 64 is (nearly) "no offset".
 */
export function defaultMappingRange(type, name, value, sampleRate = 48000, patched = false) {
  if (type === 'constant' && name === 'value') return macroRange(value);
  const spec = parameterSpec(type, name, sampleRate);
  if (!spec) return { min: 0, max: 1 };
  if (patched) { const { min, max } = knobBounds(spec, true); return { min, max }; }
  if (spec.log) return value > 0 ? { min: Math.max(spec.min, value / 4), max: Math.min(spec.max, value * 4) } : { min: spec.min, max: spec.max };
  return spec.max - spec.min <= 1000 ? { min: spec.min, max: spec.max } : { min: -1, max: 1 };
}

/**
 * CC 0..127 → min..max (geometric for log controls with a positive range),
 * quantized and clamped to the control's knob bounds (`patched`: a v2
 * patched input, ±(max − min); see knobBounds).
 */
export function ccToValue(mapping, cc, spec, patched = false) {
  const t = Math.min(127, Math.max(0, cc)) / 127, { min, max } = mapping;
  let value = spec?.log && min > 0 && max > 0 ? min * (max / min) ** t : min + (max - min) * t;
  value = Number(value.toPrecision(6));
  if (spec) {
    if (spec.integer) value = Math.round(value);
    const bounds = knobBounds(spec, patched);
    value = Math.min(bounds.max, Math.max(bounds.min, value));
  }
  return value;
}

function editMap(project, edit) {
  requireProject(project);
  const candidate = structuredClone(project);
  if (candidate._ui != null && !object(candidate._ui)) throw Error('_ui must be an object.');
  candidate._ui ??= {};
  const map = Array.isArray(candidate._ui.midi_map) ? candidate._ui.midi_map : [];
  const next = edit(map);
  if (next.length > MAX_MIDI_MAPPINGS) throw Error(`At most ${MAX_MIDI_MAPPINGS} MIDI mappings.`);
  if (next.length) candidate._ui.midi_map = next; else delete candidate._ui.midi_map;
  return candidate;
}

/** Map a CC to node.param. Like the M8, a parameter has one mapping: learning again replaces it. */
export function learnMapping(project, mapping) {
  const entry = { cc: mapping?.cc, ...(mapping?.channel !== undefined ? { channel: mapping.channel } : {}), node: mapping?.node, param: mapping?.param, min: mapping?.min, max: mapping?.max };
  if (!validMapping(entry)) throw Error('A MIDI mapping needs CC 0-127, channel 0-15 or any, a node, a parameter and finite min/max.');
  return editMap(project, map => [...map.filter(m => !(object(m) && m.node === entry.node && m.param === entry.param)), entry]);
}

export function removeMapping(project, index) {
  return editMap(project, map => {
    if (!Number.isInteger(index) || index < 0 || index >= map.length) throw Error('That MIDI mapping no longer exists.');
    return map.filter((_, i) => i !== index);
  });
}

/** Change a mapping's min, max or channel (channel null = any). */
export function updateMapping(project, index, change) {
  return editMap(project, map => {
    if (!Number.isInteger(index) || !object(map[index])) throw Error('That MIDI mapping no longer exists.');
    const entry = { ...map[index], ...change };
    if (entry.channel === null) delete entry.channel;
    if (!validMapping(entry)) throw Error('MIDI mapping min/max must be finite in -1e9..1e9 and channel 1-16 or any.');
    return map.map((m, i) => i === index ? entry : m);
  });
}
