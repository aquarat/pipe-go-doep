import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COLUMNS, orderPattern, orderTranspose, orderEntry, parseNote, parseNumber, formatNumber, parseFx, formatFx,
  setCell, clearCells, insertSteps, deleteSteps, copyCells, pasteCells, interpolate, fill, randomise, transpose,
  nudge, newPattern, clonePattern, deletePattern, orderInsert, orderRemove, orderMove, orderSet, uniquePatternName,
} from './score-edit.js';

const base = () => ({
  bpm: 120, beats: 8,
  tracks: [{ id: 'lead', transpose: 0, patterns: {
    a: [{ note: 'C4', beats: 0.5 }, { note: '.', beats: 0.5 }, { note: 'E4', beats: 0.5, velocity: 0.2 }, { note: 'G4', beats: 0.5, gate: 0.5, velocity: 0.8, fx: { slide: 0.25 } }],
    b: [{ note: 'A3', beats: 1 }],
  }, order: ['a', { pattern: 'b', transpose: 5 }] }],
});
const ref = { track: 0, pattern: 'a' };
const col = name => COLUMNS.indexOf(name);
const steps = (project, name = 'a') => project.tracks[0].patterns[name];

test('order entries read both forms and write a plain string when transpose is 0', () => {
  assert.equal(orderPattern('a'), 'a'); assert.equal(orderTranspose('a'), 0);
  assert.equal(orderPattern({ pattern: 'b', transpose: 5 }), 'b'); assert.equal(orderTranspose({ pattern: 'b', transpose: 5 }), 5);
  assert.equal(orderPattern(null), null); assert.equal(orderTranspose({ pattern: 'b' }), 0);
  assert.equal(orderEntry('a', 0), 'a'); assert.deepEqual(orderEntry('a', -3), { pattern: 'a', transpose: -3 });
});

test('note, number and effect text parse and format', () => {
  assert.equal(parseNote('c#4'), 'C#4'); assert.equal(parseNote('bb2'), 'Bb2'); assert.equal(parseNote('---'), '.'); assert.equal(parseNote('.'), '.');
  assert.throws(() => parseNote('H4'), /not a note/); assert.throws(() => parseNote('G#9'), /MIDI/);
  assert.equal(parseNumber('velocity', '.8'), 0.8); assert.equal(parseNumber('gate', '50%'), 0.5);
  assert.equal(parseNumber('velocity', ''), undefined); assert.throws(() => parseNumber('beats', ''), /Beats/);
  assert.throws(() => parseNumber('velocity', '1.2'), /between 0 and 1/); assert.throws(() => parseNumber('beats', '0'), /above 0/);
  assert.equal(formatNumber(0.25), '.25'); assert.equal(formatNumber(1.5), '1.5'); assert.equal(formatNumber(-0.5), '-.5');
  const fx = parseFx('arp 0 4 7 · slide .25, retrig 3; vib .5');
  assert.deepEqual(fx, { arp: [0, 4, 7], slide: 0.25, retrigger: 3, vibrato_depth: 0.5 });
  assert.equal(formatFx(fx), 'arp 0 4 7 · slide .25 · vibrato_depth .5 · retrigger 3');
  assert.deepEqual(parseFx(formatFx(fx)), fx);
  assert.equal(parseFx('  '), undefined); assert.equal(formatFx(undefined), '');
  assert.deepEqual(parseFx('arp -12'), { arp: [-12] });
  assert.throws(() => parseFx('wobble 3'), /Unknown effect/);
  assert.throws(() => parseFx('.25'), /name the effect first/);
  assert.throws(() => parseFx('slide'), /one value/);
  assert.throws(() => parseFx('arp 1 2 3 4 5 6 7 8 9'), /1–8/);
  assert.throws(() => parseFx('retrigger 1.5'), /integer/);
  assert.throws(() => parseFx('cut 0'), /above 0/);
  assert.throws(() => parseFx('every 2 every_offset 2'), /less than every/);
  assert.throws(() => parseFx('slide 1 slide 2'), /twice/);
});

test('edits return a new project and leave the input untouched', () => {
  const project = base(), before = structuredClone(project);
  const next = setCell(project, ref, 1, 'note', 'D4');
  assert.deepEqual(project, before);
  assert.equal(steps(next)[1].note, 'D4');
  assert.equal(steps(setCell(project, ref, 2, 'velocity', undefined))[2].velocity, undefined);
  assert.deepEqual(steps(setCell(project, ref, 0, 'fx', { arp: [0, 7] }))[0].fx, { arp: [0, 7] });
  assert.equal('fx' in steps(setCell(project, ref, 3, 'fx', undefined))[3], false);
  assert.throws(() => setCell(project, { track: 0, pattern: 'zz' }, 0, 'note', 'C4'), /no longer/);
});

test('clear, insert and delete steps', () => {
  const project = base();
  const cleared = steps(clearCells(project, ref, { r0: 2, r1: 3, c0: 0, c1: 4 }));
  assert.deepEqual(cleared.slice(2), [{ note: '.', beats: 0.5 }, { note: '.', beats: 0.5 }]);
  const inserted = steps(insertSteps(project, ref, 1, 2));
  assert.equal(inserted.length, 6); assert.deepEqual(inserted[1], { note: '.', beats: 0.5 }); assert.equal(inserted[3].note, '.');
  assert.equal(steps(insertSteps(project, ref, 99)).length, 5);
  assert.deepEqual(steps(deleteSteps(project, ref, 3, 1)).map(s => s.note), ['C4']);
  assert.throws(() => deleteSteps(project, ref, 0, 3), /at least one step/);
});

test('copy, cut and paste keep columns and extend the pattern', () => {
  const project = base();
  const clip = copyCells(project, ref, { r0: 2, r1: 3, c0: col('velocity'), c1: col('gate') });
  assert.deepEqual(clip, { columns: ['velocity', 'gate'], rows: [{ velocity: 0.2, gate: null }, { velocity: 0.8, gate: 0.5 }] });
  const { project: pasted, selection } = pasteCells(project, ref, 0, clip);
  assert.deepEqual(steps(pasted).slice(0, 2), [{ note: 'C4', beats: 0.5, velocity: 0.2 }, { note: '.', beats: 0.5, velocity: 0.8, gate: 0.5 }]);
  assert.deepEqual(selection, { r0: 0, r1: 1, c0: 2, c1: 3 });
  const whole = copyCells(project, ref, { r0: 0, r1: 3, c0: 0, c1: 4 });
  const extended = pasteCells(project, ref, 2, whole).project;
  assert.deepEqual(steps(extended).map(s => s.note), ['C4', '.', 'C4', '.', 'E4', 'G4']);
  assert.deepEqual(steps(extended)[5].fx, { slide: 0.25 });
  const inserted = pasteCells(project, ref, 1, copyCells(project, ref, { r0: 0, r1: 0, c0: 0, c1: 4 }), { insert: true }).project;
  assert.deepEqual(steps(inserted).map(s => s.note), ['C4', 'C4', '.', 'E4', 'G4']);
  assert.throws(() => pasteCells(project, ref, 0, null), /Nothing/);
});

test('interpolate, fill, randomise, transpose and nudge', () => {
  const project = base();
  const ramp = steps(interpolate(project, ref, { r0: 0, r1: 3, c0: col('velocity'), c1: col('gate') }));
  assert.deepEqual(ramp.map(s => s.velocity), [1, 0.933333, 0.866667, 0.8]);
  assert.deepEqual(ramp.map(s => s.gate), [0.85, 0.733333, 0.616667, 0.5]);
  const notes = steps(interpolate(project, ref, { r0: 0, r1: 3, c0: 0, c1: 0 }));
  assert.deepEqual(notes.map(s => s.note), ['C4', '.', 'F4', 'G4'], 'by row position; rests stay');
  assert.throws(() => interpolate(project, ref, { r0: 0, r1: 1, c0: 2, c1: 2 }), /three rows/);
  assert.deepEqual(steps(fill(project, ref, { r0: 0, r1: 2, c0: 0, c1: 0 })).map(s => s.note), ['C4', 'C4', 'C4', 'G4']);
  assert.equal(steps(fill(project, ref, { r0: 2, r1: 3, c0: col('velocity'), c1: col('velocity') }))[3].velocity, 0.2);
  const random = steps(randomise(project, ref, { r0: 0, r1: 3, c0: 0, c1: 2 }, () => 0.5));
  assert.deepEqual(random.map(s => s.note), ['E4', '.', 'E4', 'E4']);
  assert.deepEqual(random.map(s => s.velocity), [0.6, 0.6, 0.6, 0.6]);
  assert.deepEqual(steps(transpose(project, ref, { r0: 0, r1: 3 }, 12)).map(s => s.note), ['C5', '.', 'E5', 'G5']);
  assert.throws(() => transpose(project, ref, { r0: 0, r1: 0 }, -61), /MIDI range/);
  assert.equal(steps(nudge(project, ref, { r0: 2, r1: 2 }, 'velocity', 1))[2].velocity, 0.21);
  assert.equal(steps(nudge(project, ref, { r0: 0, r1: 0 }, 'velocity', 1, true))[0].velocity, 1);
  assert.equal(steps(nudge(project, ref, { r0: 0, r1: 0 }, 'gate', -1, true))[0].gate, 0.75);
  assert.equal(steps(nudge(project, ref, { r0: 0, r1: 0 }, 'beats', -1))[0].beats, 0.25);
  assert.equal(steps(nudge(project, ref, { r0: 0, r1: 0 }, 'note', 1, true))[0].note, 'C5');
});

test('patterns: new, clone into an order entry, delete', () => {
  const project = base();
  const created = newPattern(project, 0);
  assert.equal(created.name, 'p1'); assert.equal(steps(created.project, 'p1').length, 16);
  assert.throws(() => newPattern(project, 0, { name: 'a' }), /exists/);
  assert.throws(() => newPattern(project, 0, { name: '9x' }), /Pattern names/);
  const clone = clonePattern(project, 0, 'b', { orderIndex: 1 });
  assert.equal(clone.name, 'b_2');
  assert.deepEqual(clone.project.tracks[0].order, ['a', { pattern: 'b_2', transpose: 5 }]);
  assert.deepEqual(steps(clone.project, 'b_2'), steps(project, 'b'));
  assert.equal(uniquePatternName({ a: 1, a_2: 1 }, 'a_2'), 'a_3');
  assert.throws(() => deletePattern(project, 0, 'a'), /in the order/);
  assert.equal(Object.hasOwn(deletePattern(clone.project, 0, 'b').tracks[0].patterns, 'b'), false);
});

test('order list: insert with transpose, remove, move and set', () => {
  const project = base();
  let next = orderInsert(project, 0, 1, 'b', -7);
  assert.deepEqual(next.tracks[0].order, ['a', { pattern: 'b', transpose: -7 }, { pattern: 'b', transpose: 5 }]);
  next = orderSet(next, 0, 1, { transpose: 0 });
  assert.deepEqual(next.tracks[0].order[1], 'b');
  next = orderSet(next, 0, 0, { pattern: 'b', transpose: 12 });
  assert.deepEqual(next.tracks[0].order[0], { pattern: 'b', transpose: 12 });
  next = orderMove(next, 0, 2, -2);
  assert.deepEqual(next.tracks[0].order, [{ pattern: 'b', transpose: 5 }, { pattern: 'b', transpose: 12 }, 'b']);
  next = orderRemove(next, 0, 0);
  assert.equal(next.tracks[0].order.length, 2);
  assert.throws(() => orderInsert(project, 0, 0, 'b', 49), /−48 to 48/);
  assert.throws(() => orderInsert(project, 0, 0, 'zz'), /not in this track/);
  assert.throws(() => orderMove(project, 0, 0, -1), /cannot move/);
  assert.throws(() => orderRemove(orderRemove(project, 0, 0), 0, 0), /at least one/);
  assert.deepEqual(project.tracks[0].order, ['a', { pattern: 'b', transpose: 5 }], 'input untouched');
});
