// Keyboard pattern editor for the score pane: a tracker grid over one
// pattern's steps (note, beats, velocity, gate, fx) and the track's order
// list. Every change is a function of the project (score-edit.js) handed to
// onEdit, which validates and applies it like any other project edit, so the
// grid only ever shows the applied project.
import {
  COLUMNS, DEFAULTS, orderPattern, orderTranspose, noteMidi, parseNote, parseNumber, formatNumber, parseFx, formatFx,
  setCell, clearCells, insertSteps, deleteSteps, copyCells, pasteCells, interpolate, fill, randomise, transpose, nudge,
  newPattern, clonePattern, deletePattern, orderInsert, orderRemove, orderMove, orderSet, normalise,
} from './score-edit.js';
import { KEY_SEMITONES } from './live-input.js';

const MAX_ROWS = 4096;
const HEADINGS = { note: 'NOTE', beats: 'BEATS', velocity: 'VEL', gate: 'GATE', fx: 'FX' };
const LABELS = { note: 'note', beats: 'beats', velocity: 'velocity', gate: 'gate', fx: 'effects' };
let instances = 0;

export function createScoreEditor(root, { onEdit = async () => false, onPreview = () => {}, onStateChange = () => {}, onStatus = () => {} } = {}) {
  const uid = `se${++instances}`;
  let project = null, state = { track: 0, pattern: '', order: -1, row: 0, col: 0, octave: 4, advance: 1 };
  let anchor = null, clip = null, editing = null, gridKey = '', cells = [];
  const el = (tag, className, text) => {
    const node = root.ownerDocument.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };
  const button = (text, title, action, className = 'se-button') => {
    const node = el('button', className, text); node.type = 'button'; node.title = title;
    node.addEventListener('click', () => { action(); }); return node;
  };
  const labelled = (text, control, title) => { const label = el('label', 'se-field', text + ' '); if (title) label.title = title; label.append(control); return label; };
  const number = (min, max, label) => { const input = el('input', 'se-number'); input.type = 'number'; input.min = min; input.max = max; input.step = '1'; input.setAttribute('aria-label', label); return input; };
  const persist = patch => { Object.assign(state, patch); onStateChange(patch); };
  const tracks = () => Array.isArray(project?.tracks) ? project.tracks : [];
  const currentTrack = () => tracks()[state.track];
  const steps = () => { const p = currentTrack()?.patterns?.[state.pattern]; return Array.isArray(p) ? p : []; };
  const ref = () => ({ track: state.track, pattern: state.pattern });
  const selection = () => anchor ? normalise({ r0: anchor.row, r1: state.row, c0: anchor.col, c1: state.col }) : { r0: state.row, r1: state.row, c0: state.col, c1: state.col };

  root.classList.add('score-editor');
  const shell = el('section', 'se-shell'); shell.setAttribute('aria-label', 'Pattern editor');
  const toolbar = el('div', 'se-toolbar');
  const trackSelect = el('select', 'se-select'), patternSelect = el('select', 'se-select');
  const octave = number(-1, 8, 'Note entry octave'), advance = number(0, 16, 'Rows to move down after entering a value');
  toolbar.append(el('strong', 'se-title', 'PATTERN EDITOR'), labelled('Track', trackSelect), labelled('Pattern', patternSelect),
    button('New', 'Add an empty 16-step pattern to this track', () => newOne()),
    button('Clone', 'Copy this pattern under a new name; the selected order entry plays the copy', () => cloneOne()),
    button('Delete', 'Delete this pattern (only when no order entry uses it)', () => deleteOne()),
    labelled('Octave', octave, 'Octave for note keys; Z / X in the note column change it'), labelled('Advance', advance, 'Rows the cursor moves down after you enter a value'));
  const orderBar = el('div', 'se-order');
  const orderList = el('div', 'se-order-list'); orderList.setAttribute('role', 'group'); orderList.setAttribute('aria-label', 'Track order: patterns in playing order');
  const orderTransposeInput = number(-48, 48, 'Transpose of the selected order entry, semitones');
  orderBar.append(el('span', 'se-label', 'ORDER'), orderList,
    button('Add', 'Insert the pattern being edited after the selected order entry', () => orderAdd()),
    button('Set', 'Make the selected order entry play the pattern being edited', () => orderEdit({ pattern: state.pattern }, 'Order entry pattern')),
    button('Remove', 'Remove the selected order entry', () => orderDrop()),
    button('◀', 'Move the selected order entry earlier', () => orderShift(-1)),
    button('▶', 'Move the selected order entry later', () => orderShift(1)),
    labelled('Transpose', orderTransposeInput, 'Semitones added to this order entry'));
  const grid = el('div', 'se-grid'); grid.setAttribute('role', 'grid'); grid.setAttribute('aria-multiselectable', 'true');
  grid.setAttribute('aria-label', 'Pattern steps. Arrows move, Shift+arrows select, letter keys enter notes, Enter edits a cell.');
  // Live input's computer keys stay quiet while the grid has the keyboard.
  grid.dataset.keyboardOwner = 'score-editor';
  const header = el('div', 'se-row se-head'); header.setAttribute('role', 'row');
  for (const text of ['STEP', ...COLUMNS.map(c => HEADINGS[c])]) { const cell = el('div', 'se-cell', text); cell.setAttribute('role', 'columnheader'); header.append(cell); }
  const body = el('div', 'se-body'); body.setAttribute('role', 'rowgroup');
  grid.append(header, body);
  const ops = el('div', 'se-ops');
  const op = (text, title, action) => button(text, title, () => { action(); focusCell(); });
  ops.append(op('Copy', 'Copy the selection (Ctrl/⌘+C)', copy), op('Cut', 'Cut the selection (Ctrl/⌘+X)', cut),
    op('Paste', 'Paste at the cursor (Ctrl/⌘+V; Ctrl/⌘+Shift+V inserts rows)', () => paste(false)),
    op('Insert', 'Insert a rest step at the cursor (Insert, or Ctrl/⌘+Enter)', insertRow), op('Remove', 'Remove the selected steps (Backspace)', removeRows),
    op('Clear', 'Clear the selected cells (Delete)', clear), op('Fill', 'Copy the first selected row down the selection (Ctrl/⌘+D)', () => onSelection('Fill', fill)),
    op('Interpolate', 'Ramp values from the first to the last selected row (Ctrl/⌘+I)', () => onSelection('Interpolate', interpolate)),
    op('Randomise', 'Random notes, velocity or gate within the selection\'s range (Alt+R)', () => onSelection('Randomise', randomise)),
    op('−12', 'Transpose the selected notes down an octave (Alt+Shift+↓)', () => shift(-12)), op('−1', 'Transpose down a semitone (Alt+↓ in the note column)', () => shift(-1)),
    op('+1', 'Transpose up a semitone (Alt+↑ in the note column)', () => shift(1)), op('+12', 'Transpose up an octave (Alt+Shift+↑)', () => shift(12)));
  const help = el('p', 'se-help', 'Note column: A–K and W–U type notes like the live keys (Z / X octave), . rest. Numbers: type a decimal, Enter to edit, Alt+↑/↓ nudge. Delete clears, Insert adds a step, Backspace removes. Shift+arrows select; Ctrl/⌘+C / X / V, Ctrl/⌘+Z undo.');
  const empty = el('div', 'se-empty');
  shell.append(toolbar, orderBar, empty, grid, ops, help);
  root.append(shell);

  // ---- Edits ----
  function run(label, change, { coalesce } = {}) {
    if (!project || !currentTrack()) return Promise.resolve(false);
    return Promise.resolve(onEdit(change, { label, coalesce })).then(ok => { if (!ok) render(true); return ok; }, () => { render(true); return false; });
  }
  function copy() {
    try { clip = copyCells(project, ref(), selection()); onStatus(`Copied ${clip.rows.length} row${clip.rows.length === 1 ? '' : 's'} of ${clip.columns.join(', ')}.`); }
    catch (e) { onStatus(e.message, 'error'); }
  }
  function cut() { copy(); if (clip) clear('Cut'); }
  // Edits run later (queued, validated): capture the pattern and selection now.
  function onSelection(label, operation) { const r = ref(), s = selection(); return run(label, p => operation(p, r, s)); }
  function clear(label = 'Clear') { onSelection(label, clearCells); }
  function paste(insert) {
    if (!clip) { onStatus('Nothing has been copied yet: select cells and press Ctrl/⌘+C.', 'error'); return; }
    const data = clip, at = state.row, r = ref();
    const columns = data.columns.map(c => COLUMNS.indexOf(c));
    // The selection covers the pasted block, which may run past the current end.
    anchor = { row: at, col: Math.min(...columns) };
    persist({ row: at + data.rows.length - 1, col: Math.max(...columns) }); paintCursor();
    run(insert ? 'Insert paste' : 'Paste', p => pasteCells(p, r, at, data, { insert }).project);
  }
  function insertRow() { const r = ref(), at = state.row; run('Insert step', p => insertSteps(p, r, at)); }
  function removeRows() {
    const s = selection(), r = ref();
    anchor = null; moveTo(s.r0, state.col);
    run(s.r1 > s.r0 ? 'Remove steps' : 'Remove step', p => deleteSteps(p, r, s.r0, s.r1));
  }
  function shift(semitones) { const s = selection(), r = ref(); run(`Transpose ${semitones > 0 ? '+' : ''}${semitones}`, p => transpose(p, r, s, semitones)); }
  function writeCell(column, value, label) {
    const r = ref(), row = state.row;
    if (!steps()[row]) return;
    run(label, p => setCell(p, r, row, column, value));
    if (column === 'note' && value !== '.') preview(value, steps()[row]);
    anchor = null; moveTo(row + state.advance, state.col);
  }
  function preview(note, step) {
    const track = currentTrack(), entry = currentTrack()?.order?.[state.order];
    const midi = noteMidi(note) + (Number.isInteger(track?.transpose) ? track.transpose : 0) + (orderPattern(entry) === state.pattern ? orderTranspose(entry) : 0);
    if (midi >= 0 && midi <= 127) onPreview(String(track.id), midi, Number.isFinite(step?.velocity) ? step.velocity : DEFAULTS.velocity);
  }
  function newOne() {
    let name; const t = state.track, beats = steps()[0]?.beats > 0 ? steps()[0].beats : 0.25;
    run('New pattern', p => { const result = newPattern(p, t, { beats }); name = result.name; return result.project; })
      .then(ok => { if (ok) { selectPattern(name); onStatus(`Pattern ${name} added. Add it to the order to hear it.`, 'success'); } });
  }
  function cloneOne() {
    let name; const from = state.pattern, entry = currentTrack()?.order?.[state.order];
    const orderIndex = orderPattern(entry) === from ? state.order : undefined, t = state.track;
    run('Clone pattern', p => { const result = clonePattern(p, t, from, { orderIndex }); name = result.name; return result.project; })
      .then(ok => { if (ok) { selectPattern(name); onStatus(`Pattern ${from} cloned as ${name}${orderIndex !== undefined ? `; order entry ${orderIndex + 1} now plays it` : ''}.`, 'success'); } });
  }
  function deleteOne() {
    const name = state.pattern, t = state.track;
    run('Delete pattern', p => deletePattern(p, t, name)).then(ok => { if (ok) onStatus(`Pattern ${name} deleted.`, 'success'); });
  }
  function orderAdd() {
    const at = state.order + 1, name = state.pattern, t = state.track;
    run('Add order entry', p => orderInsert(p, t, at, name)).then(ok => { if (ok) { persist({ order: at }); renderOrder(); } });
  }
  function orderEdit(change, label, at = state.order) {
    if (at < 0) { onStatus('Select an order entry first.', 'error'); return; }
    const t = state.track;
    run(label, p => orderSet(p, t, at, change));
  }
  function orderDrop() {
    if (state.order < 0) return;
    const at = state.order, t = state.track;
    run('Remove order entry', p => orderRemove(p, t, at)).then(ok => { if (ok) { persist({ order: Math.max(0, at - 1) }); renderOrder(); } });
  }
  function orderShift(delta) {
    if (state.order < 0) return;
    const at = state.order, t = state.track;
    run('Move order entry', p => orderMove(p, t, at, delta)).then(ok => { if (ok) { persist({ order: at + delta }); renderOrder(); } });
  }

  // ---- Cursor and inline editing ----
  const cellAt = (row, col) => cells[row]?.[col];
  function moveTo(row, col, keepAnchor = false) {
    const count = Math.min(MAX_ROWS, steps().length);
    if (!keepAnchor) anchor = null;
    persist({ row: Math.max(0, Math.min(count - 1, row)), col: Math.max(0, Math.min(COLUMNS.length - 1, col)) });
    paintCursor();
  }
  function paintCursor() {
    const s = selection(), focused = grid.contains(root.ownerDocument.activeElement);
    cells.forEach((row, r) => row.forEach((cell, c) => {
      const active = r === state.row && c === state.col;
      cell.tabIndex = active ? 0 : -1;
      cell.classList.toggle('is-cursor', active);
      cell.setAttribute('aria-selected', String(r >= s.r0 && r <= s.r1 && c >= s.c0 && c <= s.c1));
    }));
    if (!cells.length) grid.tabIndex = 0; else grid.removeAttribute('tabindex');
    const active = cellAt(state.row, state.col);
    // Only scroll the grid itself, and only while the user is in it: edits
    // elsewhere re-render the editor and must not move the page.
    if (active && focused && !editing) { active.focus({ preventScroll: true }); reveal(active); }
  }
  function reveal(cell) {
    const box = grid.getBoundingClientRect(), at = cell.getBoundingClientRect(), top = box.top + header.offsetHeight;
    if (at.top < top) grid.scrollTop -= top - at.top;
    else if (at.bottom > box.bottom) grid.scrollTop += at.bottom - box.bottom;
    if (at.left < box.left) grid.scrollLeft -= box.left - at.left;
    else if (at.right > box.right) grid.scrollLeft += at.right - box.right;
  }
  function focusCell() { if (!editing) cellAt(state.row, state.col)?.focus({ preventScroll: true }); }
  function cellText(step, column) {
    if (column === 'note') return step.note === '.' ? '---' : String(step.note ?? '?');
    if (column === 'fx') return formatFx(step.fx) || '·';
    const value = step[column];
    return Number.isFinite(value) ? formatNumber(value) : column in DEFAULTS ? formatNumber(DEFAULTS[column]) : '?';
  }
  function startEdit(initial) {
    const step = steps()[state.row], cell = cellAt(state.row, state.col);
    if (!step || !cell || editing) return;
    const column = COLUMNS[state.col];
    const input = el('input', 'se-input'); input.type = 'text'; input.spellcheck = false;
    input.setAttribute('aria-label', `Step ${state.row + 1} ${LABELS[column]}${column === 'fx' ? ', as key value pairs like arp 0 4 7 · slide .25' : ''}`);
    input.value = initial ?? (column === 'note' ? (step.note === '.' ? '.' : step.note) : column === 'fx' ? formatFx(step.fx) : Number.isFinite(step[column]) ? String(step[column]) : '');
    editing = { input, column, row: state.row };
    cell.replaceChildren(input); input.focus();
    if (initial == null) input.select();
    let done = false;
    const finish = commit => {
      if (done) return; done = true;
      const current = editing; editing = null;
      if (commit) {
        try {
          const text = input.value;
          const value = column === 'note' ? parseNote(text) : column === 'fx' ? parseFx(text) : parseNumber(column, text);
          state.row = current.row; writeCell(column, value, `${LABELS[column][0].toUpperCase()}${LABELS[column].slice(1)} at step ${current.row + 1}`);
        } catch (e) { onStatus(e.message, 'error'); }
      }
      render(true); focusCell();
    };
    input.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    // Leaving the window keeps the half-typed text for when the user returns;
    // clicking elsewhere in the page commits it.
    input.addEventListener('blur', () => { if (input.ownerDocument.hasFocus()) finish(true); });
  }

  grid.addEventListener('keydown', event => {
    if (editing || !cells.length) return;
    const mod = event.ctrlKey || event.metaKey, key = event.key, column = COLUMNS[state.col];
    const done = () => { event.preventDefault(); event.stopPropagation(); };
    const moves = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1], PageUp: [-16, 0], PageDown: [16, 0] };
    if (moves[key] && event.altKey && (key === 'ArrowUp' || key === 'ArrowDown')) {
      done();
      const s = selection(), r = ref(), dir = key === 'ArrowUp' ? 1 : -1, col = COLUMNS[state.col], coarse = event.shiftKey;
      if (col === 'note') shift(dir * (coarse ? 12 : 1));
      else run(`Nudge ${LABELS[col]}`, p => nudge(p, r, s, col, dir, coarse), { coalesce: `nudge:${r.track}:${r.pattern}:${col}:${s.r0}:${s.r1}` });
      return;
    }
    if (moves[key] && !mod && !event.altKey) {
      done();
      if (event.shiftKey && !anchor) anchor = { row: state.row, col: state.col };
      moveTo(state.row + moves[key][0], state.col + moves[key][1], event.shiftKey);
      return;
    }
    if (key === 'Home' || key === 'End') {
      done(); const end = key === 'End';
      if (event.shiftKey && !anchor) anchor = { row: state.row, col: state.col };
      if (mod) moveTo(end ? steps().length - 1 : 0, state.col, event.shiftKey); else moveTo(state.row, end ? COLUMNS.length - 1 : 0, event.shiftKey);
      return;
    }
    if (mod && !event.altKey) {
      const k = key.toLowerCase();
      if (k === 'c') { done(); copy(); }
      else if (k === 'x') { done(); cut(); }
      else if (k === 'v') { done(); paste(event.shiftKey); }
      else if (k === 'a') { done(); anchor = { row: 0, col: 0 }; moveTo(steps().length - 1, COLUMNS.length - 1, true); }
      else if (k === 'd') { done(); onSelection('Fill', fill); }
      else if (k === 'i') { done(); onSelection('Interpolate', interpolate); }
      else if (key === 'Enter') { done(); insertRow(); }
      // Ctrl/⌘+Z and Y bubble to the workbench's undo.
      return;
    }
    if (event.altKey && event.code === 'KeyR') { done(); onSelection('Randomise', randomise); return; }
    if (event.altKey) return;
    if (key === 'Escape') { if (anchor) { done(); anchor = null; paintCursor(); } return; }
    if (key === 'Enter' || key === 'F2') { done(); startEdit(); return; }
    if (key === 'Delete') { done(); clear(); return; }
    if (key === 'Backspace') { done(); removeRows(); return; }
    if (key === 'Insert') { done(); insertRow(); return; }
    if (column === 'note') {
      if (key === '.' || key === '-') { done(); writeCell('note', '.', `Rest at step ${state.row + 1}`); return; }
      if (event.shiftKey) return;
      if (event.code === 'KeyZ' || event.code === 'KeyX') {
        done(); setOctave(state.octave + (event.code === 'KeyX' ? 1 : -1)); return;
      }
      const semitone = KEY_SEMITONES[event.code];
      if (semitone !== undefined) {
        done();
        const midi = (state.octave + 1) * 12 + semitone;
        if (midi > 127) { onStatus('That note is above MIDI 127.', 'error'); return; }
        const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
        const note = `${names[midi % 12]}${Math.floor(midi / 12) - 1}`;
        writeCell('note', note, `Note ${note} at step ${state.row + 1}`);
      }
      return;
    }
    if (key.length === 1 && (column === 'fx' ? /\S/.test(key) : /[0-9.%]/.test(key))) { done(); startEdit(key); }
  });
  grid.addEventListener('pointerdown', event => {
    const cell = event.target.closest?.('[data-col]');
    if (!cell || editing) return;
    if (event.shiftKey) { if (!anchor) anchor = { row: state.row, col: state.col }; }
    else anchor = null;
    moveTo(Number(cell.dataset.row), Number(cell.dataset.col), event.shiftKey);
    cell.focus({ preventScroll: true });
  });
  grid.addEventListener('dblclick', event => { if (event.target.closest?.('[data-col]')) startEdit(); });
  grid.addEventListener('focusin', event => { if (event.target === grid) focusCell(); });

  function setOctave(value) { persist({ octave: Math.max(-1, Math.min(8, value)) }); octave.value = String(state.octave); onStatus(`Note entry octave ${state.octave}.`); }
  octave.addEventListener('change', () => setOctave(Math.round(Number(octave.value) || 0)));
  advance.addEventListener('change', () => { persist({ advance: Math.max(0, Math.min(16, Math.round(Number(advance.value) || 0))) }); advance.value = String(state.advance); });
  trackSelect.addEventListener('change', () => { persist({ track: Number(trackSelect.value), pattern: '', order: 0, row: 0, col: 0 }); anchor = null; render(true); });
  patternSelect.addEventListener('change', () => selectPattern(patternSelect.value));
  // The field edits the entry selected when it got focus, even if the
  // selection moves meanwhile.
  let transposeEntry = -1;
  orderTransposeInput.addEventListener('focus', () => { transposeEntry = state.order; });
  orderTransposeInput.addEventListener('blur', () => { transposeEntry = -1; });
  orderTransposeInput.addEventListener('change', () => {
    const value = Number(orderTransposeInput.value);
    orderEdit({ transpose: value }, 'Order entry transpose', transposeEntry >= 0 ? transposeEntry : state.order);
  });
  orderList.addEventListener('click', event => {
    const entry = event.target.closest('[data-order]'); if (!entry) return;
    const index = Number(entry.dataset.order), name = orderPattern(currentTrack()?.order?.[index]);
    persist({ order: index });
    if (Object.hasOwn(currentTrack()?.patterns || {}, name)) selectPattern(name); else renderOrder();
  });

  function selectPattern(name) { persist({ pattern: name, row: 0 }); anchor = null; render(true); }

  // ---- Rendering ----
  function fixState() {
    const list = tracks();
    state.track = Math.max(0, Math.min(list.length - 1, Math.floor(Number(state.track) || 0)));
    const track = currentTrack(), patterns = track?.patterns && typeof track.patterns === 'object' ? Object.keys(track.patterns) : [];
    const order = Array.isArray(track?.order) ? track.order : [];
    state.order = order.length ? Math.max(0, Math.min(order.length - 1, Math.floor(Number(state.order) || 0))) : -1;
    if (!patterns.includes(state.pattern)) state.pattern = patterns.includes(orderPattern(order[state.order])) ? orderPattern(order[state.order]) : patterns[0] ?? '';
    const rows = Math.min(MAX_ROWS, steps().length);
    state.row = Math.max(0, Math.min(rows - 1, Math.floor(Number(state.row) || 0)));
    state.col = Math.max(0, Math.min(COLUMNS.length - 1, Math.floor(Number(state.col) || 0)));
    state.octave = Math.max(-1, Math.min(8, Math.floor(Number.isFinite(state.octave) ? state.octave : 4)));
    state.advance = Math.max(0, Math.min(16, Math.floor(Number.isFinite(state.advance) ? state.advance : 1)));
    if (anchor && (anchor.row >= rows)) anchor = null;
  }
  const option = (value, text) => { const node = el('option', '', text); node.value = value; return node; };
  function renderOrder() {
    const track = currentTrack(), order = Array.isArray(track?.order) ? track.order : [];
    orderList.replaceChildren(...order.slice(0, 1024).map((entry, index) => {
      const shift = orderTranspose(entry), name = orderPattern(entry) || '(invalid)';
      const item = el('button', 'se-entry', `${index + 1} ${name}${shift ? ` ${shift > 0 ? '+' : ''}${shift}` : ''}`);
      item.type = 'button'; item.dataset.order = String(index);
      item.setAttribute('aria-pressed', String(index === state.order));
      item.title = `Order entry ${index + 1}: pattern ${name}${shift ? `, transposed ${shift} semitones` : ''}. Click to edit this pattern.`;
      item.classList.toggle('is-editing', name === state.pattern);
      return item;
    }));
    if (root.ownerDocument.activeElement !== orderTransposeInput) orderTransposeInput.value = String(state.order >= 0 ? orderTranspose(order[state.order]) : 0);
    orderTransposeInput.disabled = state.order < 0;
  }
  function render(force = false) {
    fixState();
    const list = tracks(), track = currentTrack();
    trackSelect.replaceChildren(...list.map((t, i) => option(String(i), String(t?.id ?? `Track ${i + 1}`))));
    trackSelect.value = String(state.track); trackSelect.disabled = !list.length;
    const names = track?.patterns && typeof track.patterns === 'object' ? Object.keys(track.patterns) : [];
    patternSelect.replaceChildren(...names.map(name => option(name, name)));
    patternSelect.value = state.pattern; patternSelect.disabled = !names.length;
    if (root.ownerDocument.activeElement !== octave) octave.value = String(state.octave);
    if (root.ownerDocument.activeElement !== advance) advance.value = String(state.advance);
    renderOrder();
    const data = steps();
    empty.hidden = !!data.length;
    empty.textContent = !list.length ? 'No tracks to edit. Add a track in the JSON source.' : 'This track has no patterns yet: press New.';
    for (const control of [...toolbar.querySelectorAll('button'), ...orderBar.querySelectorAll('button'), ...ops.querySelectorAll('button')]) control.disabled = !track;
    // Rebuild rows only when the pattern itself changed, so focus and scroll
    // survive edits elsewhere in the project.
    const key = `${state.track}/${state.pattern}/${JSON.stringify(data)}`;
    if (force || key !== gridKey) {
      gridKey = key;
      const hadFocus = grid.contains(root.ownerDocument.activeElement);
      cells = []; let beat = 0;
      const rows = data.slice(0, MAX_ROWS).map((raw, r) => {
        const step = raw && typeof raw === 'object' ? raw : {};
        const row = el('div', `se-row${step.note === '.' ? ' se-rest' : ''}`); row.setAttribute('role', 'row'); row.setAttribute('aria-rowindex', String(r + 2));
        const head = el('div', 'se-cell se-step', `${String(r + 1).padStart(3, '0')} ${formatNumber(beat)}`); head.setAttribute('role', 'rowheader');
        head.title = `Step ${r + 1}, ${formatNumber(beat)} beats into the pattern`;
        row.append(head); beat += Number.isFinite(step.beats) ? step.beats : 0;
        cells.push(COLUMNS.map((column, c) => {
          const cell = el('div', `se-cell se-${column}`, cellText(step, column));
          cell.setAttribute('role', 'gridcell'); cell.id = `${uid}-${r}-${c}`; cell.dataset.row = String(r); cell.dataset.col = String(c);
          if ((column === 'velocity' || column === 'gate') && !Number.isFinite(step[column])) { cell.classList.add('se-default'); cell.title = `Default ${LABELS[column]}`; }
          if (column === 'fx' && step.fx) cell.title = formatFx(step.fx);
          row.append(cell); return cell;
        }));
        return row;
      });
      body.replaceChildren(...rows);
      if (data.length > MAX_ROWS) body.append(el('div', 'se-empty', `Showing the first ${MAX_ROWS} of ${data.length} steps.`));
      grid.setAttribute('aria-rowcount', String(Math.min(MAX_ROWS, data.length) + 1)); grid.setAttribute('aria-colcount', String(COLUMNS.length + 1));
      grid.hidden = !data.length;
      if (hadFocus && !editing) { paintCursor(); focusCell(); return; }
    }
    paintCursor();
  }

  return {
    setProject(next, saved = {}) {
      project = next;
      if (saved && typeof saved === 'object') state = { ...state, ...saved };
      if (!editing) render();
    },
    // Follow the score view: edit the pattern of a track's order entry.
    // Not while any editor control has focus (playback follow would move it).
    select({ track, order, row }) {
      if (!project || editing || shell.contains(root.ownerDocument.activeElement)) return;
      const entry = tracks()[track]?.order?.[order], pattern = orderPattern(entry) || state.pattern;
      const moved = track !== state.track || pattern !== state.pattern;
      persist({ track, order, pattern, ...(Number.isInteger(row) ? { row } : moved ? { row: 0 } : {}) });
      anchor = null; render(moved);
    },
    focus: focusCell,
    destroy() { shell.remove(); root.classList.remove('score-editor'); },
  };
}
