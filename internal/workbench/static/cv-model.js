// Knob + cable (Eurorack-style CV summing, score format v2, SPEC2 §A/§C):
// how a patchable input's knob is shown and edited, the summed value a module
// sees, and the live meters that show it. Pure: no DOM, no mutation of inputs.
import { MODULES, parameterSpec, connectionTrim, sums, patchedInputs, knobBounds, settlePatchedKnobs } from './rack-model.js';
import { laneValue, lanesOf, isAutomation } from './automation-model.js';
import { migrateProject } from './project-state.js';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const nodeList = project => object(project) && Array.isArray(project.nodes) ? project.nodes : [];
const connectionList = project => object(project) && Array.isArray(project.connections) ? project.connections : [];

export { sums, patchedInputs, knobBounds, settlePatchedKnobs };

/**
 * Dial position as a fraction: 0..1 for a unipolar knob (log-hinted controls
 * use log1p spacing, as the rack always has), −1..1 for a bipolar offset knob
 * (log-hinted ones with a signed log1p so small offsets stay reachable).
 */
export function knobFraction(spec, value, patched) {
  const bounds = knobBounds(spec, patched);
  if (!bounds) return 0;
  const v = clamp(finite(value) ? value : bounds.bipolar ? 0 : bounds.min, bounds.min, bounds.max);
  if (bounds.bipolar) {
    const span = Math.max(-bounds.min, bounds.max);
    if (!(span > 0)) return 0;
    return spec.log ? Math.sign(v) * Math.log1p(Math.abs(v)) / Math.log1p(span) : v / span;
  }
  const range = bounds.max - bounds.min;
  if (!(range > 0)) return 0;
  return spec.log ? Math.log1p(v - bounds.min) / Math.log1p(range) : (v - bounds.min) / range;
}

/** Dial angle in degrees: −135 (min) … 0 (top: centre of a bipolar knob) … 135 (max). */
export const knobAngle = (spec, value, patched) => {
  const f = knobFraction(spec, value, patched);
  return knobBounds(spec, patched)?.bipolar ? f * 135 : -135 + f * 270;
};

/**
 * One keyboard/drag increment of `units` steps. Log-hinted unipolar knobs move
 * proportionally (as before); bipolar offsets move linearly by a step that
 * grows with distance from 0 for log-hinted controls.
 */
export function knobStep(spec, value, units, patched) {
  const step = spec.step || (spec.integer ? 1 : .01);
  if (!patched && spec.log && !spec.integer) return (Math.max(0, value) + step) * Math.exp(units * .025) - step;
  if (patched && spec.log && !spec.integer) return value + units * Math.max(step, Math.abs(value) * .025);
  return value + units * step;
}

/** The value a module sees under v2: knob + (source × scale + offset), clamped to the control's range. */
export function summedValue(spec, knob, source, trim = { scale: 1, offset: 0 }) {
  const value = (finite(knob) ? knob : 0) + source * (finite(trim?.scale) ? trim.scale : 1) + (finite(trim?.offset) ? trim.offset : 0);
  return spec ? clamp(value, spec.min, spec.max) : value;
}

/** What the knob of node.port holds: {value, explicit}. Patched v2 inputs without a param are 0. */
export function knobValue(project, node, port) {
  const explicit = object(node?.params) && finite(node.params[port]);
  if (explicit) return { value: node.params[port], explicit: true };
  const patched = patchedInputs(project).has(`${node?.id}.${port}`);
  const fallback = MODULES[node?.type]?.inputs?.[port] ?? MODULES[node?.type]?.params?.[port];
  return { value: patched && sums(project) ? 0 : finite(fallback) ? fallback : 0, explicit: false };
}

/**
 * v1 → v2 in the browser, matching the Go migration (score.Migrate): one
 * implementation, migrateProject in project-state.js, which prepareProject
 * runs on every load path. Mutates `project`; returns whether it changed.
 */
export const migrateToV2 = migrateProject;

// ---------------------------------------------------------------------------
// Live meters for patched inputs: the summed value moving like an LED.

/**
 * Every patched module input with what feeds it: [{nodeIndex, node, port,
 * from: {node, port, type, index}, trim, knob, spec}]. Unknown modules and
 * unresolved cables are skipped.
 */
export function patchedSources(project) {
  const nodes = nodeList(project), byID = new Map();
  nodes.forEach((n, index) => { if (object(n) && typeof n.id === 'string' && !byID.has(n.id)) byID.set(n.id, { node: n, index }); });
  const result = [];
  for (const c of connectionList(project)) {
    if (!object(c) || typeof c.to !== 'string' || typeof c.from !== 'string') continue;
    const [toID, port] = c.to.split('.'), [fromID, fromPort] = c.from.split('.');
    const to = byID.get(toID), from = byID.get(fromID);
    if (!to || !from || !own(MODULES[to.node.type]?.inputs || {}, port)) continue;
    const spec = parameterSpec(to.node.type, port, project.sample_rate);
    result.push({ nodeIndex: to.index, node: toID, port, from: { node: fromID, port: fromPort, type: from.node.type, index: from.index }, trim: connectionTrim(c), knob: knobValue(project, to.node, port).value, spec });
  }
  return result;
}

/**
 * The source value at `beat` when the browser can compute it exactly without
 * the engine (automation lanes and constants), else null.
 */
export function localSourceValue(project, from, beat) {
  const node = nodeList(project)[from.index];
  if (isAutomation(node)) {
    const lane = lanesOf(node).find(l => l.id === from.port);
    return lane ? laneValue(lane, beat) : null;
  }
  if (node?.type === 'constant' && from.port === 'out') return object(node.params) && finite(node.params.value) ? node.params.value : 0;
  return null;
}

/** Summed value of a patched input at `beat`, when computable locally (v2 sums; v1 replaces). */
export function localInputValue(project, source, beat) {
  const value = localSourceValue(project, source.from, beat);
  if (value === null) return null;
  return summedValue(source.spec, sums(project) ? source.knob : 0, value, source.trim);
}

/**
 * Split visible patched inputs ([{node, port}]) into ones computed locally and
 * ones read from engine probes on the scope channels the oscilloscope is not
 * using (at most `free.length`, in the order given). Returns {local, probes}
 * where probes are [{channel, node, port, direction: 'input'}].
 */
export function planMeters(project, visible, freeChannels) {
  const sources = new Map(patchedSources(project).map(s => [`${s.node}.${s.port}`, s]));
  const local = [], probes = [], free = [...freeChannels], seen = new Set();
  for (const { node, port } of visible) {
    const key = `${node}.${port}`, source = sources.get(key);
    if (!source || seen.has(key)) continue;
    seen.add(key);
    if (localSourceValue(project, source.from, 0) !== null) local.push(source);
    else if (free.length) probes.push({ channel: free.shift(), node, port, direction: 'input', nodeIndex: source.nodeIndex });
  }
  return { local, probes };
}

/**
 * A small history of probe blocks for meters, read at the audible frame (the
 * engine reads ahead of what you hear). push() takes the transport's onProbe
 * payload; valueAt(channel, frame) returns the latest value at or before the
 * frame, or null.
 */
export function createMeterBuffer(limit = 24) {
  let blocks = [];
  return {
    push(block) {
      if (!block || !(block.data instanceof Float32Array) || !Array.isArray(block.channels) || !(block.frames > 0)) return;
      blocks.push(block);
      if (blocks.length > limit) blocks = blocks.slice(-limit);
    },
    reset() { blocks = []; },
    valueAt(channel, frame) {
      for (let i = blocks.length - 1; i >= 0; i--) {
        const b = blocks[i], c = b.channels.indexOf(channel);
        if (c < 0 || frame < b.position) continue;
        const offset = Math.min(b.frames - 1, Math.floor(frame - b.position));
        if (frame - b.position > b.frames * 4) return null; // Stale: playback has moved on.
        const value = b.data[offset * b.channels.length + c];
        return Number.isFinite(value) ? value : null;
      }
      return null;
    },
  };
}
