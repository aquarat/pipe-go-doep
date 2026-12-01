import { createScoreView } from './score-view.js';
import { createScoreEditor } from './score-editor.js';
import { createAutomationEditor } from './automation-editor.js';
import { planMeters, localInputValue, createMeterBuffer } from './cv-model.js';
import { createHistory } from './history.js';
import { createRackView } from './rack-view.js';
import { createJSONTree } from './json-tree.js';
import { createPaneWindows } from './pane-windows.js';
import { createModuleWindows, SCOPE_MODULE_ID } from './module-windows.js';
import { normalizeLayout, setWindow, restoreQueue, pruneLayout } from './workspace-layout.js';
import { MODULES } from './rack-model.js';
import { synthRequest, runtime } from './render-client.js';
import { createTransportUI } from './transport-ui.js';
import { createRenderOptionsUI } from './render-options-ui.js';
import { trackIDs, keepsTimeline, stemRenders, renderSuffix, mutedNote } from './track-mix.js';
import { zipStored } from './zip-store.js';
import { createLiveInputUI } from './live-input-ui.js';
import { applyTake } from './live-input.js';
import { createMidiMapper, learnMapping } from './midi-map.js';
import { createMidiAccess, describeMidi } from './midi-access.js';
import { createAutomationRecordUI } from './automation-record-ui.js';
import { orderLabel } from './score-model.js';
import { createScopeView } from './scope-view.js';
import { createClipLauncher } from './clip-launcher.js';
import { probeList, probeLabels, scopeState, setProbe, setScopeMode, SCOPE_CHANNELS } from './scope-model.js';
import { materializeDefaults, editParameter, reconnectProject } from './rack-model.js';
import {
  prepareProject, atPointer, setPointer, soundSignature, readProjectState, storeProjectState,
  listSavedProjects, LAST_PROJECT_KEY, LEGACY_DRAFT_KEY, historySnapshot,
} from './project-state.js';

// Pane contents may move into another same-origin document. Keep stable element
// references so all windows still use this one project model and these handlers.
const elements = new Map(Array.from(document.querySelectorAll('[id]'), element => [element.id, element]));
const $ = id => elements.get(id) || document.getElementById(id);
const paneElements = Array.from(document.querySelectorAll('[data-pane]'));
const audio = $('audio'), editor = $('editor');
const defaultPanes = { monitor: true, score: true, rack: true, json: false, source: false };
let project = null, browserState = {}, sourceDirty = false, sourceDraft = '';
let currentSignature = '';
let wavURL = null, wavePeaks = null, rendered = null, busy = false, requestSerial = 0;
let loadSerial = 0;
let revision = 0, paneWindows = null, transport = null, liveInput = null, clipLauncher = null;
let autoRecord = null, performing = false; // automation recording; live cue mode on
// Pop-out layout of the open project; pendingWindows are saved windows the
// browser has not yet allowed us to reopen.
let layout = normalizeLayout(), pendingWindows = [], layoutSuspended = false, layoutTimer;
let settingPanes = false, editTimer, viewSaveTimer;
let storage = null;
try { storage = window.localStorage; } catch { /* Editing/rendering work without storage. */ }

function status(text, kind = '') { $('status').textContent = text; $('status').className = 'status ' + kind; }
function slug(text) { return (text || 'pipe-go-doep').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project'; }
function serialise() { return JSON.stringify(project, null, 2) + '\n'; }
function prepareWorkbenchProject(value, fallbackID) {
  const next = prepareProject(value, fallbackID);
  materializeDefaults(next);
  return next;
}
function db(value) { return value > 0 ? (20 * Math.log10(value)).toFixed(1) + ' dB' : '−∞ dB'; }

function refreshProjectMenu() {
  const select = $('saved-projects');
  const initial = document.createElement('option'); initial.value = ''; initial.textContent = 'Browser projects';
  select.replaceChildren(initial);
  if (!storage) return;
  for (const saved of listSavedProjects(storage)) {
    const option = document.createElement('option'); option.value = saved.id;
    option.textContent = saved.title + (saved.id === project?.id ? ' · current' : '');
    select.append(option);
  }
}

function saveDraft() {
  if (!project) return;
  // Native <details> toggle events are queued. Read current DOM state so an
  // immediate reload/project switch also preserves the last click.
  const panes = Object.fromEntries(paneElements.map(pane => [pane.dataset.pane, pane.open]));
  browserState = {
    ...browserState, panes, draft: serialise(), title: project.title || 'Untitled project',
    sourceDraft: sourceDirty ? sourceDraft : null, updated: Date.now(),
  };
  try {
    if (!storage) throw Error('storage unavailable');
    storeProjectState(storage, project.id, browserState);
    $('draft').textContent = sourceDirty ? 'Source edits saved · not applied' : 'Saved in this browser';
    refreshProjectMenu();
  } catch { $('draft').textContent = 'Browser storage unavailable · use Save JSON'; }
}

function persistView(name, patch) {
  if (!project) return;
  browserState[name] = { ...(browserState[name] || {}), ...patch };
  clearTimeout(viewSaveTimer);
  viewSaveTimer = setTimeout(saveDraft, 150);
}

function allowVisualEdit() {
  if (sourceDirty) {
    status('Apply or reset the pending source edits before editing project fields.', 'error');
    setPane('json', true); setPane('source', true);
    return false;
  }
  return true;
}

const tree = createJSONTree($('json-tree'), {
  onExpanded(paths) {
    if (!project) return;
    // Tree state is non-musical metadata: do not invalidate rendered audio.
    project._ui.tree_expanded = paths;
    if (!sourceDirty) editor.value = serialise();
    saveDraft();
  },
  onEdit(path, value) {
    if (!allowVisualEdit()) { tree.setProject(project); return; }
    setPointer(project, path, value);
    historyNote = { label: `${path} edit` }; syncProject();
    status('Project updated. Live playback follows edits; render to update the WAV.');
  },
  onError: message => status(message, 'error'),
});

function reveal(path) {
  setPane('json', true);
  tree.reveal(path);
  $('json-tree').ownerDocument.defaultView?.focus();
}

const scoreView = createScoreView($('score-view'), {
  onStateChange: patch => {
    persistView('score', patch);
    if ('zoom' in patch || 'scrollBeat' in patch) automationEditor.setAxis(browserState.score);
    // The pattern editor follows the occurrence/step picked in the view.
    if ('occurrenceIndex' in patch || patch.selectedStep >= 0) {
      const view = browserState.score || {};
      scoreEditor.select({ track: view.trackIndex ?? 0, order: view.occurrenceIndex ?? 0, row: view.selectedStep >= 0 ? view.selectedStep : undefined });
    }
  },
  onReveal: reveal,
  onSeek: seconds => transport?.seek(seconds),
  onScrub: (seconds, gesture) => transport?.scrub(seconds, gesture),
});
// Automation lanes under the score, on its beat axis. Edits are project
// functions through the same validated queue as the pattern editor.
const automationEditor = createAutomationEditor($('automation-editor'), {
  onEdit: (change, note) => commitScoreEdit(change, note),
  onPreview(change) {
    if (!project || sourceDirty) return;
    try { previewProject(change(project)); } catch { /* The commit reports problems. */ }
  },
  onCancelPreview: () => restorePreview(),
  onStateChange: patch => persistView('automation', patch),
  onStatus: (message, kind) => status(message, kind),
  // ● Rec on a lane: the one recorder (automation-record-ui.js) arms it from
  // the control it is cabled to (or the next MIDI CC moved); onArmChange
  // below shows the armed lane everywhere.
  onArmLane({ node, lane, armed }) { armLane({ node, lane, armed }); },
});
// Arm or disarm a lane in the shared recorder (lane editor, rack dial menu, MIDI map row).
function armLane({ node, lane, source, armed }) {
  if (armed) autoRecord?.armLane(node, lane, source);
  else if (autoRecord?.armed?.node === node && autoRecord.armed.lane === lane) autoRecord.disarm();
}
const scoreEditor = createScoreEditor($('score-editor'), {
  onEdit: commitScoreEdit, onStateChange: patch => persistView('editor', patch),
  onStatus: (message, kind) => status(message, kind),
  onPreview: (track, note, velocity) => liveInput?.preview(track, note, velocity),
});

// Undo/redo: every change that reaches syncProject is recorded as a project
// snapshot; opening a project starts a new history. historyNote names the
// next change and may coalesce repeats (knob arrow presses) into one entry.
const undoHistory = createHistory();
let historyNote = null, restoringHistory = false;
function recordHistory() {
  const note = historyNote; historyNote = null;
  if (!restoringHistory) undoHistory.record(historySnapshot(project), { label: note?.label || 'Edit', coalesce: note?.coalesce });
  showHistory();
}
function showHistory() {
  $('undo').disabled = !undoHistory.canUndo; $('redo').disabled = !undoHistory.canRedo;
  $('undo').title = undoHistory.canUndo ? `Undo ${undoHistory.undoLabel} (Ctrl/⌘+Z)` : 'Nothing to undo';
  $('redo').title = undoHistory.canRedo ? `Redo ${undoHistory.redoLabel} (Ctrl/⌘+Shift+Z or Ctrl+Y)` : 'Nothing to redo';
}
// Undo waits for score edits already typed (queued, being validated), so it
// undoes the latest of them rather than having them re-applied on top of the
// undone state, which would also discard redo.
function travel(direction) {
  scoreEdits = scoreEdits.then(() => travelNow(direction)).catch(e => status(e.message, 'error'));
}
function travelNow(direction) {
  if (!project || !allowVisualEdit()) return;
  const entry = direction < 0 ? undoHistory.undo() : undoHistory.redo();
  if (!entry) { status(direction < 0 ? 'Nothing to undo.' : 'Nothing to redo.'); return; }
  const next = JSON.parse(entry.snapshot);
  next._ui = { ...next._ui, tree_expanded: project._ui.tree_expanded };
  restoringHistory = true;
  try { project = next; syncProject(); } finally { restoringHistory = false; }
  status(`${direction < 0 ? 'Undid' : 'Redid'} ${entry.label}. Live playback follows; render to update the WAV.`, 'success');
}
$('undo').onclick = () => travel(-1); $('redo').onclick = () => travel(1);
// Text fields keep their own native undo.
const historyKeyWindows = new WeakSet();
function bindHistoryKeys(win) {
  if (!win || historyKeyWindows.has(win)) return;
  historyKeyWindows.add(win);
  win.addEventListener('keydown', event => {
    if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey) return;
    const key = event.key.toLowerCase(), redo = (key === 'z' && event.shiftKey) || (key === 'y' && !event.shiftKey);
    if (key !== 'z' && !redo) return;
    const target = event.target;
    if (target?.isContentEditable || target?.tagName === 'TEXTAREA' || (target?.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'range', 'color', 'file', 'submit', 'reset'].includes(target.type))) return;
    event.preventDefault(); travel(redo ? 1 : -1);
  });
}
bindHistoryKeys(window);

// Score editor changes are functions of the project, applied one at a time
// to the latest project, checked by the synth, then applied like any edit.
let scoreEdits = Promise.resolve();
function commitScoreEdit(change, note = {}) {
  const apply = async () => {
    if (!project || !allowVisualEdit()) return false;
    const id = project.id;
    for (let attempt = 0; attempt < 3; attempt++) {
      const base = revision;
      try {
        const candidate = change(project);
        const response = await synthRequest('validate', candidate);
        if (!response.ok) throw Error((await response.text()).trim());
        if (project?.id !== id || sourceDirty) return false;
        if (base !== revision) continue; // Something else changed the project: redo on top of it.
        // Keep the edit's own _ui changes (a lane rename moves its scope probes); only tree navigation made meanwhile is kept.
        candidate._ui = { ...candidate._ui, tree_expanded: project._ui.tree_expanded };
        historyNote = note; project = candidate; syncProject();
        status(`${note.label || 'Score edited'}. Live playback follows; render to update the WAV.`, 'success');
        return true;
      } catch (e) { if (project?.id === id) status(e.message, 'error'); return false; }
    }
    status('The project kept changing while checking the edit. Try again.', 'error');
    return false;
  };
  return (scoreEdits = scoreEdits.then(apply, apply));
}

// The scope screen element is re-parented into the rack's scope faceplate on
// every rack render, so its canvas and trace history survive rebuilds.
const scopeScreen = document.createElement('div');
scopeScreen.className = 'scope-host';
const scopeView = createScopeView(scopeScreen, {
  getPosition: () => transport?.scopePosition() ?? { frame: 0, sampleRate: 44100, playing: false, live: false },
  onStateChange: patch => persistView('scope', patch),
  onModeChange: mode => editScope(current => setScopeMode(current, mode), `Oscilloscope set to ${mode.toUpperCase()} mode.`),
});
function editScope(change, message) {
  if (!project || !allowVisualEdit()) return false;
  try {
    // Scope patching is _ui metadata: the sound signature and live engine are unchanged.
    project = change(project); historyNote = { label: 'oscilloscope change' }; syncProject();
    if (message) status(message, 'success');
    return true;
  } catch (e) { status(e.message, 'error'); return false; }
}

function moduleTitle(id) {
  if (id === SCOPE_MODULE_ID) return 'Oscilloscope';
  const node = (project?.nodes || []).find(n => n?.id === id);
  return node ? `${id} · ${(MODULES[node.type]?.title || node.type || 'module').split(' · ')[0]}` : id;
}
function moduleIDs() { return [SCOPE_MODULE_ID, ...(project?.nodes || []).map(n => n?.id).filter(id => typeof id === 'string' && id)]; }
function persistLayout(kind, id, geometry) {
  if (layoutSuspended || !project) return;
  layout = setWindow(layout, kind, id, geometry);
  browserState.windows = layout;
  clearTimeout(layoutTimer); layoutTimer = setTimeout(saveDraft, 400);
}
function windowChange(kind, id, open, geometry, reason) {
  // Reloading or leaving the page closes children: keep them in the layout.
  if (open) persistLayout(kind, id, geometry || {});
  else if (reason !== 'opener') persistLayout(kind, id, null);
}
function syncDetached() {
  rackView.setDetached(new Map(moduleWindows.ids().map(id => [id, moduleWindows.host(id)])));
  scopeView.refresh();
}
function openSavedWindow({ kind, id, geometry }) {
  return kind === 'panes' ? paneWindows.popOut(id, geometry) : !!moduleWindows.popOut(id, { title: moduleTitle(id), geometry });
}
function updateRestoreButton() {
  const restore = $('restore-windows');
  restore.hidden = !pendingWindows.length;
  restore.textContent = pendingWindows.length > 1 ? `Restore windows (${pendingWindows.length})` : 'Restore window';
}
// Browsers allow pop-ups from page load only when the site is trusted, and
// usually just one per click. Try automatically, then offer one per click.
function restoreWorkspace() {
  pendingWindows = restoreQueue(layout, { panes: paneElements.map(p => p.dataset.pane), modules: moduleIDs() });
  layout = pruneLayout(layout, { panes: paneElements.map(p => p.dataset.pane), modules: moduleIDs() });
  while (pendingWindows.length && openSavedWindow(pendingWindows[0])) pendingWindows.shift();
  updateRestoreButton();
  if (pendingWindows.length) status(`This workspace had ${pendingWindows.length} pop-out window${pendingWindows.length === 1 ? '' : 's'}. Press Restore window${pendingWindows.length === 1 ? '' : 's'} to reopen ${pendingWindows.length === 1 ? 'it' : 'them'}.`);
}
$('restore-windows').onclick = () => {
  if (!pendingWindows.length) return;
  if (openSavedWindow(pendingWindows[0])) pendingWindows.shift();
  else status('The browser blocked the pop-up. Allow pop-ups for this site to restore windows.', 'error');
  updateRestoreButton();
};

const moduleWindows = createModuleWindows({
  opener: window,
  onChange(id, open, geometry, reason) {
    windowChange('modules', id, open, geometry, reason); syncDetached();
    if (open) bindHistoryKeys(moduleWindows.host(id)?.ownerDocument.defaultView);
  },
  onLayout: () => { rackView.refreshLayout(); scopeView.refresh(); },
  onError: message => status(message, 'error'),
});

const rackView = createRackView($('rack-view'), {
  scopeScreen,
  onPopOutModule(id) {
    if (moduleWindows.isOpen(id)) { moduleWindows.focus(id); return; }
    pendingWindows = pendingWindows.filter(item => !(item.kind === 'modules' && item.id === id)); updateRestoreButton();
    if (moduleWindows.popOut(id, { title: moduleTitle(id), geometry: layout.modules[id] })) syncDetached();
  },
  onPopInModule: id => moduleWindows.dock(id),
  onProbe({ channel, ref }) {
    return editScope(current => setProbe(current, channel, ref),
      ref ? `${channel.toUpperCase()} now probes ${probeLabels(setProbe(project, channel, ref))[channel]}.` : `${channel.toUpperCase()} unplugged.`);
  },
  onStateChange: patch => persistView('rack', patch), onReveal: reveal,
  onRevealParameter({ nodeIndex, name }) {
    if (!project) return;
    const path = nodeIndex === null ? '/output/gain' : `/nodes/${nodeIndex}/params/${name}`;
    if (atPointer(project, path) === undefined) {
      if (!allowVisualEdit()) return;
      if (materializeDefaults(project)) syncProject();
    }
    if (atPointer(project, path) === undefined) { status('This control is not available in the project.', 'error'); return; }
    reveal(path);
  },
  onEditParameter(change) {
    // A dial armed for automation recording writes the lane, not its knob.
    if (autoRecord && !autoRecord.release([{ ...change, drag: true }]).length) return true;
    if (!project || !allowVisualEdit()) return false;
    try {
      project = editParameter(project, change);
      historyNote = { label: `${change.name} change`, coalesce: `param:${change.nodeIndex}:${change.name}` }; syncProject();
      status(`${change.name} updated. Live playback follows the control.`, 'success');
      return true;
    } catch (e) { status(e.message, 'error'); return false; }
  },
  onPreviewParameter(change) {
    if (!project || sourceDirty || (autoRecord && !autoRecord.capture([{ ...change, drag: true }]).length)) return;
    try { previewProject(editParameter(project, change)); }
    catch { /* Commit performs the canonical edit/error handling. */ }
  },
  // Escape on a recorded dial drops its touch; any other drag's preview is undone.
  onCancelParameter(change) { if (autoRecord) autoRecord.cancel(change); else transport?.restorePreview(); },
  async onReconnect(change) {
    if (!project || !allowVisualEdit()) return false;
    const id = project.id, base = revision;
    try {
      const candidate = reconnectProject(project, change);
      const response = await synthRequest('validate', candidate);
      if (!response.ok) throw Error((await response.text()).trim());
      if (project?.id !== id) return false;
      if (base !== revision || sourceDirty) { status('Project changed while checking the cable. Try the reconnection again.', 'error'); return false; }
      // Tree navigation is allowed while validation is in flight; retain it.
      candidate._ui = project._ui;
      historyNote = { label: 'cable change' }; project = candidate; syncProject();
      status('Cable reconnected. Live playback is updating the patch.', 'success');
      return true;
    } catch (e) { if (project?.id === id) status(e.message, 'error'); return false; }
  },
  // Rack patching aids (add/remove modules and cables, trims, macros, MIDI map edits).
  async onEditProject({ project: candidate, message }) {
    if (!project || !allowVisualEdit()) return false;
    const id = project.id, base = revision;
    try {
      const response = await synthRequest('validate', candidate);
      if (!response.ok) throw Error((await response.text()).trim());
      if (project?.id !== id) return false;
      if (base !== revision || sourceDirty) { status('Project changed while checking the edit. Try it again.', 'error'); return false; }
      // Tree navigation is allowed while validation is in flight; retain it.
      candidate._ui = { ...candidate._ui, tree_expanded: project._ui.tree_expanded };
      historyNote = { label: 'patch edit' }; project = candidate; syncProject();
      status(message || 'Patch updated.', 'success');
      return true;
    } catch (e) { if (project?.id === id) status(e.message, 'error'); return false; }
  },
  // "Automate this knob" / Edit lanes: show the lane under the score.
  onRecordLane: armLane,
  onShowAutomation({ node, lane }) {
    setPane('score', true);
    automationEditor.select({ node, lane });
  },
  onLiveTargets(list) { liveTargets = list; planLive(); },
  onLearnMode(on) { if (on) midiMapper.connect(); },
  onLearnParameter(target) {
    midiMapper.arm(target); rackView.setMidiLearn(midiMapper.armed);
    if (midiMapper.armed) status(`MIDI learn: move a control on your MIDI controller to map ${target.node}.${target.name}.`);
  },
  onError: message => status(message, 'error'),
});

// One Web MIDI connection for the page and its popped-out windows: the live
// input strip plays its notes, the mapper takes its CCs.
const midiAccess = createMidiAccess({ navigator: window.navigator, storage, secure: window.isSecureContext });

// MIDI CC mapping: learn, and CCs moving rack controls through the dial-drag
// preview path, committed once the controller has been idle briefly.
const midiMapper = createMidiMapper({
  access: midiAccess,
  onAccess(ok) {
    const { text } = describeMidi(midiAccess.state);
    if (!ok) status(`MIDI learn needs MIDI access. ${text}`, 'error');
    else if (!midiMapper.armed) status(`${text} MIDI learn: click a dial or macro, then move a control.`);
  },
  getProject: () => project && !sourceDirty ? project : null,
  onLearn(mapping) {
    rackView.setMidiLearn(null);
    try {
      project = learnMapping(project, mapping); historyNote = { label: 'MIDI learn' }; syncProject();
      status(`CC ${mapping.cc} now controls ${mapping.node}.${mapping.param} (${mapping.min} to ${mapping.max}). Edit the range in the rack's MIDI map.`, 'success');
    } catch (e) { status(e.message, 'error'); }
  },
  onPreview(changes) {
    changes = autoRecord ? autoRecord.capture(changes) : changes;
    if (!changes.length) return;
    rackView.showParameters(changes);
    try { previewProject(changes.reduce(editParameter, project)); }
    catch { /* Commit performs the canonical edit/error handling. */ }
  },
  onCommit(changes) {
    changes = autoRecord ? autoRecord.release(changes) : changes;
    if (!changes.length) return;
    try {
      // A controller burst commits when idle; bursts close together are one undo step.
      project = changes.reduce(editParameter, project);
      historyNote = { label: 'MIDI control', coalesce: `midi:${changes.map(c => `${c.nodeIndex}.${c.name}`).sort().join(',')}` }; syncProject();
      status(`MIDI set ${changes.map(c => `${project.nodes[c.nodeIndex]?.id}.${c.name} ${c.value}`).join(', ')}.`, 'success');
    } catch (e) { restorePreview(); status(e.message, 'error'); }
  },
});

// Live previews go through the automation recorder, which composes them with
// a running pass (held lane, recorded touches) so the two never fight.
function previewProject(candidate) { if (autoRecord) autoRecord.preview(candidate); else transport?.previewProject(candidate); }
function restorePreview() { if (autoRecord) autoRecord.restore(); else transport?.restorePreview(); }

paneWindows = createPaneWindows({
  panes: paneElements.filter(pane => pane.classList.contains('pane')),
  onLayout: refreshPane,
  onError: message => status(message, 'error'),
  onChange(name, detached, geometry, reason) {
    if (typeof detached !== 'boolean') { saveDraft(); return; }
    if (detached) { pendingWindows = pendingWindows.filter(item => !(item.kind === 'panes' && item.id === name)); updateRestoreButton(); }
    windowChange('panes', name, detached, geometry, reason);
  },
});

// Live LEDs on patched rack knobs: the summed value (knob + cable) at the
// audible position. Automation lanes and constants are computed here from the
// song position; other sources are read from engine input probes on the scope
// channels the oscilloscope is not using. Repainted at most ~30 times a second.
let liveTargets = [], meterPlan = { local: [], probes: [] }, meterFrame = 0, meterAt = 0, meterShown = new Map();
const meterBuffer = createMeterBuffer();
function planLive() {
  const scopeProbes = project ? probeList(project) : [], used = new Set(scopeProbes.map(p => p.channel));
  const previous = meterPlan;
  meterPlan = project ? planMeters(project, liveTargets, SCOPE_CHANNELS.filter(c => !used.has(c))) : { local: [], probes: [] };
  transport?.setProbes([...scopeProbes, ...meterPlan.probes.map(({ channel, node, port, direction }) => ({ channel, node, port, direction }))]);
  // LEDs no longer metered go dark.
  const keep = new Set([...meterPlan.local, ...meterPlan.probes].map(m => `${m.nodeIndex}/${m.port}`));
  const off = [...previous.local, ...previous.probes].filter(m => !keep.has(`${m.nodeIndex}/${m.port}`)).map(m => ({ nodeIndex: m.nodeIndex, name: m.port, value: null }));
  if (off.length) rackView.showLive(off);
  meterShown = new Map();
  scheduleMeters();
}
function scheduleMeters() { if (!meterFrame && (meterPlan.local.length || meterPlan.probes.length)) meterFrame = requestAnimationFrame(paintMeters); }
// Animates only while the transport plays; otherwise one paint per change
// (project, visible dials, playhead moves such as seeks and scrubs).
function paintMeters(now) {
  meterFrame = 0;
  if (!project || (!meterPlan.local.length && !meterPlan.probes.length)) return;
  if (now - meterAt < 33) { scheduleMeters(); return; }
  {
    meterAt = now;
    const position = transport?.scopePosition() ?? { frame: 0, sampleRate: 44100, playing: false, live: false };
    const beat = position.frame / (position.sampleRate || 44100) * (Number(project.bpm) || 120) / 60, changes = [];
    const show = (nodeIndex, name, value) => {
      const key = `${nodeIndex}/${name}`;
      if (meterShown.get(key) !== value) { meterShown.set(key, value); changes.push({ nodeIndex, name, value }); }
    };
    for (const source of meterPlan.local) show(source.nodeIndex, source.port, localInputValue(project, source, beat));
    for (const probe of meterPlan.probes) show(probe.nodeIndex, probe.port, position.playing && position.live ? meterBuffer.valueAt(probe.channel, position.frame) : null);
    if (changes.length) rackView.showLive(changes);
    if (position.playing) scheduleMeters();
  }
}
function probeForScope(block) {
  meterBuffer.push(block);
  // Meter channels are not oscilloscope inputs: hide them from the scope.
  const meters = new Set(meterPlan.probes.map(p => p.channel));
  scopeView.push(meters.size ? { ...block, channels: block.channels.map(c => meters.has(c) ? '' : c) } : block);
}

transport = createTransportUI($('transport'), {
  audio, wave: $('wave'), onTime: seconds => { scoreView.setTime(seconds); automationEditor.setTime(seconds); scheduleMeters(); },
  onError: message => status(message, 'error'),
  onStateChange: patch => { persistView('transport', patch); if ('loop' in patch || 'start' in patch || 'end' in patch) automationEditor.setLoop(transportLoop()); },
  canPlay: () => !!project && allowVisualEdit(),
  renderedMatches: () => rendered?.id === project?.id && rendered.signature === currentSignature,
  renderedNote: () => rendered?.muted || '',
  onProbe: probeForScope, onProbeReset: () => { scopeView.reset(); meterBuffer.reset(); },
  onPlayState: playing => { liveInput?.transportPlaying(playing); autoRecord?.transportPlaying(playing); scheduleMeters(); },
  onClips: state => clipLauncher?.setClips(state),
});

// Live cue mode: the clip launcher sends cues through the live transport.
clipLauncher = createClipLauncher($('clip-launcher'), {
  onPerform: on => { const ok = transport.setPerformance(on); performing = on && ok; return ok; },
  onCue: cues => transport.cue(cues),
});

// Automation recording: control moves during playback written into a lane.
// Other panes arm lanes with autoRecord.armLane(node, lane, source).
autoRecord = createAutomationRecordUI($('automation-record'), {
  transport, midi: midiAccess, isPerforming: () => performing,
  canRecord: () => !!project && allowVisualEdit(), // raw CC sources (rack edits check this themselves)
  onPreview: candidate => transport.previewProject(candidate),
  onRestore: () => transport.restorePreview(),
  onCommit({ project: candidate, message }) {
    // One undo step per pass. The merge keeps the lane schema (sorted
    // beats, values in range, point limits), so no engine round trip.
    if (!project || candidate.id !== project.id) return;
    historyNote = { label: 'automation recording' }; project = candidate; syncProject();
    status(message, 'success');
  },
  // A dial being recorded shows the value heard, then its knob part again.
  onShowRecording({ nodeIndex, name, value, knob }) {
    rackView.showRecording([{ nodeIndex, name, value }]);
    if (value === null && typeof knob === 'number') rackView.showParameters([{ nodeIndex, name, value: knob }]);
  },
  onArmChange(armed) {
    automationEditor.setArmed(armed ? [`${armed.node}.${armed.lane}`] : []);
    rackView.setRecordArmed(armed);
    if (armed) status(`${armed.node}.${armed.lane} armed: moves of ${armed.source.cc === null ? 'the next MIDI CC' : armed.source.cc !== undefined ? `CC ${armed.source.cc}` : `${armed.source.node}.${armed.source.param}`} while the transport plays are recorded into it.`);
  },
  onStatus: message => status(message), onError: message => status(message, 'error'),
});

const renderControls = createRenderOptionsUI(document, { transport, onStems: () => renderStems() });

liveInput = createLiveInputUI($('live-input'), {
  transport, available: window.isSecureContext && typeof AudioWorkletNode !== 'undefined',
  onError: message => status(message, 'error'), onStatus: message => status(message, 'success'),
  midi: midiAccess,
  onDownload: bytes => downloadBlob(new Blob([bytes], { type: 'audio/midi' }), slug(project?.title) + '-take.mid'),
  async onWriteTake(take) {
    if (!project || !allowVisualEdit()) return;
    const id = project.id, base = revision;
    try {
      const { project: candidate, pattern, previousOrder } = applyTake(project, take.track, take.steps, take.beats);
      const response = await synthRequest('validate', candidate);
      if (!response.ok) throw Error((await response.text()).trim());
      if (project?.id !== id) return;
      if (base !== revision || sourceDirty) { status('The project changed while checking the take. Write it again.', 'error'); return; }
      candidate._ui = project._ui;
      historyNote = { label: 'take write' }; project = candidate; syncProject(); liveInput.takeWritten();
      status(`Take written to ${take.track} as pattern ${pattern}, which is now its whole order. The earlier order was ${previousOrder.map(orderLabel).join(', ')}; those patterns are still in the track.`, 'success');
    } catch (e) { if (project?.id === id) status(e.message, 'error'); }
  },
});
// Reconnect without a prompt when MIDI permission is already granted.
void midiAccess.restore();

function transportLoop() { const t = browserState.transport || {}; return { enabled: !!t.loop, start: Number(t.start) || 0, end: Number(t.end) || 0 }; }
function refreshPane(name) {
  if (name === 'rack') { rackView.refreshLayout(); scopeView.refresh(); }
  if (name === 'score') {
    scoreView.refreshLayout(); automationEditor.refreshLayout();
  }
  bindHistoryKeys($(`${name}-pane`)?.ownerDocument.defaultView);
  if (name === 'monitor') { drawWave(); transport?.refresh(); liveInput?.refresh(); }
}
function setPane(name, open) {
  const pane = $(`${name}-pane`);
  if (!pane) return;
  pane.open = open;
  browserState.panes = { ...(browserState.panes || {}), [name]: open };
  saveDraft();
  if (open) requestAnimationFrame(() => refreshPane(name));
}
function restorePanes() {
  settingPanes = true;
  for (const [name, defaultOpen] of Object.entries(defaultPanes)) {
    const saved = browserState.panes?.[name];
    $(`${name}-pane`).open = typeof saved === 'boolean' ? saved : defaultOpen;
  }
  settingPanes = false;
  requestAnimationFrame(() => { scoreView.refreshLayout(); automationEditor.refreshLayout(); rackView.refreshLayout(); drawWave(); });
}
for (const pane of paneElements) {
  pane.addEventListener('toggle', () => {
    if (settingPanes || !project) return;
    const name = pane.dataset.pane;
    browserState.panes = { ...(browserState.panes || {}), [name]: pane.open };
    saveDraft();
    if (pane.open) refreshPane(name);
  });
}

function markRenderState() {
  if (!rendered) { $('render-state').textContent = 'Awaiting render'; return; }
  const same = rendered.id === project?.id && rendered.signature === currentSignature;
  // A mute-only render keeps the score's timeline, so it still plays through
  // the transport, but every label says which tracks are missing.
  const muted = rendered.muted ? ` · ${rendered.muted}` : '';
  $('render-state').textContent = rendered.ranged ? `Rendered range${muted} · WAV player only` : same ? `Rendered${muted} · ready to play` : 'Edited · render to update';
}
function updateSourceStatus() {
  $('source-status').textContent = sourceDirty ? 'Unapplied edits' : 'Matches project';
  $('apply-source').disabled = $('revert-source').disabled = !sourceDirty;
}
function syncProject({ redrawTree = true } = {}) {
  if (!project) return;
  revision++;
  currentSignature = soundSignature(project);
  $('title').textContent = project.title || 'Untitled project';
  $('project-id').textContent = project.id;
  $('project-id').title = 'Project UUID: ' + project.id;
  $('metadata').textContent = `${project.bpm ?? '?'} BPM / ${project.sample_rate ?? '?'} Hz / ${(project.tracks || []).length} tracks`;
  const seconds = Number(project.beats || 0) * 60 / Number(project.bpm || 120);
  $('description').textContent = `${project.beats ?? '?'} beats · ${seconds.toFixed(1)}s + ${project.tail_seconds || 0}s tail`;
  $('tempo').value = project.bpm || 120;
  $('score-count').textContent = `${Array.isArray(project.tracks) ? project.tracks.length : 0} tracks · ${project.beats ?? '?'} beats`;
  $('patch-count').textContent = `${Array.isArray(project.nodes) ? project.nodes.length : 0} modules · ${Array.isArray(project.connections) ? project.connections.length : 0} cables`;
  if (!sourceDirty) editor.value = serialise();
  if (redrawTree) tree.setProject(project);
  scoreView.setProject(project, browserState.score || {});
  scoreEditor.setProject(project, browserState.editor || {});
  automationEditor.setProject(project, browserState.automation || {});
  automationEditor.setAxis(browserState.score || null); automationEditor.setLoop(transportLoop());
  rackView.setProject(project, browserState.rack || {});
  // MIDI learn is keyed by project and node id: a switch, undo or removal that loses the node disarms it.
  if (midiMapper.validate()) { rackView.setMidiLearn(null); status('MIDI learn cancelled: the armed control is no longer in the project.'); }
  const ids = new Set(moduleIDs());
  for (const id of moduleWindows.ids()) if (!ids.has(id)) moduleWindows.dock(id);
  transport?.setProject(project, browserState.transport || {});
  liveInput?.setProject(project);
  autoRecord?.setProject(project);
  clipLauncher?.setProject(project);
  const scope = scopeState(project);
  planLive();
  scopeView.setInputs({ ...scope, labels: probeLabels(project), unresolved: [] });
  markRenderState(); updateSourceStatus(); recordHistory(); saveDraft();
}

function clearAudio() {
  transport?.pause();
  requestSerial++;
  audio.pause(); audio.removeAttribute('src'); audio.load();
  if (wavURL) URL.revokeObjectURL(wavURL);
  wavURL = null; wavePeaks = null; rendered = null;
  $('download').removeAttribute('href'); $('download').setAttribute('aria-disabled', 'true');
  for (const id of ['peak', 'rms', 'clipped']) $(id).textContent = '—';
  scoreView.setTime(0); drawWave();
}

function openProject(value, { restoreDraft = false, fallbackID } = {}) {
  clearTimeout(editTimer);
  clearTimeout(viewSaveTimer);
  if (project) saveDraft();
  let next = prepareWorkbenchProject(value, fallbackID);
  let saved = storage ? readProjectState(storage, next.id) : {};
  if (restoreDraft && saved.draft) {
    try { next = prepareWorkbenchProject(JSON.parse(saved.draft), next.id); }
    catch { status('The saved draft could not be read; opening the supplied project.', 'error'); saved = {}; }
  }
  if (project?.id !== next.id) {
    // Closing another project's windows is not a layout change for it.
    layoutSuspended = true; paneWindows?.dockAll(); moduleWindows.dockAll(); layoutSuspended = false;
    clearAudio();
  }
  const switching = project?.id !== next.id;
  project = next; browserState = saved;
  if (switching) { layout = normalizeLayout(saved.windows); browserState.windows = layout; pendingWindows = []; }
  scopeView.setView(browserState.scope || {});
  sourceDirty = restoreDraft && typeof saved.sourceDraft === 'string';
  sourceDraft = sourceDirty ? saved.sourceDraft : '';
  editor.value = sourceDirty ? sourceDraft : serialise();
  restorePanes(); syncProject();
  undoHistory.reset(historySnapshot(project)); showHistory();
  if (switching) restoreWorkspace();
}

async function loadExample() {
  const token = ++loadSerial;
  try {
    const response = await fetch('/examples/' + encodeURIComponent($('examples').value));
    if (!response.ok) throw Error(await response.text());
    const value = await response.json();
    if (token !== loadSerial) return;
    openProject(value, { restoreDraft: true });
    status('Project opened. Press Play for live audio, or Render audio to export a WAV.');
  } catch (e) { if (token === loadSerial) status(e.message, 'error'); }
}
$('load').onclick = loadExample;
$('saved-projects').onchange = () => {
  const id = $('saved-projects').value;
  if (!id || !storage) return;
  ++loadSerial;
  try { const saved = readProjectState(storage, id); openProject(JSON.parse(saved.draft), { restoreDraft: true }); status('Restored browser project.'); }
  catch (e) { status(e.message, 'error'); }
};
$('import').onclick = () => $('file').click();
$('file').onchange = async () => {
  const file = $('file').files[0]; if (!file) return;
  const token = ++loadSerial;
  try {
    if (file.size > 2 * 1024 * 1024) throw Error('JSON file exceeds 2 MiB.');
    const value = JSON.parse(await file.text());
    if (token !== loadSerial) return;
    openProject(value); status('Opened ' + file.name);
  } catch (e) { if (token === loadSerial) status(e.message, 'error'); }
  $('file').value = '';
};

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
$('save').onclick = () => {
  if (!project) return;
  if (sourceDirty) { status('Apply or reset source edits before exporting the project.', 'error'); return; }
  downloadBlob(new Blob([serialise()], { type: 'application/json' }), slug(project.title) + '.json');
};
$('collapse-tree').onclick = () => tree.collapseAll();
$('apply-tempo').onclick = () => {
  if (!project || !allowVisualEdit()) return;
  const tempo = Number($('tempo').value);
  if (!Number.isFinite(tempo) || tempo < 1 || tempo > 1000) { status('Tempo must be between 1 and 1000 BPM.', 'error'); return; }
  project.bpm = tempo; historyNote = { label: 'tempo change' }; syncProject(); status('Tempo updated. Render to hear the change.');
};

editor.addEventListener('input', () => {
  sourceDraft = editor.value; sourceDirty = sourceDraft !== serialise();
  updateSourceStatus(); clearTimeout(editTimer); editTimer = setTimeout(saveDraft, 200);
});
editor.addEventListener('keydown', e => {
  if (e.key === 'Tab') {
    e.preventDefault(); editor.setRangeText('  ', editor.selectionStart, editor.selectionEnd, 'end');
    editor.dispatchEvent(new Event('input'));
  }
});
$('revert-source').onclick = () => {
  sourceDirty = false; sourceDraft = ''; editor.value = serialise(); updateSourceStatus(); saveDraft();
  status('Source reset to the current project.');
};
async function applySource() {
  if (!project || !sourceDirty) return true;
  const originID = project.id, sourceText = editor.value;
  try {
    const next = prepareWorkbenchProject(JSON.parse(sourceText), project.id);
    const response = await synthRequest('validate', next);
    if (!response.ok) throw Error((await response.text()).trim());
    if (project?.id !== originID || editor.value !== sourceText) return false;
    sourceDirty = false; sourceDraft = '';
    if (next.id !== project.id) { ++loadSerial; openProject(next); }
    else { historyNote = { label: 'source edit' }; project = next; syncProject(); }
    status('Source applied. Score and rack updated.', 'success');
    return true;
  } catch (e) { status(e.message, 'error'); return false; }
}
$('apply-source').onclick = applySource;

function drawWave() {
  const canvas = $('wave'), rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const ratio = canvas.ownerDocument.defaultView?.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * ratio); canvas.height = Math.round(rect.height * ratio);
  const ctx = canvas.getContext('2d'); ctx.scale(ratio, ratio);
  const w = rect.width, h = rect.height;
  ctx.strokeStyle = '#2c3a35'; ctx.beginPath(); ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2); ctx.stroke();
  if (!wavePeaks) { ctx.fillStyle = '#7a8e82'; ctx.font = '10px monospace'; ctx.fillText('RENDER A PROJECT TO VIEW AUDIO', 12, h / 2 - 10); return; }
  ctx.strokeStyle = '#c3f47b';
  for (let i = 0; i < w; i++) {
    const peak = wavePeaks[Math.min(wavePeaks.length - 1, Math.floor(i / w * wavePeaks.length))];
    ctx.beginPath(); ctx.moveTo(i, h / 2 - peak * h * .46); ctx.lineTo(i, h / 2 + peak * h * .46); ctx.stroke();
  }
}
function analyseWave(buffer) {
  const data = new DataView(buffer), frames = (buffer.byteLength - 44) / 4, buckets = 1200;
  wavePeaks = new Float32Array(buckets);
  for (let b = 0; b < buckets; b++) {
    for (let i = Math.floor(b * frames / buckets); i < Math.floor((b + 1) * frames / buckets); i++) {
      wavePeaks[b] = Math.max(wavePeaks[b], Math.abs(data.getInt16(44 + i * 4, true)) / 32768, Math.abs(data.getInt16(46 + i * 4, true)) / 32768);
    }
  }
  drawWave();
}
async function request(action) {
  if (busy || !project) return;
  if (sourceDirty) { status('Apply or reset source edits before validating or rendering.', 'error'); setPane('json', true); setPane('source', true); return; }
  busy = true; $('render').disabled = $('validate').disabled = true; renderControls.setBusy(true);
  const token = ++requestSerial, snapshot = structuredClone(project);
  status(action === 'render' ? 'Rendering the signal graph…' : 'Checking project and patch…');
  try {
    // A range or repeats render has its own timeline, so the transport must
    // not play it in time with the score: give it a signature of its own.
    const options = action === 'render' ? renderControls.current() : {};
    const signature = soundSignature(snapshot) + (keepsTimeline(options) ? '' : '|' + JSON.stringify(options));
    const response = await synthRequest(action, snapshot, options);
    if (!response.ok) throw Error((await response.text()).trim());
    if (token !== requestSerial) return;
    if (action === 'validate') { status('Valid project, module controls, ports and signal graph.', 'success'); return; }
    const stats = JSON.parse(response.headers.get('X-Render-Stats')), buffer = await response.arrayBuffer();
    if (token !== requestSerial) return;
    audio.pause(); audio.removeAttribute('src'); audio.load(); if (wavURL) URL.revokeObjectURL(wavURL);
    wavURL = URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' })); audio.src = wavURL; audio.volume = .65;
    rendered = { id: snapshot.id, signature, bpm: snapshot.bpm, ranged: !keepsTimeline(options), muted: mutedNote(options.mute) };
    $('download').href = wavURL; $('download').download = slug(snapshot.title) + renderSuffix(options) + '.wav'; $('download').setAttribute('aria-disabled', 'false');
    $('peak').textContent = db(stats.peak); $('rms').textContent = db(stats.rms); $('clipped').textContent = stats.clipped_samples;
    markRenderState(); analyseWave(buffer); transport?.renderedReady();
    status(`${stats.seconds.toFixed(2)}s rendered in ${stats.render_seconds.toFixed(2)}s · ${(stats.seconds / stats.render_seconds).toFixed(1)}× realtime. ${rendered.muted ? `Rendered with ${rendered.muted}. ` : ''}${rendered.ranged ? 'Play the range in the WAV player.' : 'Press play to listen.'}` + (stats.clipped_samples ? ' Lower output.gain to avoid clipping.' : ''), stats.clipped_samples ? 'error' : 'success');
  } catch (e) { if (token === requestSerial) status(e.message, 'error'); }
  finally { busy = false; $('render').disabled = $('validate').disabled = false; renderControls.setBusy(false); }
}
// One WAV per unmuted track (every other track muted) with the same range and
// repeats, downloaded as one stored ZIP.
async function renderStems() {
  if (busy || !project) return;
  if (sourceDirty) { status('Apply or reset source edits before rendering.', 'error'); return; }
  busy = true; $('render').disabled = $('validate').disabled = true; renderControls.setBusy(true);
  const token = ++requestSerial, snapshot = structuredClone(project), name = slug(snapshot.title);
  try {
    const options = renderControls.current(), jobs = stemRenders(trackIDs(snapshot), options);
    if (!jobs.length) throw Error('No unmuted tracks to render as stems.');
    const suffix = renderSuffix({ ...options, mute: [] }), files = [];
    for (const [i, job] of jobs.entries()) {
      status(`Rendering stem ${i + 1} of ${jobs.length}: ${job.track}…`);
      const response = await synthRequest('render', snapshot, job.options);
      if (!response.ok) throw Error(`${job.track}: ${(await response.text()).trim()}`);
      files.push({ name: `${name}-${job.track}${suffix}.wav`, data: new Uint8Array(await response.arrayBuffer()) });
      if (token !== requestSerial) return;
    }
    downloadBlob(new Blob(zipStored(files), { type: 'application/zip' }), `${name}-stems${suffix}.zip`);
    status(`Rendered ${files.length} stem${files.length === 1 ? '' : 's'}: ${jobs.map(job => job.track).join(', ')}.`, 'success');
  } catch (e) { if (token === requestSerial) status(e.message, 'error'); }
  finally { busy = false; $('render').disabled = $('validate').disabled = false; renderControls.setBusy(false); }
}
$('render').onclick = () => request('render'); $('validate').onclick = () => request('validate');
window.addEventListener('resize', drawWave);
window.addEventListener('pagehide', event => {
  layoutSuspended = true;
  paneWindows?.dockAll(); moduleWindows.dockAll(); saveDraft();
  if (event.persisted) layoutSuspended = false;
  if (event.persisted) transport?.pause(); else { liveInput?.destroy(); autoRecord?.destroy(); midiMapper.destroy(); midiAccess.destroy(); transport?.destroy(); }
});

(async () => {
  const token = ++loadSerial;
  try {
    const response = await fetch('/examples/index.json'); if (!response.ok) throw Error(await response.text());
    const names = await response.json();
    if (token !== loadSerial) return;
    $('examples').replaceChildren(...names.map(name => { const option = document.createElement('option'); option.value = name; option.textContent = name.replace('.json', ''); return option; }));
    const last = storage?.getItem(LAST_PROJECT_KEY), saved = last && readProjectState(storage, last);
    if (saved?.draft) { openProject(JSON.parse(saved.draft), { restoreDraft: true }); status('Restored project and browser workspace.'); }
    else {
      const legacy = storage?.getItem(LEGACY_DRAFT_KEY);
      if (legacy) {
        try { openProject(JSON.parse(legacy)); status('Migrated your existing draft to a UUID project.'); }
        catch { await loadExample(); status('The old draft is still in browser storage but could not be opened. An example is loaded.', 'error'); }
      } else if (names.length) await loadExample();
      else status('No examples found. Open a JSON project.');
    }
    refreshProjectMenu();
  } catch (e) { status(e.message, 'error'); }
})();

// The static build ships sw.js, which keeps a copy of every file so the
// workbench opens without a network. The native Go workbench renders on its
// server and has no sw.js: it removes any worker a static build left on the
// same address, so a stored static copy never answers for the native server.
runtime().then(renderer => {
  if (!('serviceWorker' in navigator)) return;
  if (renderer === 'wasm') {
    navigator.serviceWorker.register('/sw.js').catch(() => { /* Online use is unaffected. */ });
  } else {
    navigator.serviceWorker.getRegistrations()
      .then(registrations => Promise.all(registrations.map(registration => registration.unregister())))
      .catch(() => {});
  }
}).catch(() => {});
