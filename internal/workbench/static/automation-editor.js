// Automation lane editor: the lanes of one `automation` node as rows on the
// song's beat axis (shared with the score view when "Follow score" is on),
// with the playhead and the transport's loop range. Edits are functions of
// the project handed to onEdit (the workbench validates and applies them like
// the pattern editor's), so undo/redo and live playback follow. A point drag
// previews locally (and through onPreview) and commits once on release.
import {
  CURVES, laneSamples, laneValue, pointsOf, snapBeat, insertPoint, deletePoints, setCurve, movePoints, pointsInBox,
  copyPoints, pastePoints, automationNodes, laneTargets, editLanePoints, addAutomationNode, addLane, renameLane,
  removeLane, setLaneRange, MIN_GAP,
} from './automation-model.js';
import { freeInputs, addConnection, removeModule } from './rack-model.js';

const SNAPS = [[0, 'Off'], [0.125, '1/32'], [0.25, '1/16'], [0.5, '1/8'], [1, 'Beat'], [2, '1/2 bar'], [4, 'Bar']];
const LANE_HEIGHT = 76, PAD = 7, HIT = 7, MIN_ZOOM = 4, MAX_ZOOM = 160;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
const finite = (value, fallback) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const fmt = value => String(Number(Number(value).toPrecision(5)));
const ns = 'http://www.w3.org/2000/svg';

export function createAutomationEditor(root, { onEdit = () => false, onPreview = () => {}, onCancelPreview = () => {}, onStateChange = () => {}, onStatus = () => {}, onSeek = () => {}, onArmLane = null } = {}) {
  let project = null, state = { follow: true, snap: 0.25, zoom: 32, scrollBeat: 0 }, axis = null, loop = { enabled: false, start: 0, end: 0 };
  // Armed lanes ("node.lane") for automation recording; the recorder itself lives elsewhere (onArmLane).
  let armed = new Set(), stale = false, queued = null, inflight = 0;
  let seconds = 0, destroyed = false, frame = 0, observer = null, observedWindow = null, restoring = false;
  // Selection lives in one lane: {lane: index, indices: Set, cursor: index}. clip is the page-local clipboard.
  let selection = { lane: -1, indices: new Set(), cursor: -1 }, clip = null, preview = null, gesture = null, rows = [], width = 600;
  const cleanup = [];
  const doc = () => root.ownerDocument, win = () => root.ownerDocument.defaultView;
  const el = (tag, cls, text) => { const e = doc().createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const svg = (tag, cls) => { const e = doc().createElementNS(ns, tag); if (cls) e.setAttribute('class', cls); return e; };
  const listen = (target, type, handler, options) => { target.addEventListener(type, handler, options); cleanup.push(() => target.removeEventListener(type, handler, options)); };
  const button = (label, title, action, cls = '') => { const b = el('button', `ae-button ${cls}`.trim(), label); b.type = 'button'; b.title = title; b.addEventListener('click', action); return b; };
  const persist = patch => { Object.assign(state, patch); if (!restoring && !destroyed) onStateChange(patch); };
  const bpm = () => finite(project?.bpm, 120);

  root.classList.add('automation-editor');
  const details = el('details', 'ae-panel'); details.open = true;
  const summary = el('summary', 'ae-summary');
  const summaryTitle = el('strong', '', 'Automation'), summaryMeta = el('span', 'ae-meta');
  summary.append(summaryTitle, summaryMeta); details.append(summary);
  listen(details, 'toggle', () => { persist({ open: details.open }); if (details.open) refreshLayout(); });
  const toolbar = el('div', 'ae-toolbar'); toolbar.setAttribute('role', 'toolbar'); toolbar.setAttribute('aria-label', 'Automation tools');
  const nodeSelect = el('select'); nodeSelect.setAttribute('aria-label', 'Automation module');
  const newNode = button('New module', 'Add an automation module with one lane', () => addModuleNow());
  const newLane = button('Add lane', 'Add a lane (an output) to this automation module', () => addLaneNow());
  const dropNode = button('Remove module', 'Remove this automation module, its lanes and their cables', () => {
    const auto = current(); if (!auto) return;
    const id = auto.id;
    void structural(p => removeModule(p, p.nodes.findIndex(n => n?.id === id && n.type === 'automation')).project, 'remove automation module');
  });
  const snapSelect = el('select'); snapSelect.setAttribute('aria-label', 'Snap points to');
  for (const [value, label] of SNAPS) { const o = el('option', '', label); o.value = value; snapSelect.append(o); }
  const curveSelect = el('select'); curveSelect.setAttribute('aria-label', 'Curve of the selected segments');
  { const o = el('option', '', 'Curve…'); o.value = ''; curveSelect.append(o); }
  for (const curve of CURVES) { const o = el('option', '', curve); o.value = curve; curveSelect.append(o); }
  const removePoints = button('Delete', 'Delete the selected points (Delete)', () => deleteSelected());
  const copy = button('Copy', 'Copy the selected points (Ctrl/⌘+C)', () => copySelected());
  const paste = button('Paste', 'Paste at the playhead (Ctrl/⌘+V)', () => pasteAtPlayhead());
  const zoomLabel = el('label', 'ae-field', 'Zoom '), zoom = el('input'); zoom.type = 'range'; zoom.min = MIN_ZOOM; zoom.max = MAX_ZOOM; zoom.step = 2;
  zoom.setAttribute('aria-label', 'Automation zoom, pixels per beat'); zoomLabel.append(zoom);
  const followLabel = el('label', 'ae-field'), follow = el('input'); follow.type = 'checkbox';
  followLabel.append(follow, ' Follow score'); followLabel.title = 'Use the score view\'s zoom and scroll so lanes line up with the piano rolls';
  const snapLabel = el('label', 'ae-field', 'Snap '); snapLabel.append(snapSelect);
  toolbar.append(nodeSelect, newNode, newLane, dropNode, snapLabel, curveSelect, removePoints, copy, paste, zoomLabel, followLabel);
  const lanesBox = el('div', 'ae-lanes');
  const scroller = el('div', 'ae-scroll'), scrollSpace = el('div', 'ae-scroll-space'); scroller.append(scrollSpace);
  scroller.setAttribute('aria-label', 'Scroll the automation lanes'); scroller.tabIndex = -1;
  const scrollRow = el('div', 'ae-scroll-row'); scrollRow.append(el('span'), scroller);
  const footer = el('div', 'ae-footer');
  const info = el('span', 'ae-info'); info.setAttribute('role', 'status');
  const beatLabel = el('label', 'ae-field', 'Beat '), beatInput = el('input'); beatInput.type = 'number'; beatInput.step = 'any'; beatInput.min = 0; beatInput.setAttribute('aria-label', 'Selected point beat'); beatLabel.append(beatInput);
  const valueLabel = el('label', 'ae-field', 'Value '), valueInput = el('input'); valueInput.type = 'number'; valueInput.step = 'any'; valueInput.setAttribute('aria-label', 'Selected point value'); valueLabel.append(valueInput);
  footer.append(info, beatLabel, valueLabel);
  const help = el('p', 'ae-help', 'Click a lane to add a point · drag points (Shift: off the grid) · drag empty space to box-select · lane focused: ←/→ select points (Shift extends), ↑/↓ value (Shift fine, PgUp/PgDn coarse), Alt+←/→ move by the snap, Insert adds at the playhead, Delete removes, C cycles the curve, Ctrl/⌘+A/C/X/V, +/− zoom, Esc clears.');
  const body = el('div', 'ae-body'); body.append(toolbar, lanesBox, scrollRow, footer, help);
  details.append(body); root.replaceChildren(details);

  // ---- model helpers --------------------------------------------------------
  const autos = () => project ? automationNodes(project) : [];
  const current = () => autos().find(n => n.id === state.node) || autos()[0] || null;
  const laneOf = index => current()?.lanes[index] || null;
  const range = lane => ({ min: finite(lane?.min, 0), max: finite(lane?.max, 1) > finite(lane?.min, 0) ? lane.max : finite(lane?.min, 0) + 1 });
  const zoomNow = () => state.follow && axis ? clamp(finite(axis.zoom, 32), 0.000001, MAX_ZOOM) : clamp(finite(state.zoom, 32), MIN_ZOOM, MAX_ZOOM);
  const scrollNow = () => Math.max(0, state.follow && axis ? finite(axis.scrollBeat, 0) : finite(state.scrollBeat, 0));
  const extent = () => {
    const last = Math.max(0, ...(current()?.lanes || []).flatMap(lane => pointsOf(lane).map(p => p.beat)));
    return Math.max(16, finite(project?.beats, 16), last + 4);
  };
  const xOf = beat => (beat - scrollNow()) * zoomNow();
  const beatOf = x => x / zoomNow() + scrollNow();
  const yOf = (lane, value) => { const { min, max } = range(lane); return PAD + (1 - (value - min) / (max - min)) * (LANE_HEIGHT - 2 * PAD); };
  const valueOf = (lane, y) => { const { min, max } = range(lane); return clamp(min + (1 - (y - PAD) / (LANE_HEIGHT - 2 * PAD)) * (max - min), min, max); };
  const grid = () => finite(state.snap, 0.25);
  const nudgeBeat = () => grid() || 0.25;
  const playheadBeat = () => seconds * bpm() / 60;
  const tidy = value => Number(value.toPrecision(10));

  // Commit a change of the current node's lane `laneIndex` built from the latest
  // project. Points are named by the beats they had when the user acted
  // (`beats`), never by index: an undo or another edit queued meanwhile cannot
  // redirect the change to other points. pointsEdit(points, indices) gets their
  // indices in the latest lane.
  //
  // Edits queue up while earlier ones validate, so the editor keeps the points
  // its queued edits will produce (`queued`) and the next keypress resolves
  // against those, not against the project shown before the queue settles.
  function commit(laneIndex, pointsEdit, note, after, beats = []) {
    const auto = current(), lane = laneOf(laneIndex);
    if (!auto || !lane) return Promise.resolve(false);
    const nodeID = auto.id, laneID = lane.id;
    let expected;
    try {
      const base = viewPoints(lane).map(q => ({ ...q })), at = beats.map(beat => base.findIndex(q => q.beat === beat));
      if (at.includes(-1)) throw Error('Those automation points changed meanwhile; select them again.');
      const result = pointsEdit(base, at);
      expected = Array.isArray(result) ? result : result.points;
    } catch (error) { onStatus(error.message, 'error'); return Promise.resolve(false); }
    const change = p => {
      const nodeIndex = (Array.isArray(p.nodes) ? p.nodes : []).findIndex(n => n?.id === nodeID && n.type === 'automation');
      const index = (p.nodes[nodeIndex]?.lanes || []).findIndex(l => l?.id === laneID);
      if (index < 0) throw Error(`Lane ${nodeID}.${laneID} is gone.`);
      return editLanePoints(p, nodeIndex, index, points => {
        const indices = beats.map(beat => points.findIndex(q => q.beat === beat));
        if (indices.includes(-1)) throw Error('Those automation points changed meanwhile; select them again.');
        return pointsEdit(points, indices);
      });
    };
    if (!inflight) { try { change(project); } catch (error) { onStatus(error.message, 'error'); return Promise.resolve(false); } }
    queued = { node: nodeID, lane: laneID, points: expected }; inflight++;
    return Promise.resolve(onEdit(change, note)).then(ok => {
      inflight--;
      if (!ok) queued = null; // Later queued edits then resolve against the applied project.
      if (!inflight) { queued = null; if (!preview && !gesture) render(); }
      if (ok && after) after();
      return ok;
    });
  }
  function viewPoints(lane) { return queued && queued.node === current()?.id && queued.lane === lane?.id ? queued.points : pointsOf(lane); }
  function structural(change, label) {
    try { change(project); } catch (error) { onStatus(error.message, 'error'); return Promise.resolve(false); }
    return Promise.resolve(onEdit(change, { label }));
  }
  function select(laneIndex, indices, cursor = [...indices].at(-1) ?? -1) {
    selection = { lane: laneIndex, indices: new Set(indices), cursor };
    paintSelection();
  }

  // ---- toolbar actions ------------------------------------------------------
  function addModuleNow() {
    let id = '';
    void structural(p => { const added = addAutomationNode(p); id = added.id; return addLane(added.project, added.index, { id: 'lane', min: 0, max: 1 }).project; }, 'add automation module')
      .then(ok => { if (ok) { persist({ node: id }); render(); } });
  }
  function addLaneNow() {
    const auto = current();
    if (!auto) { addModuleNow(); return; }
    const nodeIndex = auto.index;
    void structural(p => addLane(p, nodeIndex, { id: 'lane', min: 0, max: 1 }).project, 'add automation lane');
  }
  function deleteSelected() {
    if (selection.lane < 0 || !selection.indices.size) { onStatus('Select points to delete.'); return; }
    const indices = [...selection.indices], lane = selection.lane;
    void commit(lane, deletePoints, { label: 'delete automation points' }, () => select(lane, [], Math.min(indices[0], viewPoints(laneOf(lane)).length - 1)), beatsOf(lane, indices));
  }
  function copySelected(cut = false) {
    const lane = laneOf(selection.lane);
    if (!lane || !selection.indices.size) { onStatus('Select points to copy.'); return; }
    clip = copyPoints(viewPoints(lane), [...selection.indices], range(lane));
    onStatus(`Copied ${clip.points.length} point${clip.points.length === 1 ? '' : 's'}${cut ? ' (cut)' : ''}. Paste goes to the playhead.`);
    if (cut) deleteSelected();
  }
  function pasteAtPlayhead() {
    const laneIndex = selection.lane >= 0 ? selection.lane : 0, lane = laneOf(laneIndex);
    if (!clip || !lane) { onStatus(clip ? 'Add a lane to paste into.' : 'Copy points first.'); return; }
    const at = grid() ? snapBeat(playheadBeat(), grid()) : playheadBeat();
    let indices = [];
    void commit(laneIndex, points => { const r = pastePoints(points, clip, at, range(lane)); indices = r.indices; return r.points; }, { label: 'paste automation points' }, () => select(laneIndex, indices));
  }
  function setCurveSelected(curve) {
    if (selection.lane < 0 || !selection.indices.size) { onStatus('Select the points whose following segment should change.'); return; }
    const indices = [...selection.indices], lane = selection.lane;
    void commit(lane, (points, at) => setCurve(points, at, curve), { label: `${curve} automation curve` }, () => select(lane, indices, selection.cursor), beatsOf(lane, indices));
  }
  function addPointAt(laneIndex, beat, value) {
    const lane = laneOf(laneIndex);
    if (!lane) return;
    let index = -1;
    void commit(laneIndex, points => { const r = insertPoint(points, { beat: tidy(beat), value: tidy(value) }, range(lane)); index = r.index; return r.points; }, { label: 'add automation point' }, () => select(laneIndex, [index]));
  }
  // Repeated nudges of the same points are one undo step; other points start a new one.
  let nudged = null, nudges = 0;
  function nudge(laneIndex, dBeat, dValue) {
    const indices = [...selection.indices].sort((a, b) => a - b);
    if (!indices.length) return;
    const lane = laneOf(laneIndex), auto = current(), beats = beatsOf(laneIndex, indices);
    const moved = movePoints(viewPoints(lane), indices, { dBeat, ...range(lane) });
    const same = nudged && nudged.lane === `${auto.id}.${lane.id}` && nudged.beats.join() === beats.join();
    if (!same) nudges++;
    nudged = { lane: `${auto.id}.${lane.id}`, beats: indices.map(i => moved.points[i].beat) };
    void commit(laneIndex, (points, at) => movePoints(points, at, { dBeat, dValue, ...range(lane) }).points,
      { label: 'nudge automation points', coalesce: `automation:${auto.id}:${lane.id}:nudge:${nudges}` }, () => select(laneIndex, indices, selection.cursor), beats);
  }
  const beatsOf = (laneIndex, indices) => { const points = viewPoints(laneOf(laneIndex)); return indices.map(i => points[i]?.beat).filter(b => b !== undefined); };

  listen(nodeSelect, 'change', () => { persist({ node: nodeSelect.value }); selection = { lane: -1, indices: new Set(), cursor: -1 }; render(); });
  listen(snapSelect, 'change', () => persist({ snap: Number(snapSelect.value) }));
  listen(curveSelect, 'change', () => { const curve = curveSelect.value; curveSelect.value = ''; if (curve) setCurveSelected(curve); });
  listen(zoom, 'input', () => { persist({ zoom: Number(zoom.value), follow: false }); follow.checked = false; layout(); });
  listen(follow, 'change', () => { persist({ follow: follow.checked }); layout(); });
  listen(scroller, 'scroll', () => {
    if (restoring) return;
    persist({ scrollBeat: scroller.scrollLeft / zoomNow(), follow: false }); follow.checked = false; schedule();
  }, { passive: true });
  function editField(input, apply) {
    listen(input, 'change', () => {
      const lane = laneOf(selection.lane), index = selection.cursor;
      if (!lane || !viewPoints(lane)[index] || input.value === '') { paintSelection(); return; }
      apply(lane, index, Number(input.value));
    });
  }
  editField(beatInput, (lane, index, beat) => {
    const old = viewPoints(lane)[index].beat, laneIndex = selection.lane;
    void commit(laneIndex, (points, at) => movePoints(points, at, { dBeat: beat - old }).points, { label: 'move automation point' }, () => select(laneIndex, [index]), [old]);
  });
  editField(valueInput, (lane, index, value) => {
    const laneIndex = selection.lane;
    void commit(laneIndex, (points, [at]) => points.map((p, i) => i === at ? { ...p, value } : p), { label: 'set automation value' }, () => select(laneIndex, [index]), [viewPoints(lane)[index].beat]);
  });

  // ---- rendering ------------------------------------------------------------
  function renderToolbar() {
    const list = autos();
    nodeSelect.replaceChildren(...list.map(n => { const o = el('option', '', `${n.id} · ${n.lanes.length} lane${n.lanes.length === 1 ? '' : 's'}`); o.value = n.id; return o; }));
    if (!list.length) { const o = el('option', '', 'No automation module'); o.value = ''; nodeSelect.append(o); }
    const auto = current();
    nodeSelect.value = auto?.id || ''; nodeSelect.disabled = !list.length;
    newLane.disabled = !auto || auto.lanes.length >= 8; dropNode.disabled = !auto;
    snapSelect.value = String(grid()); zoom.value = String(clamp(zoomNow(), MIN_ZOOM, MAX_ZOOM)); follow.checked = !!state.follow;
    summaryMeta.textContent = list.length ? `${list.reduce((n, a) => n + a.lanes.length, 0)} lanes in ${list.length} module${list.length === 1 ? '' : 's'}` : 'none · right-click a rack knob → Automate this knob';
  }
  function makeRow(lane, laneIndex) {
    const auto = current(), row = el('div', 'ae-lane'); row.dataset.lane = lane.id;
    const head = el('div', 'ae-lane-head');
    const name = el('input', 'ae-lane-id'); name.value = lane.id; name.setAttribute('aria-label', `Lane ${lane.id} name (its output port)`); name.spellcheck = false;
    name.addEventListener('change', () => { const nodeIndex = auto.index; void structural(p => renameLane(p, nodeIndex, laneIndex, name.value.trim()), 'rename automation lane').then(ok => { if (!ok) name.value = lane.id; }); });
    const bound = key => {
      const input = el('input', 'ae-lane-bound'); input.type = 'number'; input.step = 'any'; input.value = lane[key]; input.setAttribute('aria-label', `Lane ${lane.id} ${key}`);
      input.addEventListener('change', () => {
        const nodeIndex = auto.index, next = { min: lane.min, max: lane.max, [key]: Number(input.value) };
        void structural(p => setLaneRange(p, nodeIndex, laneIndex, next), `automation lane ${key}`).then(ok => { if (!ok) input.value = lane[key]; });
      });
      const label = el('label', 'ae-field', key); label.append(input); return label;
    };
    const remove = button('✕', `Remove lane ${lane.id} and its cables`, () => { const nodeIndex = auto.index; void structural(p => removeLane(p, nodeIndex, laneIndex).project, 'remove automation lane'); }, 'ae-lane-remove');
    if (auto.lanes.length <= 1) { remove.disabled = true; remove.title = `${auto.id} needs at least one lane; use Remove module to delete it`; }
    remove.setAttribute('aria-label', remove.title);
    const targets = laneTargets(project, auto.id, lane.id);
    const target = el('div', 'ae-lane-targets');
    if (targets.length) target.textContent = `→ ${targets.map(t => t.to).join(', ')}`;
    else {
      const patch = el('select'); patch.setAttribute('aria-label', `Patch lane ${lane.id} to an input`);
      const none = el('option', '', 'Patch to…'); none.value = ''; patch.append(none);
      for (const ref of freeInputs(project)) if (!ref.startsWith(`${auto.id}.`)) { const o = el('option', '', ref); o.value = ref; patch.append(o); }
      patch.addEventListener('change', () => { const to = patch.value; if (to) void structural(p => addConnection(p, `${auto.id}.${lane.id}`, to), 'patch automation lane'); });
      target.append(patch);
    }
    const bounds = el('div', 'ae-lane-bounds'); bounds.append(bound('min'), bound('max'), remove);
    if (onArmLane) {
      const key = `${auto.id}.${lane.id}`, on = armed.has(key);
      const arm = button('● Rec', `Arm ${lane.id} to record knob or MIDI CC moves while the transport plays`, () => onArmLane({ node: auto.id, lane: lane.id, armed: !armed.has(key) }), 'ae-lane-arm');
      arm.setAttribute('aria-pressed', String(on)); arm.setAttribute('aria-label', `Record into lane ${lane.id}`);
      row.classList.toggle('is-armed', on); bounds.append(arm);
    }
    head.append(name, bounds, target);
    const plot = svg('svg', 'ae-plot'); plot.setAttribute('height', LANE_HEIGHT); plot.setAttribute('tabindex', '0'); plot.setAttribute('role', 'application');
    // Keys typed in a lane are the editor's: live input's computer keys stay quiet.
    plot.setAttribute('data-keyboard-owner', '');
    plot.setAttribute('aria-roledescription', 'automation lane');
    plot.dataset.lane = lane.id;
    const layers = { grid: svg('path', 'ae-grid'), bars: svg('path', 'ae-bars'), end: svg('rect', 'ae-past-end'), loop: svg('rect', 'ae-loop'), curve: svg('path', 'ae-curve'), points: svg('g', 'ae-points'), box: svg('rect', 'ae-box'), playhead: svg('line', 'ae-playhead') };
    plot.append(layers.end, layers.loop, layers.grid, layers.bars, layers.curve, layers.points, layers.box, layers.playhead);
    layers.box.style.display = 'none';
    row.append(head, plot);
    const item = { lane, laneIndex, row, plot, layers };
    plot.addEventListener('pointerdown', event => pointerDown(event, item));
    plot.addEventListener('keydown', event => keyDown(event, item));
    plot.addEventListener('focus', () => { if (selection.lane !== laneIndex) select(laneIndex, [], pointsOf(lane).length ? 0 : -1); });
    return item;
  }
  function render() {
    if (destroyed) return;
    stale = false;
    gesture?.cancel();
    renderToolbar();
    const auto = current(), focused = rows.find(r => r.plot === doc().activeElement)?.lane.id;
    rows = (auto?.lanes || []).map(makeRow);
    if (!auto) lanesBox.replaceChildren(el('p', 'ae-empty', project ? 'No automation yet. Right-click (or Shift+F10) a rack knob and choose Automate this knob, or press New module. An automation module\'s lanes are outputs you cable to any input; under score format 2 the cable adds to the knob.' : 'Open a project.'));
    else if (!rows.length) lanesBox.replaceChildren(el('p', 'ae-empty', `${auto.id} has no lanes. Press Add lane.`));
    else lanesBox.replaceChildren(...rows.map(r => r.row));
    if (selection.lane >= rows.length) selection = { lane: -1, indices: new Set(), cursor: -1 };
    if (focused) rows.find(r => r.lane.id === focused)?.plot.focus({ preventScroll: true });
    layout();
  }
  function schedule() { if (!frame && !destroyed) frame = win().requestAnimationFrame(() => { frame = 0; draw(); }); }
  function layout() {
    if (destroyed) return;
    const first = rows[0]?.plot;
    width = Math.max(120, first?.getBoundingClientRect().width || scroller.clientWidth || 600);
    scrollSpace.style.width = `${Math.ceil(extent() * zoomNow())}px`;
    restoring = true; scroller.scrollLeft = scrollNow() * zoomNow(); restoring = false;
    zoom.value = String(clamp(zoomNow(), MIN_ZOOM, MAX_ZOOM));
    draw();
  }
  function draw() {
    const b0 = beatOf(0), b1 = beatOf(width), z = zoomNow();
    // Beat lines when they are at least 6 px apart, bar lines always (4-beat guides like the score).
    let beats = '', bars = '';
    const stepBeat = z >= 6 ? 1 : 4;
    for (let b = Math.max(0, Math.floor(b0 / stepBeat) * stepBeat); b <= b1; b += stepBeat) {
      const x = xOf(b).toFixed(1), line = `M${x} 0V${LANE_HEIGHT}`;
      if (b % 4 === 0) bars += line; else beats += line;
    }
    const end = finite(project?.beats, 0), endX = clamp(xOf(end), 0, width);
    for (const item of rows) {
      const { lane, layers, plot } = item, points = preview?.lane === item.laneIndex ? preview.points : viewPoints(lane);
      plot.setAttribute('width', width); plot.setAttribute('viewBox', `0 0 ${width} ${LANE_HEIGHT}`);
      layers.grid.setAttribute('d', beats); layers.bars.setAttribute('d', bars);
      layers.end.setAttribute('x', endX); layers.end.setAttribute('width', Math.max(0, width - endX)); layers.end.setAttribute('height', LANE_HEIGHT);
      layers.loop.style.display = loop.enabled && loop.end > loop.start ? '' : 'none';
      layers.loop.setAttribute('x', xOf(loop.start)); layers.loop.setAttribute('width', Math.max(0, (loop.end - loop.start) * z)); layers.loop.setAttribute('height', LANE_HEIGHT);
      const shaped = { ...lane, points };
      layers.curve.setAttribute('d', laneSamples(shaped, Math.max(0, b0), Math.max(b1, 0.001), Math.max(2 / z, 1 / 64)).map(([b, v], i) => `${i ? 'L' : 'M'}${xOf(b).toFixed(1)} ${yOf(lane, v).toFixed(1)}`).join(''));
      const dots = [];
      points.forEach((p, i) => {
        if (p.beat < b0 - 1 || p.beat > b1 + 1) return;
        const dot = svg('circle', 'ae-point'); dot.setAttribute('cx', xOf(p.beat).toFixed(1)); dot.setAttribute('cy', yOf(lane, p.value).toFixed(1)); dot.setAttribute('r', 4.5);
        dot.dataset.index = i; if (p.curve) dot.dataset.curve = p.curve;
        const title = svg('title'); title.textContent = `beat ${fmt(p.beat)} · ${fmt(p.value)} · ${p.curve || 'linear'} to the next point`; dot.append(title);
        dots.push(dot);
      });
      layers.points.replaceChildren(...dots);
      const count = points.length;
      plot.setAttribute('aria-label', `Lane ${lane.id}, ${fmt(range(lane).min)} to ${fmt(range(lane).max)}, ${count} point${count === 1 ? '' : 's'}${laneTargets(project, current().id, lane.id).length ? ', patched to ' + laneTargets(project, current().id, lane.id).map(t => t.to).join(', ') : ', not patched'}`);
    }
    paintPlayhead(); paintSelection();
  }
  function paintPlayhead() {
    const x = xOf(playheadBeat());
    for (const { layers } of rows) { layers.playhead.setAttribute('x1', x); layers.playhead.setAttribute('x2', x); layers.playhead.setAttribute('y2', LANE_HEIGHT); layers.playhead.style.display = x >= 0 && x <= width ? '' : 'none'; }
  }
  function paintSelection() {
    for (const item of rows) {
      const mine = selection.lane === item.laneIndex;
      item.row.classList.toggle('is-active', mine);
      for (const dot of item.layers.points.children) {
        const i = Number(dot.dataset.index);
        dot.classList.toggle('is-selected', mine && selection.indices.has(i));
        dot.classList.toggle('is-cursor', mine && selection.cursor === i);
      }
    }
    const lane = laneOf(selection.lane), points = preview?.lane === selection.lane ? preview.points : viewPoints(lane), point = points[selection.cursor];
    const n = selection.indices.size;
    info.textContent = !lane ? 'Select a lane.' : n > 1 ? `${lane.id}: ${n} points selected` : point ? `${lane.id}: point ${selection.cursor + 1} of ${points.length} · ${point.curve || 'linear'} to the next` : `${lane.id}: ${points.length} points · value at the playhead ${fmt(laneValue(lane, playheadBeat()))}`;
    const editable = !!point && n <= 1;
    beatInput.disabled = valueInput.disabled = !editable;
    if (editable && doc().activeElement !== beatInput) beatInput.value = fmt(point.beat);
    if (editable && doc().activeElement !== valueInput) valueInput.value = fmt(point.value);
    if (!editable) { beatInput.value = ''; valueInput.value = ''; }
    if (lane) { valueInput.min = range(lane).min; valueInput.max = range(lane).max; }
    for (const b of [removePoints, copy]) b.disabled = !n;
    curveSelect.disabled = !n; paste.disabled = !clip || !rows.length;
  }

  // ---- pointer gestures -----------------------------------------------------
  function localPoint(event, plot) { const r = plot.getBoundingClientRect(); return { x: event.clientX - r.left, y: event.clientY - r.top }; }
  function hitPoint(item, x, y, points) {
    let best = -1, distance = HIT;
    points.forEach((p, i) => { const d = Math.hypot(xOf(p.beat) - x, yOf(item.lane, p.value) - y); if (d <= distance) { distance = d; best = i; } });
    return best;
  }
  function startGesture(event, target, move, finish) {
    const w = target.ownerDocument.defaultView, pointer = event.pointerId;
    let done = false;
    const end = (cancelled, e) => {
      if (done) return; done = true;
      w.removeEventListener('pointermove', moving); w.removeEventListener('pointerup', up); w.removeEventListener('pointercancel', cancel);
      w.removeEventListener('keydown', key, true); w.removeEventListener('blur', cancel);
      if (target.hasPointerCapture?.(pointer)) target.releasePointerCapture(pointer);
      gesture = null; finish(cancelled, e);
      if (stale && !preview && !destroyed) { stale = false; render(); }
    };
    const moving = e => { if (e.pointerId === pointer) move(e); };
    const up = e => { if (e.pointerId === pointer) end(false, e); };
    const cancel = () => end(true);
    const key = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); cancel(); } };
    gesture = { cancel };
    w.addEventListener('pointermove', moving); w.addEventListener('pointerup', up); w.addEventListener('pointercancel', cancel);
    w.addEventListener('keydown', key, true); w.addEventListener('blur', cancel);
    try { target.setPointerCapture(pointer); } catch { /* Synthetic events in tests. */ }
    event.preventDefault();
  }
  function pointerDown(event, item) {
    if (event.button !== 0 || gesture || destroyed || !project) return;
    item.plot.focus({ preventScroll: true });
    const start = localPoint(event, item.plot), points = viewPoints(item.lane), hit = hitPoint(item, start.x, start.y, points);
    const additive = event.shiftKey || event.ctrlKey || event.metaKey;
    if (hit >= 0) {
      // Point: select (Shift/Ctrl toggles), then drag the selection.
      let indices = selection.lane === item.laneIndex ? new Set(selection.indices) : new Set();
      if (additive) { if (indices.has(hit)) indices.delete(hit); else indices.add(hit); }
      else if (!indices.has(hit)) indices = new Set([hit]);
      select(item.laneIndex, indices, hit);
      if (!indices.has(hit)) return;
      const moving = [...indices], { min, max } = range(item.lane), scale = (max - min) / (LANE_HEIGHT - 2 * PAD);
      let dragged = false, result = null, previewFrame = 0, dValue = 0;
      startGesture(event, item.plot, e => {
        const now = localPoint(e, item.plot);
        if (!dragged && Math.hypot(now.x - start.x, now.y - start.y) < 3) return;
        dragged = true; item.plot.classList.add('is-dragging');
        dValue = (start.y - now.y) * scale;
        result = movePoints(points, moving, { dBeat: (now.x - start.x) / zoomNow(), dValue, grid: e.shiftKey ? 0 : grid(), anchor: hit, min, max });
        preview = { lane: item.laneIndex, points: result.points }; draw();
        if (!previewFrame) previewFrame = win().requestAnimationFrame(() => { previewFrame = 0; if (preview && gesture) sendPreview(item, preview.points); });
      }, cancelled => {
        win().cancelAnimationFrame(previewFrame); item.plot.classList.remove('is-dragging');
        if (!dragged) return;
        if (cancelled || !result) { preview = null; draw(); onCancelPreview(); return; }
        const dBeat = result.dBeat;
        // One commit, so the whole drag is one undo step; the preview stays until it settles.
        void commit(item.laneIndex, (latest, at) => movePoints(latest, at, { dBeat, dValue, min, max }).points, { label: 'move automation points' }, null, moving.map(i => points[i].beat))
          .then(ok => { preview = null; if (!ok) onCancelPreview(); render(); select(item.laneIndex, moving, hit); });
      });
      return;
    }
    // Empty space: click adds a point, drag draws a selection box.
    let dragged = false;
    const box = item.layers.box;
    startGesture(event, item.plot, e => {
      const now = localPoint(e, item.plot);
      if (!dragged && Math.hypot(now.x - start.x, now.y - start.y) < 3) return;
      dragged = true; box.style.display = '';
      box.setAttribute('x', Math.min(start.x, now.x)); box.setAttribute('y', Math.min(start.y, now.y));
      box.setAttribute('width', Math.abs(now.x - start.x)); box.setAttribute('height', Math.abs(now.y - start.y));
    }, (cancelled, e) => {
      box.style.display = 'none';
      if (cancelled) return;
      const now = localPoint(e, item.plot);
      if (!dragged) {
        const beat = e.shiftKey || !grid() ? Math.max(0, beatOf(start.x)) : snapBeat(beatOf(start.x), grid());
        addPointAt(item.laneIndex, beat, valueOf(item.lane, start.y));
        return;
      }
      const found = pointsInBox(points, { beat0: beatOf(start.x), beat1: beatOf(now.x), value0: valueOf(item.lane, start.y), value1: valueOf(item.lane, now.y) });
      const keep = additive && selection.lane === item.laneIndex ? [...selection.indices] : [];
      select(item.laneIndex, [...keep, ...found], found.at(-1) ?? selection.cursor);
      onStatus(`${found.length} point${found.length === 1 ? '' : 's'} selected.`);
    });
  }
  function sendPreview(item, points) {
    const auto = current(); if (!auto) return;
    const nodeIndex = auto.index, laneID = item.lane.id;
    try { onPreview(p => editLanePoints(p, nodeIndex, (p.nodes[nodeIndex]?.lanes || []).findIndex(l => l?.id === laneID), () => points)); }
    catch { /* The commit reports problems. */ }
  }

  // ---- keyboard -------------------------------------------------------------
  function keyDown(event, item) {
    const points = viewPoints(item.lane), mod = event.ctrlKey || event.metaKey, key = event.key;
    const { min, max } = range(item.lane), span = max - min;
    if (mod && !event.altKey) {
      const k = key.toLowerCase();
      if (k === 'a') { event.preventDefault(); select(item.laneIndex, points.map((_, i) => i), 0); return; }
      if (k === 'c') { event.preventDefault(); copySelected(); return; }
      if (k === 'x') { event.preventDefault(); copySelected(true); return; }
      if (k === 'v') { event.preventDefault(); if (selection.lane !== item.laneIndex) select(item.laneIndex, []); pasteAtPlayhead(); return; }
      return; // Ctrl/⌘+Z etc. reach the workbench's undo.
    }
    const step = { ArrowLeft: -1, ArrowRight: 1 }[key];
    if (step && event.altKey) {
      event.preventDefault();
      if (selection.lane === item.laneIndex) nudge(item.laneIndex, step * (event.shiftKey ? MIN_GAP * 16 : nudgeBeat()), 0);
      return;
    }
    if (step || key === 'Home' || key === 'End') {
      event.preventDefault();
      if (!points.length) return;
      const from = selection.lane === item.laneIndex ? selection.cursor : -1;
      const to = key === 'Home' ? 0 : key === 'End' ? points.length - 1 : clamp(from < 0 ? (step > 0 ? 0 : points.length - 1) : from + step, 0, points.length - 1);
      const indices = event.shiftKey && from >= 0 ? [...selection.indices, to] : [to];
      select(item.laneIndex, indices, to);
      const p = points[to];
      if (p && (xOf(p.beat) < 0 || xOf(p.beat) > width)) { persist({ scrollBeat: Math.max(0, p.beat - width / zoomNow() / 3), follow: false }); layout(); }
      return;
    }
    const vertical = { ArrowUp: 1, ArrowDown: -1, PageUp: 10, PageDown: -10 }[key];
    if (vertical) {
      event.preventDefault();
      if (selection.lane === item.laneIndex && selection.indices.size) nudge(item.laneIndex, 0, vertical * span * (event.shiftKey ? 0.001 : 0.01));
      return;
    }
    if (key === 'Delete' || key === 'Backspace') { event.preventDefault(); if (selection.lane === item.laneIndex) deleteSelected(); return; }
    if (key === 'Insert' || key === 'Enter') {
      event.preventDefault();
      const beat = grid() ? snapBeat(playheadBeat(), grid()) : playheadBeat();
      addPointAt(item.laneIndex, beat, laneValue(item.lane, beat));
      return;
    }
    if (key === 'Escape') { if (selection.indices.size) { event.preventDefault(); event.stopPropagation(); select(item.laneIndex, [], selection.cursor); } return; }
    if (key === 'c' || key === 'C') {
      event.preventDefault();
      if (selection.lane !== item.laneIndex || !selection.indices.size) return;
      const now = points[selection.cursor]?.curve || 'linear';
      setCurveSelected(CURVES[(CURVES.indexOf(now) + 1) % CURVES.length]);
      return;
    }
    if (key === '+' || key === '=' || key === '-') {
      event.preventDefault();
      persist({ zoom: clamp(zoomNow() * (key === '-' ? 1 / 1.25 : 1.25), MIN_ZOOM, MAX_ZOOM), follow: false }); layout();
    }
  }

  function refreshLayout() {
    if (destroyed) return;
    const w = win();
    if (observedWindow !== w) {
      observer?.disconnect(); if (frame) observedWindow?.cancelAnimationFrame(frame); frame = 0;
      observedWindow = w; observer = typeof w.ResizeObserver === 'function' ? new w.ResizeObserver(() => layout()) : null;
      observer?.observe(lanesBox);
    }
    layout();
  }
  refreshLayout();

  return {
    setProject(next, saved = {}) {
      if (destroyed) return;
      project = next && typeof next === 'object' ? next : null;
      restoring = true;
      const view = object(saved);
      state = { follow: view.follow !== false, snap: SNAPS.some(([v]) => v === view.snap) ? view.snap : 0.25, zoom: clamp(finite(view.zoom, 32), MIN_ZOOM, MAX_ZOOM), scrollBeat: Math.max(0, finite(view.scrollBeat, 0)), node: typeof view.node === 'string' ? view.node : '', open: view.open !== false };
      details.open = state.open;
      restoring = false;
      // During a gesture (an undo or another pane's edit arriving mid-drag) the
      // redraw waits for the release; the drag commits by the grabbed points' beats.
      if (!preview && !gesture) render(); else stale = true;
    },
    /** The score view's axis ({zoom, scrollBeat}); used while Follow score is on. */
    setAxis(next) { axis = next ? { zoom: next.zoom, scrollBeat: next.scrollBeat } : null; if (state.follow) layout(); },
    /** Lanes armed for recording: iterable of "node.lane" (or {node, lane}). */
    setArmed(list) { armed = new Set([...(list || [])].map(x => typeof x === 'string' ? x : `${x?.node}.${x?.lane}`)); if (!preview && !gesture) render(); else stale = true; },
    setLoop(next) { loop = { enabled: !!next?.enabled, start: finite(next?.start, 0), end: finite(next?.end, 0) }; schedule(); },
    setTime(time) { seconds = finite(time, 0); paintPlayhead(); if (selection.lane >= 0 && selection.cursor < 0) paintSelection(); },
    /** Show a module (and focus one of its lanes), e.g. after "Automate this knob". */
    select({ node, lane } = {}) {
      if (destroyed) return;
      if (node && node !== state.node) { persist({ node }); selection = { lane: -1, indices: new Set(), cursor: -1 }; }
      details.open = true; persist({ open: true });
      render();
      const item = rows.find(r => r.lane.id === lane) || rows[0];
      if (item) {
        root.scrollIntoView?.({ block: 'nearest' });
        item.plot.focus({ preventScroll: true });
        select(item.laneIndex, pointsOf(item.lane).length ? [0] : [], pointsOf(item.lane).length ? 0 : -1);
      }
    },
    refreshLayout,
    get state() { return { ...state }; },
    destroy() { destroyed = true; gesture?.cancel(); observer?.disconnect(); if (frame) win().cancelAnimationFrame(frame); cleanup.forEach(f => f()); root.replaceChildren(); root.classList.remove('automation-editor'); },
  };
}
