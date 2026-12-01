// Clip launcher for live cue mode (docs/live-mode.md): a grid of tracks ×
// patterns, M8 live mode / Ableton session style. Cues go to onCue; the
// engine's reported clip state comes back through setClips. The model
// helpers are pure and exported for node tests.
import { orderPattern } from './score-model.js';

export const QUANTIZE = [
  ['pattern', 'Pattern end'], ['now', 'Immediately'], ['1', 'Next beat'], ['2', 'Next 2 beats'],
  ['4', 'Next bar (4 beats)'], ['8', 'Next 8 beats'], ['16', 'Next 16 beats'],
];
const MAX_SCENES = 64;

/** Tracks with their patterns (in first-use order, then unused ones) and the scene count. */
export function launcherModel(project) {
  const tracks = [];
  for (const track of Array.isArray(project?.tracks) ? project.tracks : []) {
    if (!track || typeof track.id !== 'string') continue;
    const names = track.patterns && typeof track.patterns === 'object' ? Object.keys(track.patterns) : [];
    const order = (Array.isArray(track.order) ? track.order : []).map(orderPattern);
    const used = [...new Set(order.filter(name => names.includes(name)))];
    tracks.push({ id: track.id, patterns: [...used, ...names.filter(name => !used.includes(name)).sort()], order });
  }
  return {
    tracks,
    rows: tracks.reduce((n, track) => Math.max(n, track.patterns.length), 0),
    scenes: tracks.reduce((n, track) => Math.max(n, track.order.length), 0),
  };
}

/** A cell's state: 'playing', 'queued', 'playing queued' (re-cued) or ''. */
export function cellState(clip, pattern) {
  if (!clip) return '';
  const playing = clip.mode !== 'stopped' && clip.pattern === pattern;
  const queued = clip.pending?.mode === 'pattern' && clip.pending.pattern === pattern;
  return [playing && 'playing', queued && 'queued'].filter(Boolean).join(' ');
}

/** Cues for scene (song row) `entry`: tracks whose order reaches it play on from there; others stop. */
export function sceneCues(model, entry, quantize) {
  return model.tracks.map(track => entry < track.order.length
    ? { track: track.id, entry, quantize } : { track: track.id, stop: true, quantize });
}

/** Position in the current pattern pass, 0..1, at engine frame `frame`. */
export function passProgress(clip, frame) {
  if (!clip || clip.mode === 'stopped' || !(clip.end > clip.start)) return 0;
  return Math.max(0, Math.min(1, (frame - clip.start) / (clip.end - clip.start)));
}

/** Short text for a track's clip, e.g. "▶ a1 · loop 3", "▶ row 5 · b", "■ stopped → a2". */
export function clipLabel(clip) {
  if (!clip) return '—';
  let text = clip.mode === 'stopped' ? '■ stopped'
    : clip.mode === 'pattern' ? `▶ ${clip.pattern}${clip.transpose ? ` ${clip.transpose > 0 ? '+' : '−'}${Math.abs(clip.transpose)}` : ''} · loop ${clip.loop + 1}`
      : `▶ row ${clip.entry + 1} · ${clip.pattern}`;
  const p = clip.pending;
  if (p) text += ` → ${p.mode === 'stopped' ? 'stop' : p.mode === 'pattern' ? p.pattern : `row ${p.entry + 1}`}`;
  return text;
}

export function createClipLauncher(root, { onPerform = () => true, onCue = () => {} } = {}) {
  const doc = root.ownerDocument;
  const cleanup = [];
  const el = (tag, className, text) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };
  const listen = (node, type, fn) => { node.addEventListener(type, fn); cleanup.push(() => node.removeEventListener(type, fn)); };
  let model = launcherModel(null), clips = new Map(), performing = false, projectID;

  root.classList.add('clip-launcher');
  const bar = el('div', 'cl-bar');
  const toggleLabel = el('label', 'cl-toggle');
  const toggle = el('input'); toggle.type = 'checkbox'; toggle.autocomplete = 'off';
  toggleLabel.append(toggle, ' Live mode');
  const quantizeLabel = el('label', '', 'Launch ');
  const quantize = el('select');
  for (const [value, text] of QUANTIZE) { const option = el('option', '', text); option.value = value; quantize.append(option); }
  quantize.setAttribute('aria-label', 'When cued clips start');
  quantizeLabel.append(quantize);
  const stopAll = el('button', '', '■ Stop all'); stopAll.type = 'button';
  stopAll.title = 'Stop every track at the chosen launch point';
  const status = el('span', 'cl-status muted'); status.setAttribute('role', 'status');
  bar.append(toggleLabel, quantizeLabel, stopAll, status);
  const scenes = el('div', 'cl-scenes');
  const grid = el('div', 'cl-grid');
  grid.setAttribute('role', 'grid');
  const help = el('p', 'muted cl-help', 'Live mode plays each track independently, like the M8: click a pattern to loop it, a row to play every track’s order from that row, ■ to stop a track. Cues wait for the launch point; leave live mode to return to the song.');
  root.append(bar, scenes, grid, help);

  const cue = list => { if (performing) onCue(list.map(item => ({ ...item, quantize: quantize.value }))); };
  function build() {
    scenes.replaceChildren(); grid.replaceChildren();
    grid.style.setProperty('--cl-tracks', String(Math.max(1, model.tracks.length)));
    if (!model.tracks.length) { grid.append(el('p', 'muted', 'This project has no tracks.')); return; }
    scenes.append(el('span', 'cl-scenes-label', 'Rows'));
    for (let entry = 0; entry < Math.min(model.scenes, MAX_SCENES); entry++) {
      const button = el('button', 'cl-scene', String(entry + 1)); button.type = 'button';
      button.dataset.scene = String(entry);
      button.title = `Play every track's order from row ${entry + 1}: ${model.tracks.map(t => `${t.id} ${t.order[entry] ?? 'stop'}`).join(', ')}`;
      scenes.append(button);
    }
    if (model.scenes > MAX_SCENES) scenes.append(el('span', 'muted', `+${model.scenes - MAX_SCENES} more rows`));
    for (const track of model.tracks) {
      const head = el('div', 'cl-head'); head.dataset.track = track.id;
      const name = el('strong', '', track.id);
      const stop = el('button', 'cl-stop', '■'); stop.type = 'button'; stop.dataset.stop = track.id;
      stop.title = `Stop ${track.id}`; stop.setAttribute('aria-label', `Stop ${track.id}`);
      const now = el('span', 'cl-now', '—');
      const meter = el('span', 'cl-meter'); meter.append(el('span'));
      head.append(name, stop, now, meter);
      grid.append(head);
    }
    for (let row = 0; row < model.rows; row++) {
      for (const track of model.tracks) {
        const pattern = track.patterns[row];
        if (pattern === undefined) { grid.append(el('span', 'cl-empty')); continue; }
        const cell = el('button', 'cl-cell', pattern); cell.type = 'button';
        cell.dataset.track = track.id; cell.dataset.pattern = pattern;
        cell.title = `Loop ${pattern} on ${track.id}`;
        grid.append(cell);
      }
    }
    update();
  }
  function update(frame = 0) {
    root.classList.toggle('is-performing', performing);
    toggle.checked = performing;
    for (const button of root.querySelectorAll('.cl-cell, .cl-scene, .cl-stop')) button.disabled = !performing;
    stopAll.disabled = !performing;
    status.textContent = performing ? 'Cues play through the live synth while the transport plays.' : 'Song playback.';
    for (const cell of grid.querySelectorAll('.cl-cell')) {
      const state = performing ? cellState(clips.get(cell.dataset.track), cell.dataset.pattern) : '';
      cell.classList.toggle('is-playing', state.includes('playing'));
      cell.classList.toggle('is-queued', state.includes('queued'));
      cell.setAttribute('aria-pressed', String(state.includes('playing')));
    }
    for (const head of grid.querySelectorAll('.cl-head')) {
      const clip = performing ? clips.get(head.dataset.track) : null;
      head.querySelector('.cl-now').textContent = clip ? clipLabel(clip) : '—';
      head.querySelector('.cl-meter span').style.width = `${passProgress(clip, frame) * 100}%`;
      head.classList.toggle('is-stopping', clip?.pending?.mode === 'stopped');
    }
  }

  listen(toggle, 'change', () => {
    const next = toggle.checked;
    if (onPerform(next) === false) { toggle.checked = performing; return; }
    performing = next;
    if (!performing) clips = new Map();
    update();
  });
  listen(stopAll, 'click', () => cue(model.tracks.map(track => ({ track: track.id, stop: true }))));
  listen(grid, 'click', event => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    if (button.dataset.stop) cue([{ track: button.dataset.stop, stop: true }]);
    else if (button.dataset.pattern !== undefined) cue([{ track: button.dataset.track, pattern: button.dataset.pattern }]);
  });
  listen(scenes, 'click', event => {
    const button = event.target.closest('button[data-scene]');
    if (button && !button.disabled && performing) onCue(sceneCues(model, Number(button.dataset.scene), quantize.value));
  });

  return {
    setProject(project) {
      if (project?.id !== projectID) { projectID = project?.id; performing = false; clips = new Map(); }
      model = launcherModel(project); build();
    },
    // {performing, clips: [{track, mode, pattern, entry, loop, start, end, pending}], frame}
    setClips(state) {
      if (!state) return;
      if (!state.performing) { if (performing) { clips = new Map(); update(); } return; }
      clips = new Map((state.clips || []).map(clip => [clip.track, clip]));
      update(state.frame);
    },
    get performing() { return performing; },
    destroy() { cleanup.splice(0).forEach(fn => fn()); root.replaceChildren(); },
  };
}
