// Pattern editing for the score pane's tracker: pure functions from a project
// to a new project (the input is never mutated), plus note, number and effect
// text parsing. No DOM, so it all runs under node --test.
//
// A pattern is addressed as {track: index, pattern: name}; a selection as
// {r0, r1, c0, c1}, inclusive row and column indices into COLUMNS.
import { orderPattern, orderTranspose, orderEntry } from './score-model.js';

export const COLUMNS = ['note', 'beats', 'velocity', 'gate', 'fx'];
export const DEFAULTS = { velocity: 1, gate: 0.85 };
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const round = value => Number(value.toFixed(6));

// Order entries are a pattern name or {"pattern", "transpose"}: read and
// write them with score-model.js (re-exported for the editor).
export { orderPattern, orderTranspose, orderEntry };

// ---- Notes and numbers ----------------------------------------------------

export const noteName = midi => `${NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
export function noteMidi(note) {
  const match = typeof note === 'string' && /^([A-Ga-g])([#b]?)(-?\d{1,2})$/.exec(note);
  if (!match) return null;
  const midi = (Number(match[3]) + 1) * 12 + { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[match[1].toUpperCase()] + (match[2] === '#' ? 1 : match[2] === 'b' ? -1 : 0);
  return midi >= 0 && midi <= 127 ? midi : null;
}
// Typed note text: "c#4", "Db3", or "." / "-" / "---" / "off" for a rest.
export function parseNote(text) {
  const value = String(text).trim();
  if (/^(\.|-+|rest|off)$/i.test(value)) return '.';
  const midi = noteMidi(value);
  if (midi === null) throw Error(`"${value}" is not a note: use a name and octave like C4, F#3 or Bb2 (MIDI 0–127), or . for a rest.`);
  return value[0].toUpperCase() + value.slice(1);
}

const RANGES = { beats: [0.000001, 5000], velocity: [0, 1], gate: [0, 1] };
// A typed beats/velocity/gate value. Decimals; "80%" means .8. Empty text
// clears velocity or gate back to the default.
export function parseNumber(column, text) {
  const value = String(text).trim();
  if (!value && column !== 'beats') return undefined;
  const percent = value.endsWith('%');
  let number = Number(percent ? value.slice(0, -1) : value);
  if (percent) number /= 100;
  const [min, max] = RANGES[column];
  if (!value || !Number.isFinite(number) || number < min || number > max) {
    throw Error(column === 'beats' ? 'Beats must be a number above 0 and at most 5000, such as .25 or 1.5.' : `${column[0].toUpperCase() + column.slice(1)} must be between 0 and 1 (decimal, or a percentage), or empty for the default.`);
  }
  return round(number);
}
// Short decimal text: .25, 1.5, -3.
export const formatNumber = value => {
  const text = Number(Number(value).toFixed(4)).toString();
  return text.replace(/^(-?)0\./, '$1.');
};

// ---- Step effects ---------------------------------------------------------

// Score format §1. `count` marks the list-valued key.
export const FX_KEYS = {
  arp: { int: true, min: -48, max: 48, count: [1, 8] },
  arp_speed: { min: 0.001, max: 4 },
  slide: { min: 0, max: 5000 },
  vibrato_depth: { min: 0, max: 12 },
  vibrato_rate: { min: 0, max: 50 },
  retrigger: { int: true, min: 1, max: 64 },
  delay: { min: 0, max: 5000 },
  cut: { min: 0, max: 5000, above: true },
  chance: { min: 0, max: 1 },
  every: { int: true, min: 1, max: 64 },
  every_offset: { int: true, min: 0, max: 63 },
};
const FX_ALIASES = { vibrato: 'vibrato_depth', vib: 'vibrato_depth', vib_rate: 'vibrato_rate', retrig: 'retrigger', speed: 'arp_speed', offset: 'every_offset' };

// {arp: [0, 4, 7], slide: .25} -> "arp 0 4 7 · slide .25", keys in FX_KEYS order.
export function formatFx(fx) {
  if (!fx || typeof fx !== 'object') return '';
  const known = Object.keys(FX_KEYS).filter(key => fx[key] !== undefined);
  const unknown = Object.keys(fx).filter(key => !Object.hasOwn(FX_KEYS, key));
  return [...known, ...unknown].map(key => `${key} ${[].concat(fx[key]).map(v => typeof v === 'number' ? formatNumber(v) : String(v)).join(' ')}`).join(' · ');
}

// "arp 0 4 7 · slide .25" (separators: spaces, commas, semicolons or ·) to an
// object, or undefined for empty text. Checks the ranges of score format §1;
// the synth's validation remains the authority (e.g. delay < step beats).
export function parseFx(text) {
  const tokens = String(text).split(/[\s,;·]+/).filter(Boolean);
  if (!tokens.length) return undefined;
  const fx = {};
  let key = null;
  for (const token of tokens) {
    const number = Number(token);
    if (!Number.isFinite(number) || /^[a-z_]/i.test(token)) {
      key = FX_ALIASES[token.toLowerCase()] || token.toLowerCase();
      if (!Object.hasOwn(FX_KEYS, key)) throw Error(`Unknown effect "${token}". Effects: ${Object.keys(FX_KEYS).join(', ')}.`);
      if (Object.hasOwn(fx, key)) throw Error(`Effect ${key} is given twice.`);
      fx[key] = [];
      continue;
    }
    if (!key) throw Error(`Effect text starts with a number: name the effect first, like "slide ${token}".`);
    fx[key].push(number);
  }
  for (const [name, values] of Object.entries(fx)) {
    const spec = FX_KEYS[name], [least, most] = spec.count || [1, 1];
    if (values.length < least || values.length > most) throw Error(spec.count ? `${name} takes ${least}–${most} values.` : `${name} takes one value.`);
    for (const value of values) {
      if ((spec.int && !Number.isInteger(value)) || value < spec.min || value > spec.max || (spec.above && value <= spec.min)) {
        throw Error(`${name} must be ${spec.int ? 'an integer ' : ''}${spec.above ? `above ${spec.min}` : `from ${spec.min}`} to ${spec.max}.`);
      }
    }
    fx[name] = spec.count ? values : values[0];
  }
  if (fx.every_offset !== undefined && fx.every_offset >= (fx.every ?? 1)) throw Error('every_offset must be less than every.');
  return fx;
}

// ---- Cells ----------------------------------------------------------------

// The value a cell shows/copies: undefined means "not set" (default).
export const cellValue = (step, column) => step?.[column];
// Writes one cell. Undefined removes optional fields; a note column value is
// a note string or ".".
function writeCell(step, column, value) {
  if (column === 'note') step.note = value;
  else if (column === 'beats') { if (value !== undefined) step.beats = value; }
  else if (value === undefined || (column === 'fx' && value && !Object.keys(value).length)) delete step[column];
  else step[column] = column === 'fx' ? structuredClone(value) : value;
}
export const normalise = sel => ({
  r0: Math.min(sel.r0, sel.r1), r1: Math.max(sel.r0, sel.r1),
  c0: Math.min(sel.c0 ?? 0, sel.c1 ?? COLUMNS.length - 1), c1: Math.max(sel.c0 ?? 0, sel.c1 ?? COLUMNS.length - 1),
});
const columnsOf = sel => COLUMNS.slice(sel.c0, sel.c1 + 1);

export function patternSteps(project, ref) {
  const track = project?.tracks?.[ref?.track];
  if (!track || typeof track !== 'object') throw Error('That track is no longer in the project.');
  const steps = track.patterns && Object.hasOwn(track.patterns, ref.pattern) ? track.patterns[ref.pattern] : null;
  if (!Array.isArray(steps)) throw Error(`Pattern ${ref.pattern} is no longer in track ${track.id}.`);
  return steps;
}
// Clone the project, then let fn change the pattern's steps array in place.
function withPattern(project, ref, fn) {
  const next = structuredClone(project);
  const steps = patternSteps(next, ref);
  for (const [index, step] of steps.entries()) if (!step || typeof step !== 'object') steps[index] = { note: '.', beats: 0.25 };
  fn(steps, next.tracks[ref.track], next);
  return next;
}
function rowsIn(steps, sel) {
  sel = normalise(sel);
  if (sel.r0 < 0 || sel.r1 >= steps.length) throw Error('The selection is outside the pattern.');
  return { sel, rows: steps.slice(sel.r0, sel.r1 + 1) };
}

export function setCell(project, ref, row, column, value) {
  return withPattern(project, ref, steps => {
    if (!steps[row]) throw Error('That step is no longer in the pattern.');
    writeCell(steps[row], column, value);
  });
}

// Delete: notes become rests; velocity, gate and fx return to their defaults.
// Beats are the step's length and are never cleared.
export function clearCells(project, ref, sel) {
  return withPattern(project, ref, steps => {
    const { sel: s, rows } = rowsIn(steps, sel);
    for (const step of rows) for (const column of columnsOf(s)) if (column !== 'beats') writeCell(step, column, column === 'note' ? '.' : undefined);
  });
}

// Inserts `count` rests before `row` (row = length appends), each as long as
// the step at the cursor, or the last step.
export function insertSteps(project, ref, row, count = 1) {
  return withPattern(project, ref, steps => {
    row = Math.max(0, Math.min(steps.length, row));
    const beats = Number(steps[Math.min(row, steps.length - 1)]?.beats) > 0 ? steps[Math.min(row, steps.length - 1)].beats : 0.25;
    steps.splice(row, 0, ...Array.from({ length: count }, () => ({ note: '.', beats })));
  });
}
export function deleteSteps(project, ref, r0, r1 = r0) {
  return withPattern(project, ref, steps => {
    const from = Math.max(0, Math.min(r0, r1)), to = Math.min(steps.length - 1, Math.max(r0, r1));
    if (to - from + 1 >= steps.length) throw Error('A pattern needs at least one step. Delete clears notes instead.');
    steps.splice(from, to - from + 1);
  });
}

// Copies the selected cells: {columns, rows}, unset cells as null.
export function copyCells(project, ref, sel) {
  const { sel: s, rows } = rowsIn(patternSteps(project, ref), sel);
  const columns = columnsOf(s);
  return { columns, rows: rows.map(step => Object.fromEntries(columns.map(column => [column, structuredClone(cellValue(step, column)) ?? null]))) };
}
// Pastes into the clipboard's own columns from `row` down, adding rests when
// the clipboard runs past the end. Returns the pasted selection too.
export function pasteCells(project, ref, row, clip, { insert = false } = {}) {
  if (!clip?.rows?.length || !clip.columns?.length) throw Error('Nothing has been copied yet.');
  let pasted;
  const next = withPattern(project, ref, steps => {
    row = Math.max(0, Math.min(steps.length, row));
    const beats = steps.at(-1)?.beats > 0 ? steps.at(-1).beats : 0.25;
    if (insert) steps.splice(row, 0, ...clip.rows.map(() => ({ note: '.', beats: steps[row]?.beats > 0 ? steps[row].beats : beats })));
    while (steps.length < row + clip.rows.length) steps.push({ note: '.', beats });
    clip.rows.forEach((values, index) => {
      for (const column of clip.columns) writeCell(steps[row + index], column, values[column] ?? (column === 'note' ? '.' : undefined));
    });
    const columns = clip.columns.map(column => COLUMNS.indexOf(column));
    pasted = { r0: row, r1: row + clip.rows.length - 1, c0: Math.min(...columns), c1: Math.max(...columns) };
  });
  return { project: next, selection: pasted };
}

// Linear ramp from the first to the last selected row, per selected column:
// velocity, gate and beats as decimals, notes to the nearest semitone (rests
// stay rests). Unset velocity/gate count as their defaults.
export function interpolate(project, ref, sel) {
  return withPattern(project, ref, steps => {
    const { sel: s, rows } = rowsIn(steps, sel);
    if (rows.length < 3) throw Error('Select at least three rows to interpolate between the first and last.');
    let changed = false;
    for (const column of columnsOf(s)) {
      if (column === 'fx') continue;
      if (column === 'note') {
        const notes = rows.map((step, index) => ({ step, index, midi: noteMidi(step.note) })).filter(n => n.midi !== null);
        if (notes.length < 2) continue;
        const first = notes[0], last = notes.at(-1);
        for (const n of notes) n.step.note = noteName(Math.round(first.midi + (last.midi - first.midi) * (n.index - first.index) / (last.index - first.index)));
        changed = true; continue;
      }
      const value = step => Number.isFinite(step[column]) ? step[column] : DEFAULTS[column];
      const from = value(rows[0]), to = value(rows.at(-1));
      if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
      rows.forEach((step, index) => { step[column] = round(from + (to - from) * index / (rows.length - 1)); });
      changed = true;
    }
    if (!changed) throw Error('Interpolate works on note, beats, velocity and gate columns with values at both ends.');
  });
}

// Copies the first selected row's cells down the rest of the selection.
export function fill(project, ref, sel) {
  return withPattern(project, ref, steps => {
    const { sel: s, rows } = rowsIn(steps, sel);
    for (const column of columnsOf(s)) for (const step of rows.slice(1)) writeCell(step, column, structuredClone(cellValue(rows[0], column)) ?? (column === 'note' ? '.' : undefined));
  });
}

// Random values within the range the selection already spans (or the full
// range when it spans nothing): notes (rests stay rests), velocity and gate.
// Beats and effects are left alone. rand is injectable for tests.
export function randomise(project, ref, sel, rand = Math.random) {
  return withPattern(project, ref, steps => {
    const { sel: s, rows } = rowsIn(steps, sel);
    let changed = false;
    for (const column of columnsOf(s)) {
      if (column === 'note') {
        const notes = rows.map(step => noteMidi(step.note)).filter(m => m !== null);
        if (!notes.length) continue;
        let low = Math.min(...notes), high = Math.max(...notes);
        if (low === high) { low = Math.max(0, low - 12); high = Math.min(127, high + 12); }
        for (const step of rows) if (noteMidi(step.note) !== null) step.note = noteName(low + Math.floor(rand() * (high - low + 1)));
        changed = true;
      } else if (column === 'velocity' || column === 'gate') {
        const values = rows.map(step => Number.isFinite(step[column]) ? step[column] : DEFAULTS[column]);
        let low = Math.min(...values), high = Math.max(...values);
        if (low === high) { low = 0; high = 1; }
        for (const step of rows) step[column] = Math.round((low + rand() * (high - low)) * 100) / 100;
        changed = true;
      }
    }
    if (!changed) throw Error('Randomise works on the note, velocity and gate columns.');
  });
}

// Moves every note in the selected rows by `semitones` (rests stay rests).
export function transpose(project, ref, sel, semitones) {
  return withPattern(project, ref, steps => {
    const { rows } = rowsIn(steps, sel);
    for (const step of rows) {
      const midi = noteMidi(step.note);
      if (midi === null) continue;
      if (midi + semitones < 0 || midi + semitones > 127) throw Error(`Transposing ${step.note} by ${semitones} leaves the MIDI range 0–127.`);
      step.note = noteName(midi + semitones);
    }
  });
}

// Alt+arrow nudges: notes by a semitone (octave coarse), beats by .25 (1),
// velocity and gate by .01 (.1).
export function nudge(project, ref, sel, column, direction, coarse = false) {
  if (column === 'note') return transpose(project, ref, sel, direction * (coarse ? 12 : 1));
  if (column === 'fx') throw Error('Edit effects as text: press Enter.');
  const step = column === 'beats' ? (coarse ? 1 : 0.25) : (coarse ? 0.1 : 0.01);
  const [min, max] = column === 'beats' ? [step, 5000] : RANGES[column];
  return withPattern(project, ref, steps => {
    for (const s of rowsIn(steps, sel).rows) {
      const current = Number.isFinite(s[column]) ? s[column] : DEFAULTS[column];
      s[column] = round(Math.min(max, Math.max(min, current + direction * step)));
    }
  });
}

// ---- Patterns and order ---------------------------------------------------

function track(project, index) {
  const value = project?.tracks?.[index];
  if (!value || typeof value !== 'object') throw Error('That track is no longer in the project.');
  value.patterns ??= {}; if (!Array.isArray(value.order)) value.order = [];
  return value;
}
// The first free name base, base_2, base_3… that is a valid identifier.
export function uniquePatternName(patterns, base) {
  base = String(base || 'p').replace(/[^A-Za-z0-9_-]/g, '_').replace(/^[^A-Za-z_]/, 'p$&').slice(0, 56) || 'p';
  if (!Object.hasOwn(patterns, base)) return base;
  const stem = base.replace(/_\d+$/, '');
  for (let n = 2; ; n++) if (!Object.hasOwn(patterns, `${stem}_${n}`)) return `${stem}_${n}`;
}

export function newPattern(project, trackIndex, { name, steps = 16, beats = 0.25 } = {}) {
  const next = structuredClone(project), t = track(next, trackIndex);
  name = name ? String(name) : uniquePatternName(t.patterns, 'p1');
  if (!IDENTIFIER.test(name)) throw Error('Pattern names start with a letter or _, then letters, digits, _ or - (up to 64).');
  if (Object.hasOwn(t.patterns, name)) throw Error(`Pattern ${name} already exists.`);
  t.patterns[name] = Array.from({ length: steps }, () => ({ note: '.', beats }));
  return { project: next, name };
}

// Copies a pattern under a new name. With `orderIndex`, that order entry
// plays the copy (keeping its transpose), so one occurrence can diverge.
export function clonePattern(project, trackIndex, name, { newName, orderIndex } = {}) {
  const next = structuredClone(project), t = track(next, trackIndex);
  if (!Object.hasOwn(t.patterns, name)) throw Error(`Pattern ${name} is not in this track.`);
  newName = newName ? String(newName) : uniquePatternName(t.patterns, `${name}_2`);
  if (!IDENTIFIER.test(newName)) throw Error('Pattern names start with a letter or _, then letters, digits, _ or - (up to 64).');
  if (Object.hasOwn(t.patterns, newName)) throw Error(`Pattern ${newName} already exists.`);
  t.patterns[newName] = structuredClone(t.patterns[name]);
  if (Number.isInteger(orderIndex) && orderIndex >= 0 && orderIndex < t.order.length) {
    t.order[orderIndex] = orderEntry(newName, orderTranspose(t.order[orderIndex]));
  }
  return { project: next, name: newName };
}

export function deletePattern(project, trackIndex, name) {
  const next = structuredClone(project), t = track(next, trackIndex);
  if (t.order.some(entry => orderPattern(entry) === name)) throw Error(`Pattern ${name} is in the order: remove those entries first.`);
  if (Object.keys(t.patterns).length < 2) throw Error('A track needs at least one pattern.');
  delete t.patterns[name];
  return next;
}

export function orderInsert(project, trackIndex, index, pattern, transposeBy = 0) {
  const next = structuredClone(project), t = track(next, trackIndex);
  if (!Object.hasOwn(t.patterns, pattern)) throw Error(`Pattern ${pattern} is not in this track.`);
  t.order.splice(Math.max(0, Math.min(t.order.length, index)), 0, orderEntry(pattern, checkTranspose(transposeBy)));
  return next;
}
export function orderRemove(project, trackIndex, index) {
  const next = structuredClone(project), t = track(next, trackIndex);
  if (index < 0 || index >= t.order.length) throw Error('That order entry is no longer there.');
  if (t.order.length < 2) throw Error('A track needs at least one order entry.');
  t.order.splice(index, 1);
  return next;
}
export function orderMove(project, trackIndex, index, delta) {
  const next = structuredClone(project), t = track(next, trackIndex), to = index + delta;
  if (index < 0 || index >= t.order.length || to < 0 || to >= t.order.length) throw Error('The entry cannot move further.');
  const [entry] = t.order.splice(index, 1); t.order.splice(to, 0, entry);
  return next;
}
export function orderSet(project, trackIndex, index, { pattern, transpose: by } = {}) {
  const next = structuredClone(project), t = track(next, trackIndex);
  if (index < 0 || index >= t.order.length) throw Error('That order entry is no longer there.');
  const current = t.order[index];
  pattern ??= orderPattern(current);
  if (!Object.hasOwn(t.patterns, pattern)) throw Error(`Pattern ${pattern} is not in this track.`);
  t.order[index] = orderEntry(pattern, checkTranspose(by ?? orderTranspose(current)));
  return next;
}
function checkTranspose(value) {
  if (!Number.isInteger(value) || value < -48 || value > 48) throw Error('Order transpose must be a whole number of semitones from −48 to 48.');
  return value;
}
