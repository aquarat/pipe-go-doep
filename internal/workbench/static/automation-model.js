// Automation lanes (score format v2 `automation` nodes, SPEC2 §B): lane maths,
// point editing, lane edits and "Automate this knob". Pure: no DOM, and no
// function mutates its arguments. Project edits return candidates or throw.
import { MODULES, parameterSpec, macroRange, rebaseKnobs } from './rack-model.js';

export const CURVES = ['linear', 'step', 'smooth', 'exp'];
export const MAX_LANES = 8, MAX_LANE_POINTS = 4096, MAX_DOC_POINTS = 16384, MAX_LANE_VALUE = 1e6, MAX_POINT_BEAT = 1e6;
export const AUTOMATION_TYPE = 'automation';
const identifier = /^[A-Za-z_][A-Za-z0-9_-]{0,63}(?![\s\S])/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const nodeList = project => object(project) && Array.isArray(project.nodes) ? project.nodes : [];
const connectionList = project => object(project) && Array.isArray(project.connections) ? project.connections : [];

// ---------------------------------------------------------------------------
// Lane maths. The value before the first point is the first point's value,
// after the last the last value; a lane without points sits at `min`. A
// point's `curve` shapes the segment from it to the next point.

export const pointsOf = lane => object(lane) && Array.isArray(lane.points) ? lane.points.filter(p => object(p) && finite(p.beat) && finite(p.value)) : [];

/** Value of one segment a → b at `beat` (a.beat <= beat < b.beat). */
export function segmentValue(a, b, beat) {
  const span = b.beat - a.beat;
  const t = span > 0 ? clamp((beat - a.beat) / span, 0, 1) : 0;
  switch (a.curve) {
    case 'step': return a.value;
    case 'smooth': return a.value + (b.value - a.value) * (1 - Math.cos(Math.PI * t)) / 2;
    // Log domain, as score.LaneSegment: b/a overflows for extreme valid values.
    case 'exp': if (a.value > 0 && b.value > 0) return t === 0 ? a.value : Math.exp(Math.log(a.value) + t * (Math.log(b.value) - Math.log(a.value))); break;
  }
  return a.value + (b.value - a.value) * t;
}

/** Index of the last point at or before `beat` (-1 before the first point). */
export function segmentIndex(points, beat) {
  let low = 0, high = points.length;
  while (low < high) { const mid = (low + high) >>> 1; if (points[mid].beat <= beat) low = mid + 1; else high = mid; }
  return low - 1;
}

export function laneValue(lane, beat) {
  const points = pointsOf(lane);
  if (!points.length) return finite(lane?.min) ? lane.min : 0;
  const i = segmentIndex(points, beat);
  if (i < 0) return points[0].value;
  if (i >= points.length - 1) return points[points.length - 1].value;
  return segmentValue(points[i], points[i + 1], beat);
}

/**
 * Polyline for drawing beats from..to: [[beat, value]], exact at points and
 * steps (a step draws as a vertical jump), sampled every `resolution` beats
 * inside curved segments.
 */
export function laneSamples(lane, from, to, resolution = 0.25) {
  const points = pointsOf(lane), out = [];
  if (!(to > from)) return out;
  if (!points.length) return [[from, laneValue(lane, from)], [to, laneValue(lane, to)]];
  const start = Math.max(0, segmentIndex(points, from));
  out.push([from, laneValue(lane, from)]);
  for (let i = start; i < points.length; i++) {
    const p = points[i], next = points[i + 1];
    if (p.beat >= to) break;
    if (p.beat > from) {
      // Arriving at a point after a step: hold the previous value, then jump.
      if (i > 0 && points[i - 1].curve === 'step') out.push([p.beat, points[i - 1].value]);
      out.push([p.beat, p.value]);
    }
    if (next && (p.curve === 'smooth' || (p.curve === 'exp' && p.value > 0 && next.value > 0))) {
      const step = Math.max(resolution, (next.beat - p.beat) / 256);
      for (let b = Math.max(from, p.beat) + step; b < Math.min(to, next.beat); b += step) out.push([b, segmentValue(p, next, b)]);
    }
  }
  const last = laneValue(lane, to), held = segmentIndex(points, to);
  if (held >= 0 && held < points.length - 1 && points[held].curve === 'step' && points[held].beat < to) out.push([to, points[held].value]);
  else out.push([to, last]);
  return out;
}

// ---------------------------------------------------------------------------
// Point editing on arrays of {beat, value, curve?}. Every function returns a
// new array (and the indices it touched) and keeps beats strictly increasing.

/** Smallest beat gap kept between neighbours when points are dragged together. */
export const MIN_GAP = 1 / 1024;

const clean = (point, min, max) => {
  const next = { beat: clamp(point.beat, 0, MAX_POINT_BEAT), value: clamp(point.value, min, max) };
  if (point.curve && point.curve !== 'linear' && CURVES.includes(point.curve)) next.curve = point.curve;
  return next;
};

/** Round to a beat grid (grid <= 0: no snapping). */
export function snapBeat(beat, grid) {
  if (!(grid > 0)) return clamp(beat, 0, MAX_POINT_BEAT);
  return clamp(Math.round(beat / grid) * grid, 0, MAX_POINT_BEAT);
}

/** Add (or, at an existing beat, replace the value of) a point. */
export function insertPoint(points, point, { min = -Infinity, max = Infinity } = {}) {
  if (!finite(point?.beat) || !finite(point?.value) || point.beat < 0) throw Error('A point needs a beat >= 0 and a finite value.');
  const next = clean(point, min, max), list = points.map(p => ({ ...p }));
  const i = segmentIndex(list, next.beat);
  if (i >= 0 && list[i].beat === next.beat) {
    list[i] = { ...list[i], value: next.value, ...(point.curve !== undefined ? { curve: next.curve } : {}) };
    if (!next.curve && point.curve !== undefined) delete list[i].curve;
    return { points: list, index: i };
  }
  if (list.length >= MAX_LANE_POINTS) throw Error(`A lane holds at most ${MAX_LANE_POINTS} points.`);
  // A new point inside a segment inherits that segment's curve on both halves.
  if (!next.curve && point.curve === undefined && i >= 0 && list[i].curve && i < list.length - 1) next.curve = list[i].curve;
  list.splice(i + 1, 0, next);
  return { points: list, index: i + 1 };
}

export function deletePoints(points, indices) {
  const drop = new Set(indices);
  return points.filter((_, i) => !drop.has(i)).map(p => ({ ...p }));
}

/** Set the curve of the segments starting at `indices` ('linear' removes the key). */
export function setCurve(points, indices, curve) {
  if (!CURVES.includes(curve)) throw Error(`Curve must be one of ${CURVES.join(', ')}.`);
  const set = new Set(indices);
  return points.map((p, i) => {
    if (!set.has(i)) return { ...p };
    const next = { ...p };
    if (curve === 'linear') delete next.curve; else next.curve = curve;
    return next;
  });
}

/**
 * The beat delta a selection may move: selected points never pass their
 * unselected neighbours (they stop MIN_GAP short) and never go below beat 0.
 */
export function beatDeltaLimits(points, indices) {
  const set = new Set(indices);
  let low = -Infinity, high = Infinity;
  for (let i = 0; i < points.length; i++) {
    if (!set.has(i)) continue;
    const prev = i > 0 && !set.has(i - 1) ? points[i - 1].beat + MIN_GAP : (i === 0 ? 0 : -Infinity);
    const next = i < points.length - 1 && !set.has(i + 1) ? points[i + 1].beat - MIN_GAP : Infinity;
    low = Math.max(low, prev - points[i].beat, -points[i].beat);
    high = Math.min(high, next - points[i].beat);
  }
  return { low: Math.min(low, 0), high: Math.max(high, 0) };
}

/**
 * Move the selected points by dBeat/dValue. With `grid`, the anchor point
 * (default: the first selected) lands on the grid and the others keep their
 * offsets. Values clamp to min..max per point.
 */
export function movePoints(points, indices, { dBeat = 0, dValue = 0, grid = 0, anchor, min = -Infinity, max = Infinity } = {}) {
  const selected = [...new Set(indices)].filter(i => i >= 0 && i < points.length).sort((a, b) => a - b);
  if (!selected.length) return { points: points.map(p => ({ ...p })), indices: [] };
  const lead = points[selected.includes(anchor) ? anchor : selected[0]];
  let delta = grid > 0 ? snapBeat(lead.beat + dBeat, grid) - lead.beat : dBeat;
  const { low, high } = beatDeltaLimits(points, selected);
  delta = clamp(delta, low, high);
  const set = new Set(selected);
  const moved = points.map((p, i) => set.has(i) ? { ...p, beat: Math.max(0, p.beat + delta), value: clamp(p.value + dValue, min, max) } : { ...p });
  return { points: moved, indices: selected, dBeat: delta };
}

/** Indices of points inside a beat/value rectangle (either corner order). */
export function pointsInBox(points, { beat0, beat1, value0, value1 }) {
  const [b0, b1] = [Math.min(beat0, beat1), Math.max(beat0, beat1)], [v0, v1] = [Math.min(value0, value1), Math.max(value0, value1)];
  const result = [];
  points.forEach((p, i) => { if (p.beat >= b0 && p.beat <= b1 && p.value >= v0 && p.value <= v1) result.push(i); });
  return result;
}

/**
 * Clipboard of selected points, beats relative to the first. `fraction`
 * keeps each value's position in the source range so a paste into a lane
 * with another range lands in the same place.
 */
export function copyPoints(points, indices, { min = 0, max = 1 } = {}) {
  const selected = [...new Set(indices)].filter(i => points[i]).sort((a, b) => a - b);
  if (!selected.length) return null;
  const first = points[selected[0]].beat, span = max - min;
  return {
    min, max, span: points[selected.at(-1)].beat - first,
    points: selected.map(i => ({ beat: points[i].beat - first, value: points[i].value, fraction: span > 0 ? (points[i].value - min) / span : 0, ...(points[i].curve ? { curve: points[i].curve } : {}) })),
  };
}

/** Paste a clipboard at `beat`, replacing points already in the pasted span. */
export function pastePoints(points, clip, beat, { min = 0, max = 1 } = {}) {
  if (!clip?.points?.length) return { points: points.map(p => ({ ...p })), indices: [] };
  const start = Math.max(0, beat), end = start + clip.span, sameRange = clip.min === min && clip.max === max;
  const kept = points.filter(p => p.beat < start || p.beat > end).map(p => ({ ...p }));
  if (kept.length + clip.points.length > MAX_LANE_POINTS) throw Error(`A lane holds at most ${MAX_LANE_POINTS} points.`);
  const pasted = clip.points.map(p => clean({ beat: start + p.beat, value: sameRange ? p.value : min + p.fraction * (max - min), curve: p.curve }, min, max));
  const list = [...kept, ...pasted].sort((a, b) => a.beat - b.beat);
  const beats = new Set(pasted.map(p => p.beat));
  return { points: list, indices: list.map((p, i) => beats.has(p.beat) ? i : -1).filter(i => i >= 0) };
}

/** Problems with a lane's points as Go would see them, or ''. */
export function laneProblem(lane) {
  if (!object(lane)) return 'A lane must be an object.';
  if (!identifier.test(lane.id || '')) return 'Lane ids are identifiers: a letter or _, then letters, digits, _ or -, at most 64.';
  if (!finite(lane.min) || !finite(lane.max) || !(lane.min < lane.max) || Math.abs(lane.min) > MAX_LANE_VALUE || Math.abs(lane.max) > MAX_LANE_VALUE) return `Lane ${lane.id}: min and max must be finite, min < max, within ±1e6.`;
  const points = Array.isArray(lane.points) ? lane.points : [];
  if (points.length > MAX_LANE_POINTS) return `Lane ${lane.id}: at most ${MAX_LANE_POINTS} points.`;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!object(p) || !finite(p.beat) || p.beat < 0 || p.beat > MAX_POINT_BEAT || !finite(p.value)) return `Lane ${lane.id}: point ${i + 1} needs a beat in 0..1e6 and a value.`;
    if (i && !(p.beat > points[i - 1].beat)) return `Lane ${lane.id}: points must be in strictly increasing beat order.`;
    if (p.value < lane.min || p.value > lane.max) return `Lane ${lane.id}: point ${i + 1} is outside min..max.`;
    if (p.curve !== undefined && !CURVES.includes(p.curve)) return `Lane ${lane.id}: unknown curve ${p.curve}.`;
  }
  return '';
}

// ---------------------------------------------------------------------------
// Automation nodes in a project.

export const isAutomation = node => object(node) && node.type === AUTOMATION_TYPE;
export const lanesOf = node => object(node) && Array.isArray(node.lanes) ? node.lanes.filter(object) : [];
/** Output ports of an automation node: one per lane, named by lane id. */
export const automationOutputs = node => lanesOf(node).map(lane => lane.id).filter(id => typeof id === 'string' && identifier.test(id));

/** [{index, id, lanes}] for every automation node. */
export function automationNodes(project) {
  return nodeList(project).map((node, index) => ({ node, index })).filter(({ node }) => isAutomation(node))
    .map(({ node, index }) => ({ index, id: node.id, lanes: lanesOf(node) }));
}

/** Inputs a lane's output is cabled to: [{connectionIndex, to, node, port}]. */
export function laneTargets(project, nodeID, laneID) {
  const result = [];
  connectionList(project).forEach((c, connectionIndex) => {
    if (!object(c) || c.from !== `${nodeID}.${laneID}` || typeof c.to !== 'string') return;
    const [node, port] = c.to.split('.');
    result.push({ connectionIndex, to: c.to, node, port });
  });
  return result;
}

export function totalPoints(project) {
  return automationNodes(project).reduce((sum, n) => sum + n.lanes.reduce((s, lane) => s + pointsOf(lane).length, 0), 0);
}

function requireProject(project) { if (!object(project)) throw Error('A project must be a JSON object.'); }
function nodeAt(candidate, nodeIndex) {
  const node = nodeList(candidate)[nodeIndex];
  if (!isAutomation(node)) throw Error('That automation module no longer exists.');
  if (!Array.isArray(node.lanes)) node.lanes = [];
  return node;
}
function laneAt(node, laneIndex) {
  const lane = node.lanes[laneIndex];
  if (!object(lane)) throw Error('That automation lane no longer exists.');
  return lane;
}
function freshID(taken, base) {
  const stem = (base.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^([^A-Za-z_])/, '_$1') || 'lane').slice(0, 58);
  if (!taken.has(stem)) return stem;
  for (let n = 2; ; n++) if (!taken.has(`${stem}_${n}`)) return `${stem}_${n}`;
}
function checkDocPoints(candidate) {
  if (totalPoints(candidate) > MAX_DOC_POINTS) throw Error(`A document holds at most ${MAX_DOC_POINTS} automation points.`);
}

/**
 * Replace one lane's points with `edit(points, lane)`, which returns an array
 * or {points}. Values are clamped to the lane range and the result is checked.
 */
export function editLanePoints(project, nodeIndex, laneIndex, edit) {
  requireProject(project);
  const candidate = structuredClone(project), lane = laneAt(nodeAt(candidate, nodeIndex), laneIndex);
  const result = edit(pointsOf(lane).map(p => ({ ...p })), lane);
  lane.points = (Array.isArray(result) ? result : result.points).map(p => clean(p, lane.min, lane.max));
  const problem = laneProblem(lane);
  if (problem) throw Error(problem);
  checkDocPoints(candidate);
  return candidate;
}

/** Add a new automation node (id `automation`, then `automation_2`…). */
export function addAutomationNode(project, { id } = {}) {
  requireProject(project);
  const candidate = structuredClone(project);
  candidate.nodes = nodeList(candidate);
  const taken = new Set(candidate.nodes.map(n => object(n) ? n.id : ''));
  const nodeID = id && !taken.has(id) ? id : freshID(taken, 'automation');
  candidate.nodes.push({ id: nodeID, type: AUTOMATION_TYPE, lanes: [] });
  return { project: candidate, index: candidate.nodes.length - 1, id: nodeID };
}

export function addLane(project, nodeIndex, { id = 'lane', min = 0, max = 1, points = [] } = {}) {
  requireProject(project);
  const candidate = structuredClone(project), node = nodeAt(candidate, nodeIndex);
  if (node.lanes.length >= MAX_LANES) throw Error(`An automation module has at most ${MAX_LANES} lanes; add another automation module.`);
  const laneID = freshID(new Set(node.lanes.map(l => object(l) ? l.id : '')), id);
  const lane = { id: laneID, min, max, points: points.map(p => clean(p, min, max)) };
  const problem = laneProblem(lane);
  if (problem) throw Error(problem);
  node.lanes.push(lane);
  checkDocPoints(candidate);
  return { project: candidate, laneIndex: node.lanes.length - 1, id: laneID };
}

const renameRef = (ref, from, to) => ref === from ? to : ref;

/** Rename a lane; its cables, output routes and scope probes follow. */
export function renameLane(project, nodeIndex, laneIndex, id) {
  requireProject(project);
  const candidate = structuredClone(project), node = nodeAt(candidate, nodeIndex), lane = laneAt(node, laneIndex);
  if (typeof id !== 'string' || !identifier.test(id)) throw Error('Lane ids are identifiers: a letter or _, then letters, digits, _ or -, at most 64.');
  if (id === lane.id) return candidate;
  if (node.lanes.some((l, i) => i !== laneIndex && object(l) && l.id === id)) throw Error(`${node.id} already has a lane ${id}.`);
  const from = `${node.id}.${lane.id}`, to = `${node.id}.${id}`;
  for (const c of connectionList(candidate)) if (object(c)) c.from = renameRef(c.from, from, to);
  if (object(candidate.output)) for (const ch of ['left', 'right']) if (own(candidate.output, ch)) candidate.output[ch] = renameRef(candidate.output[ch], from, to);
  const probes = object(candidate._ui) && object(candidate._ui.scope) && object(candidate._ui.scope.inputs) ? candidate._ui.scope.inputs : {};
  for (const ref of Object.values(probes)) if (object(ref) && ref.node === node.id && ref.port === lane.id && ref.direction === 'output') ref.port = id;
  lane.id = id;
  return candidate;
}

/** Remove a lane and the cables it feeds (refused while it feeds the stereo output). */
export function removeLane(project, nodeIndex, laneIndex) {
  requireProject(project);
  const candidate = structuredClone(project), node = nodeAt(candidate, nodeIndex), lane = laneAt(node, laneIndex);
  const ref = `${node.id}.${lane.id}`;
  if (node.lanes.length <= 1) throw Error(`${node.id} needs at least one lane; remove the module instead.`);
  if (object(candidate.output) && [candidate.output.left, candidate.output.right].includes(ref)) throw Error(`${ref} feeds the stereo output; route the output elsewhere first.`);
  const before = connectionList(candidate).length;
  if (Array.isArray(candidate.connections)) candidate.connections = candidate.connections.filter(c => !(object(c) && c.from === ref));
  node.lanes.splice(laneIndex, 1);
  // Scope probes on the lane go with it (a renamed lane's probes follow it).
  const probes = object(candidate._ui) && object(candidate._ui.scope) && object(candidate._ui.scope.inputs) ? candidate._ui.scope.inputs : {};
  for (const [channel, p] of Object.entries(probes)) if (object(p) && p.node === node.id && p.port === lane.id && p.direction === 'output') delete probes[channel];
  return { project: rebaseKnobs(project, candidate), cables: before - connectionList(candidate).length };
}

/** Change a lane's range; points outside it are clamped into it. */
export function setLaneRange(project, nodeIndex, laneIndex, { min, max }) {
  requireProject(project);
  const candidate = structuredClone(project), lane = laneAt(nodeAt(candidate, nodeIndex), laneIndex);
  lane.min = min; lane.max = max;
  if (!(finite(min) && finite(max) && min < max)) throw Error('Lane min must be below max, both finite.');
  lane.points = pointsOf(lane).map(p => clean(p, min, max));
  const problem = laneProblem(lane);
  if (problem) throw Error(problem);
  return candidate;
}

// ---------------------------------------------------------------------------
// "Automate this knob".

/** Why a control cannot take an automation cable, or '' when it can. */
export function automateProblem(project, nodeIndex, name) {
  const node = nodeList(project)[nodeIndex];
  if (!object(node)) return 'That module no longer exists.';
  const spec = MODULES[node.type];
  if (!spec) return `${node.id} is not a known module type.`;
  if (own(spec.inputs, name)) return '';
  if (spec.params && own(spec.params, name)) return `${node.id}.${name} is a static setting chosen when the module is built (a switch, not a voltage), so it has no input jack and cannot be automated.`;
  return `${node.id} has no control called ${name}.`;
}

/** The cable into node.port, if any: {index, from}. */
export function inputCable(project, nodeID, port) {
  const index = connectionList(project).findIndex(c => object(c) && c.to === `${nodeID}.${port}`);
  return index < 0 ? null : { index, from: project.connections[index].from };
}

/**
 * A lane range for a control: its constructor range, except for unbounded
 * controls (±1e6, e.g. constant values and offsets) which get a span holding
 * the current value.
 */
export function laneRangeFor(type, name, value, sampleRate = 48000) {
  const spec = parameterSpec(type, name, sampleRate);
  if (!spec) return { min: 0, max: 1 };
  if (spec.max - spec.min <= 2e5) return { min: spec.min, max: spec.max };
  const range = macroRange(value);
  return range.min === 0 && range.max === 1 ? { min: -1, max: 1 } : value < 0 ? { min: range.min, max: -range.min } : { min: -range.max, max: range.max };
}

/**
 * Add a lane for node.name to the nearest automation module (one already
 * feeding that module, else the first with room) or a new one, cable the lane
 * to the input, give the lane the control's range and a first point at beat 0
 * holding the knob's current value. The knob part is removed (0 under v2
 * summing), so the lane value is the absolute value the module sees.
 */
export function automateKnob(project, nodeIndex, name) {
  requireProject(project);
  const why = automateProblem(project, nodeIndex, name);
  if (why) throw Error(why);
  const target = project.nodes[nodeIndex], cable = inputCable(project, target.id, name);
  if (cable) throw Error(`${target.id}.${name} already has a cable from ${cable.from}; remove it first (an input takes one cable).`);
  const explicit = object(target.params) && finite(target.params[name]);
  const value = explicit ? target.params[name] : MODULES[target.type].inputs[name];
  const range = laneRangeFor(target.type, name, value, project.sample_rate);
  range.min = Math.min(range.min, value); range.max = Math.max(range.max, value);
  const autos = automationNodes(project).filter(n => n.lanes.length < MAX_LANES);
  const feeding = autos.find(n => connectionList(project).some(c => object(c) && typeof c.from === 'string' && c.from.startsWith(`${n.id}.`) && typeof c.to === 'string' && c.to.startsWith(`${target.id}.`)));
  let candidate = project, autoIndex = (feeding || autos[0])?.index, created = false;
  if (autoIndex === undefined) { const added = addAutomationNode(project); candidate = added.project; autoIndex = added.index; created = true; }
  const lane = addLane(candidate, autoIndex, { id: `${target.id}_${name}`, ...range, points: [{ beat: 0, value }] });
  candidate = lane.project;
  const auto = candidate.nodes[autoIndex], node = candidate.nodes[nodeIndex];
  candidate.connections = connectionList(candidate);
  candidate.connections.push({ from: `${auto.id}.${lane.id}`, to: `${node.id}.${name}` });
  if (object(node.params)) delete node.params[name];
  rebaseKnobs(project, candidate);
  return { project: candidate, nodeIndex: autoIndex, node: auto.id, laneIndex: lane.laneIndex, lane: lane.id, created };
}
