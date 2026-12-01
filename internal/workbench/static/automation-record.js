// Automation recording: control moves made while the transport plays become
// breakpoints in an automation lane. Pure functions and a small state machine;
// no DOM, so it runs under node --test. automation-record-ui.js wires it to
// the transport, the MIDI mapper and rack dials.
//
// A recording pass is a list of touches. A touch is one stretch of moves:
// {points: [{beat, value}], ...} in increasing song beats. Merging a touch
// into a lane replaces the lane's points over the touch's beat span and keeps
// the lane's own curve on both sides of it.

import { MAX_LANE_POINTS, parameterSpec } from './rack-model.js';
import { laneValue } from './automation-model.js';

export const MAX_DOCUMENT_POINTS = 16384; // internal/score/automation.go
// Width of the edge between a touch and the lane's own curve, in beats.
export const EDGE_BEATS = 1 / 960;
// A position this far (in beats) before the previous one is a loop wrap or
// seek (the shortest transport loop is 1/4 beat); smaller steps back are
// audible-clock jitter and are held at the latest position.
const WRAP_BEATS = 0.2;

const finite = Number.isFinite;
// Oscillators whose freq input is clamped after tune (dsp.Port.Late).
const LATE_FREQ = new Set(['sine', 'pulse', 'triangle', 'saw', 'wavetable']);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Lane values come from the lane editor's model, the one JS copy of the
// engine's curves (score.LaneSegment).
export const laneValueAt = laneValue;

/** Snap beats to a grid (0 = off); of several moves in one grid step the last wins. */
export function quantizePoints(points, grid) {
  if (!(grid > 0)) return points.map(p => ({ ...p }));
  const out = [];
  for (const p of points) {
    const beat = Math.max(0, Math.round(p.beat / grid) * grid);
    if (out.length && Math.abs(out.at(-1).beat - beat) < 1e-9) out[out.length - 1] = { ...p, beat };
    else out.push({ ...p, beat });
  }
  return out;
}

/**
 * Thin a touch. Linear: Ramer–Douglas–Peucker on the value error (vertical
 * distance from the straight segment), so a straight sweep needs 2 points.
 * Step: keep a point only when the value moved more than the tolerance from
 * the last kept one. The first and last points always stay.
 */
export function thinPoints(points, tolerance, curve = 'linear') {
  if (points.length <= 2) return points.slice();
  if (curve === 'step') {
    const out = [points[0]];
    for (let i = 1; i < points.length - 1; i++) if (Math.abs(points[i].value - out.at(-1).value) > tolerance) out.push(points[i]);
    out.push(points.at(-1));
    return out;
  }
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop();
    const a = points[i], b = points[j];
    let worst = -1, error = tolerance;
    for (let k = i + 1; k < j; k++) {
      const p = points[k], f = (p.beat - a.beat) / (b.beat - a.beat || 1);
      const e = Math.abs(p.value - (a.value + (b.value - a.value) * f));
      if (e > error) { error = e; worst = k; }
    }
    if (worst > 0) { keep[worst] = 1; stack.push([i, worst], [worst, j]); }
  }
  return points.filter((_, i) => keep[i]);
}

// A smooth/exp segment cut at an edge would change shape, so the part kept is
// sampled as 8 linear steps: the 7 points strictly between a and b.
function sampleSegment(lane, a, b) {
  const out = [];
  for (let i = 1; i < 8; i++) { const beat = a + (b - a) * i / 8; out.push({ beat, value: laneValueAt(lane, beat) }); }
  return out;
}

/**
 * Merge one touch into a lane; returns the new points array.
 * options: {curve: 'linear'|'step', quantize: beats or 0, tolerance: fraction
 * of the lane range (default 0.5 %), maxPoints}. Values are clamped to the
 * lane range. When the merged lane would exceed maxPoints the touch is thinned
 * harder (tolerance doubled) until it fits; if even 2 points do not fit it throws.
 */
export function mergeTouch(lane, touch, { curve = 'linear', quantize = 0, tolerance = .005, maxPoints = MAX_LANE_POINTS } = {}) {
  const min = Number(lane.min), max = Number(lane.max), range = max - min;
  const original = Array.isArray(lane.points) ? lane.points : [];
  let moves = (touch?.points || []).filter(p => finite(p.beat) && finite(p.value) && p.beat >= 0)
    .map(p => ({ beat: p.beat, value: clamp(p.value, min, max) }));
  moves = quantizePoints(moves, quantize);
  // Equal beats (moves within one engine read): the last wins.
  moves = moves.filter((p, i) => i === moves.length - 1 || moves[i + 1].beat > p.beat);
  if (!moves.length) return original.slice();
  const start = moves[0].beat, end = moves.at(-1).beat;
  const mark = p => curve === 'step' ? { ...p, curve: 'step' } : p;

  // The lane's own curve up to the touch, and back to it after (only when the
  // lane had points: an empty lane holds the last recorded value).
  const before = [], after = [];
  if (original.length) {
    const lead = start - EDGE_BEATS, trail = end + EDGE_BEATS;
    for (const p of original) if (p.beat < lead) before.push(p);
    for (const p of original) if (p.beat > trail) after.push(p);
    const curved = p => p?.curve === 'smooth' || p?.curve === 'exp';
    if (lead > 0) {
      // A curved segment cut short would change shape: sample it as lines.
      const prev = before.at(-1);
      if (curved(prev)) { before[before.length - 1] = { ...prev, curve: undefined }; before.push(...sampleSegment(lane, prev.beat, lead)); }
      before.push({ beat: lead, value: laneValueAt(lane, lead) });
    }
    // Back to the lane's own value just after the touch, continuing the
    // segment that was playing there to the next point.
    const held = original.filter(p => p.beat <= trail).at(-1), next = after[0];
    const back = { beat: trail, value: laneValueAt(lane, trail) };
    if (held?.curve === 'step') back.curve = 'step';
    after.unshift(back);
    if (next && curved(held)) after.splice(1, 0, ...sampleSegment(lane, trail, next.beat));
  }
  const clean = list => list.map(p => { const q = { beat: p.beat, value: clamp(p.value, min, max) }; if (p.curve && p.curve !== 'linear') q.curve = p.curve; return q; });
  let tol = Math.max(0, tolerance) * range;
  for (let round = 0; round < 64; round++) {
    const thinned = thinPoints(moves, tol, curve).map(mark);
    const merged = clean([...before, ...thinned, ...after]);
    if (merged.length <= maxPoints) return merged;
    if (thinned.length <= 2) break;
    tol = tol > 0 ? tol * 2 : range * 1e-4;
  }
  throw Error(`The lane would have more than ${maxPoints} points; remove some points first.`);
}

/** Points in a project outside one lane, for the document-wide limit. */
export function otherPoints(project, nodeID, laneID) {
  let total = 0;
  for (const node of project?.nodes || []) if (node?.type === 'automation') for (const lane of node.lanes || []) {
    if (!(node.id === nodeID && lane?.id === laneID)) total += Array.isArray(lane?.points) ? lane.points.length : 0;
  }
  return total;
}

/** The project with touches merged, in order, into node.lane (copied, not mutated). */
export function applyTouches(project, nodeID, laneID, touches, options = {}) {
  const nodeIndex = (project?.nodes || []).findIndex(n => n?.id === nodeID && n.type === 'automation');
  const node = project?.nodes?.[nodeIndex];
  const laneIndex = (node?.lanes || []).findIndex(l => l?.id === laneID);
  if (laneIndex < 0) throw Error(`Automation lane ${nodeID}.${laneID} is not in the project.`);
  const maxPoints = Math.min(MAX_LANE_POINTS, MAX_DOCUMENT_POINTS - otherPoints(project, nodeID, laneID));
  let lane = node.lanes[laneIndex];
  for (const touch of touches) lane = { ...lane, points: mergeTouch(lane, touch, { ...options, maxPoints }) };
  const lanes = node.lanes.slice(); lanes[laneIndex] = lane;
  const nodes = project.nodes.slice(); nodes[nodeIndex] = { ...node, lanes };
  return { ...project, nodes };
}

/** The project with node.lane held at one value (what the user is doing now), for a live preview. */
export function holdLane(project, nodeID, laneID, value) {
  const nodes = (project?.nodes || []).map(node => node?.id !== nodeID || node.type !== 'automation' ? node : {
    ...node, lanes: node.lanes.map(lane => lane?.id !== laneID ? lane : { ...lane, points: [{ beat: 0, value: clamp(value, lane.min, lane.max) }] }),
  });
  return { ...project, nodes };
}

/**
 * Every cable from an automation lane into a module input:
 * [{node, lane, target: {node, param}, scale, offset}] in connection order.
 */
export function laneLinks(project) {
  const nodes = new Map((project?.nodes || []).filter(n => n && typeof n.id === 'string').map(n => [n.id, n]));
  const links = [];
  for (const c of project?.connections || []) {
    const [fromNode, lane] = String(c?.from || '').split('.'), [toNode, param] = String(c?.to || '').split('.');
    const source = nodes.get(fromNode), target = nodes.get(toNode);
    if (source?.type !== 'automation' || !target || !source.lanes?.some(l => l?.id === lane)) continue;
    if (!parameterSpec(target.type, param, project.sample_rate)) continue;
    links.push({ node: fromNode, lane, target: { node: toNode, param }, scale: c.scale ?? 1, offset: c.offset ?? 0 });
  }
  return links;
}

/**
 * The lane value that makes the patched input hear `value`: undoes the cable
 * trim (and, for a version 2 document, the knob that the cable sums with).
 * Null when the cable's scale is 0 (no lane value can change the input).
 */
export function laneValueForInput(project, link, value) {
  if (!link.scale) return null;
  const node = project?.nodes?.find(n => n?.id === link.target.node);
  const knob = Number(project?.version) >= 2 ? Number(node?.params?.[link.target.param] ?? 0) || 0 : 0;
  return (value - knob - link.offset) / link.scale;
}

/**
 * What the patched dial shows for the input linked from a lane: its knob
 * part (the explicit param; else 0 in a version 2 document, where knob and
 * cable sum, or the default in version 1).
 */
export function knobValue(project, link) {
  const node = project?.nodes?.find(n => n?.id === link.target.node);
  const explicit = node?.params?.[link.target.param];
  if (typeof explicit === 'number') return explicit;
  return Number(project?.version) >= 2 ? 0 : parameterSpec(node?.type, link.target.param, project?.sample_rate)?.default ?? 0;
}

/**
 * The value the input hears for a lane value: lane × scale + offset, plus the
 * knob in a version 2 document, clamped to the input's range (the inverse of
 * laneValueForInput).
 */
export function inputValueForLane(project, link, laneValue) {
  const node = project?.nodes?.find(n => n?.id === link.target.node);
  const knob = Number(project?.version) >= 2 ? knobValue(project, link) : 0;
  const value = knob + laneValue * link.scale + link.offset;
  // An oscillator's freq is combined with tune before the module clamps it
  // (a Late port in internal/dsp), so the summed value is not clamped here.
  if (LATE_FREQ.has(node?.type) && link.target.param === 'freq') return value;
  const spec = parameterSpec(node?.type, link.target.param, project?.sample_rate);
  return spec ? clamp(value, spec.min, spec.max) : value;
}

/** What the input hears from its lane at `beat` in `project` (what its LED shows). */
export function heardValue(project, link, beat) {
  const lane = project?.nodes?.find(n => n?.id === link.node)?.lanes?.find(l => l?.id === link.lane);
  return inputValueForLane(project, link, laneValueAt(lane, beat));
}

/**
 * The state machine of one recording pass. mode 'touch' writes while the
 * control moves (release() ends the touch and the lane's own curve resumes);
 * 'latch' keeps writing the last value until stop(). tick(beat) follows the
 * transport between moves. A jump back (loop wrap, seek), or a jump forward
 * that is a seek, closes the touch and, when still held or latched, starts a
 * new one at the new position, so beats that were never played keep their
 * points. A forward jump counts as a seek after expectSeek() (the transport
 * reported one) when it exceeds `nearBeats`; otherwise only beyond
 * `seekBeats`, a fallback far larger than any audible-clock catch-up.
 */
export function createLaneRecorder({ mode = 'touch', seekBeats = 4, nearBeats = .25 } = {}) {
  let touch = null, held = false, last = null, value = null, moved = null, expecting = false;
  const touches = [];
  const close = (end = last) => {
    if (touch && end !== null && touch.points.at(-1).beat < end) touch.points.push({ beat: end, value });
    if (touch) touches.push(touch);
    touch = null;
  };
  const begin = beat => { touch = { points: [{ beat, value }] }; };
  function follow(beat) {
    const forward = last !== null && beat > last + (expecting ? nearBeats : seekBeats);
    if (last !== null && (beat < last - WRAP_BEATS || forward)) {
      expecting = false;
      const keep = touch && (held || mode === 'latch');
      close();
      last = beat;
      if (keep) { begin(beat); moved = beat; }
      return;
    }
    if (last === null || beat > last) last = beat;
  }
  return {
    get active() { return !!touch; },
    /** The transport reported a seek (true), or it has settled (false). */
    expectSeek(on = true) { expecting = !!on; },
    /** The value being written (held or latched), or null. */
    get value() { return touch ? value : null; },
    get count() { return touches.length + (touch ? 1 : 0); },
    /** A control move to `v` heard at song beat `beat`. */
    move(beat, v) {
      if (!finite(beat) || !finite(v)) return;
      follow(beat);
      value = v; held = true; moved = last;
      if (!touch) begin(last);
      else touch.points.push({ beat: last, value });
    },
    tick(beat) { if (finite(beat)) follow(beat); },
    /** The control was let go (drag end, CC idle). Touch mode ends the touch at `beat` (default: the last move). */
    release(beat) {
      held = false;
      if (mode !== 'touch' || !touch) return;
      close(finite(beat) ? Math.max(beat, moved) : moved);
    },
    /** Drop the touch being written (an Escape-cancelled drag); closed touches stay. */
    cancel() { touch = null; held = false; },
    /** The pass ends (transport stopped): every touch, closed at the last position heard. */
    stop(beat) {
      if (finite(beat) && last !== null && beat > last) last = beat;
      close(); held = false;
      return touches.splice(0);
    },
    /** Closed touches so far (for previews), without ending the pass. */
    closed: () => touches.slice(),
  };
}
