// Automation recording bar (rack pane): arm an automation lane, then moves of
// the control it is cabled to (a rack dial drag or a MIDI-mapped CC), or of a
// raw MIDI CC, made while the transport plays are written into the lane.
// The pure recording/merge logic is automation-record.js.
//
// The coordinator routes control changes through capture() (previews) and
// release() (commits) first; changes the recorder takes are not applied to
// the knob. Every other live preview goes through preview()/restore(), so
// during a pass there is one preview: the project (plus another control
// being moved), with the closed touches merged and the lane held at the
// user's value while a touch is written. The pass is committed once, as one
// undo step, when the transport stops, live mode starts or the lane is
// disarmed.
import { parseMIDIMessage } from './live-input.js';
import { sums } from './rack-model.js';
import { applyTouches, holdLane, laneLinks, laneValueForInput, createLaneRecorder, knobValue, heardValue, inputValueForLane } from './automation-record.js';

const TICK_MS = 50, CC_RELEASE_MS = 300, PREVIEW_MS = 16;
// Forward jumps of the audible clock: after the transport reports a seek,
// more than NEAR_SECONDS is the seek landing (for SEEK_SETTLE_MS); without a
// report only more than FALLBACK_SECONDS, clearly not playback catching up.
const NEAR_SECONDS = .15, FALLBACK_SECONDS = 2, SEEK_SETTLE_MS = 1500;

export function createAutomationRecordUI(root, { transport, midi = null, isPerforming = () => false, canRecord = () => true, onPreview, onRestore, onCommit, onArmChange = () => {}, onShowRecording = () => {}, onStatus = () => {}, onError = () => {} }) {
  const doc = root.ownerDocument;
  const el = (tag, className, text) => { const node = doc.createElement(tag); if (className) node.className = className; if (text != null) node.textContent = text; return node; };
  const select = (label, options, className) => {
    const box = el('select', className); box.setAttribute('aria-label', label);
    for (const [value, text] of options) { const option = el('option', '', text); option.value = value; box.append(option); }
    return box;
  };
  const title = el('span', 'automation-record-title', 'Record automation');
  const target = select('Lane to record', [], 'automation-record-target');
  const mode = select('Recording mode', [['touch', 'Touch'], ['latch', 'Latch']], 'automation-record-mode');
  mode.title = 'Touch writes while the control moves, then the lane plays again; Latch keeps writing the last value until the transport stops.';
  const quantize = select('Recording quantise', [['0', 'Free'], ['0.25', '1/16'], ['0.5', '1/8'], ['1', '1/4']], 'automation-record-quantize');
  const curve = select('Recorded curve', [['linear', 'Linear'], ['step', 'Step']], 'automation-record-curve');
  const arm = el('button', 'automation-record-arm', '● Rec'); arm.type = 'button'; arm.setAttribute('aria-pressed', 'false');
  arm.title = 'Arm the lane: moves of its control while the transport plays are recorded into it';
  const state = el('span', 'automation-record-state'); state.setAttribute('role', 'status');
  root.replaceChildren(title, target, mode, quantize, curve, arm, state);

  let project = null, armed = null, pass = null, swallowed = new Set(), ccTimer = null, choices = [], notified = 'null';
  // A touch on the armed control moves relative to the value heard when it
  // started: {key, knob (the knob part then), heard}. Dial drags always; a
  // mapped CC in a v2 document, where it sets the knob offset.
  let drag = null;
  // During a pass: another control's live preview (a whole project), which
  // the recording is composed onto; and the throttled preview timer.
  let base = null, previewTimer = null;
  const options = () => ({ curve: curve.value, quantize: Number(quantize.value) });
  const label = a => `${a.node}.${a.lane}`;
  const sourceText = a => a.source.cc === null ? 'the next MIDI CC moved' : a.source.cc !== undefined ? `CC ${a.source.cc}${a.source.channel !== undefined ? ` (channel ${a.source.channel + 1})` : ''}` : `${a.source.node}.${a.source.param}`;
  const show = text => { state.textContent = text; };
  function idleText() {
    if (!armed) return choices.length ? '' : 'Cable an automation lane to a control to record it.';
    return `Armed: ${sourceText(armed)} moves while the transport plays are written to ${label(armed)}${armed.link ? ' (dial or MIDI-mapped CC)' : ''}.`;
  }

  // The lanes that can be recorded: every cable from a lane to a control,
  // plus a lane armed from outside with a CC source.
  function refresh() {
    const links = laneLinks(project);
    choices = links.map(link => ({ node: link.node, lane: link.lane, source: { ...link.target } }));
    if (armed && !choices.some(c => same(c, armed))) choices.push({ node: armed.node, lane: armed.lane, source: armed.source });
    target.replaceChildren(...(choices.length ? choices.map((c, i) => {
      const option = el('option', '', `${label(c)} → ${sourceText({ source: c.source })}`); option.value = String(i); return option;
    }) : [Object.assign(el('option', '', 'No lane is cabled to a control'), { value: '', disabled: true })]));
    const current = armed ? choices.findIndex(c => same(c, armed)) : -1;
    if (current >= 0) target.value = String(current);
    target.disabled = !choices.length || !!armed; arm.disabled = !choices.length && !armed;
    arm.setAttribute('aria-pressed', String(!!armed)); arm.classList.toggle('is-armed', !!armed);
    root.classList.toggle('is-armed', !!armed);
    if (!pass) show(idleText());
    const now = JSON.stringify(api.armed);
    if (now !== notified) { notified = now; onArmChange(api.armed); }
  }
  const same = (a, b) => a.node === b.node && a.lane === b.lane && JSON.stringify(a.source) === JSON.stringify(b.source);

  /**
   * Arm node.lane for recording from `source`: {node, param} (a control the
   * lane is cabled to; moves are converted through the cable's trim), or
   * {cc, channel?} (a raw MIDI CC, 0..127 → lane min..max). Without a
   * source: the first control the lane is cabled to, else the next MIDI CC
   * moved. armLane(null) disarms. One lane is armed at a time; arming another
   * disarms (and commits) the previous one. Returns false (and reports why)
   * when it cannot be armed.
   */
  function armLane(node, lane, source) {
    if (node == null) { disarm(); return true; }
    if (source === null || typeof source !== 'object') source = undefined;
    const automation = project?.nodes?.find(n => n?.id === node && n.type === 'automation');
    const laneSpec = automation?.lanes?.find(l => l?.id === lane);
    if (!laneSpec) { onError(`Automation lane ${node}.${lane} is not in the project.`); return false; }
    const links = laneLinks(project).filter(l => l.node === node && l.lane === lane);
    let link = null;
    if (!source && !links.length) source = { cc: null }; // Learn the CC: the next one moved.
    else if (source?.cc === null) source = { cc: null };
    else if (source?.cc !== undefined) {
      if (!Number.isInteger(source.cc) || source.cc < 0 || source.cc > 119 || source.cc === 64) { onError('Record from a CC 0–119 other than 64 (sustain).'); return false; }
      if (source.channel !== undefined && !(Number.isInteger(source.channel) && source.channel >= 0 && source.channel < 16)) { onError('MIDI channel must be 0–15.'); return false; }
      source = source.channel === undefined ? { cc: source.cc } : { cc: source.cc, channel: source.channel };
    } else {
      link = source ? links.find(l => l.target.node === source.node && l.target.param === source.param) : links[0];
      if (!link) { onError(source ? `${source.node}.${source.param} is not cabled from ${node}.${lane}.` : `Cable ${node}.${lane} to a control first, or record it from a MIDI CC.`); return false; }
      if (!link.scale) { onError(`The cable from ${node}.${lane} has scale 0, so the lane cannot change ${link.target.node}.${link.target.param}.`); return false; }
      source = { ...link.target };
    }
    if (armed) disarm();
    armed = { node, lane, source, link };
    if (source.cc !== undefined) void midi?.request?.().then(ok => { if (!ok) onError('Recording from a MIDI CC needs MIDI access: see the Live input strip.'); }); // From a click.
    refresh();
    return true;
  }
  /** Stop recording (a running pass is committed) and disarm. */
  function disarm() {
    if (pass) finish();
    armed = null; refresh();
  }

  // Song beat heard now, or null when the transport is not playing song time.
  const beatNow = clock => clock.seconds(performance.now()) * (Number(project?.bpm) || 120) / 60;
  function startPass() {
    if (isPerforming()) { show('Not recorded: live mode plays clips, not song time. Stop live mode to record automation.'); return null; }
    const clock = transport.recordClock();
    if (!clock) return null;
    const bpm = Number(project?.bpm) || 120;
    const recorder = createLaneRecorder({ mode: mode.value, seekBeats: FALLBACK_SECONDS * bpm / 60, nearBeats: NEAR_SECONDS * bpm / 60 });
    const current = { recorder, clock, projectID: project.id, armed, last: beatNow(clock), moves: 0, merged: project, options: options(), seeks: clock.seeks?.() ?? 0, seekAt: 0 };
    current.timer = setInterval(() => {
      if (pass !== current) return;
      // Stopped, or live mode took over song time: the pass ends.
      if (!clock.running() || isPerforming()) { finish(); return; }
      observeSeeks(current);
      const beat = beatNow(clock), closed = recorder.closed().length;
      recorder.tick(beat); current.last = beat;
      if (recorder.closed().length !== closed) previewMerged();
    }, TICK_MS);
    mode.disabled = quantize.disabled = curve.disabled = true;
    return current;
  }
  // The transport counts its seeks; a new one lets the next forward jump of
  // the audible clock (when the new position is heard) split the touch.
  function observeSeeks(current) {
    const seeks = current.clock.seeks?.() ?? 0;
    if (seeks !== current.seeks) { current.seeks = seeks; current.seekAt = performance.now(); current.recorder.expectSeek(true); }
    else if (current.seekAt && performance.now() - current.seekAt > SEEK_SETTLE_MS) { current.seekAt = 0; current.recorder.expectSeek(false); }
  }
  // The recording on top of a project: closed touches merged, and the lane
  // held at the value being written (held or latched).
  function compose(candidate) {
    if (!pass) return candidate;
    let next = applyTouches(candidate, pass.armed.node, pass.armed.lane, pass.recorder.closed(), pass.options);
    const value = pass.recorder.value;
    if (value !== null) next = holdLane(next, pass.armed.node, pass.armed.lane, value);
    return next;
  }
  function sendPreview() {
    clearTimeout(previewTimer); previewTimer = null;
    if (!pass) return;
    try { onPreview(compose(base ?? project)); } catch (error) { onError(error.message); }
  }
  // Closed touches changed: recompute what the lane plays and preview now.
  function previewMerged() {
    if (!pass) return;
    try { pass.merged = applyTouches(project, pass.armed.node, pass.armed.lane, pass.recorder.closed(), pass.options); }
    catch (error) { onError(error.message); }
    sendPreview();
  }
  // One move of the armed control, as a lane value.
  function move(laneValue) {
    if (!pass) pass = startPass();
    if (!pass) return false;
    observeSeeks(pass);
    const beat = beatNow(pass.clock), closed = pass.recorder.closed().length;
    const laneSpec = project.nodes.find(n => n.id === pass.armed.node).lanes.find(l => l.id === pass.armed.lane);
    const value = Math.min(laneSpec.max, Math.max(laneSpec.min, laneValue));
    pass.recorder.move(beat, value); pass.last = beat; pass.moves++;
    // A loop wrap may have closed a touch: merge it before holding.
    if (pass.recorder.closed().length !== closed) previewMerged();
    // The user's value is what the live synth plays while they move
    // (previews at most every 16 ms, like the MIDI mapper's).
    previewTimer ??= setTimeout(sendPreview, PREVIEW_MS);
    show(`Recording ${label(pass.armed)} · beat ${beat.toFixed(2)} · ${pass.moves} moves`);
    return true;
  }
  function release(beat) {
    if (!pass) return;
    pass.recorder.release(beat);
    if (!pass.recorder.active) previewMerged();
  }
  /** End the pass: merge every touch into the lane as one commit. */
  function finish() {
    const current = pass;
    if (!current) return;
    pass = null; clearInterval(current.timer); clearTimeout(ccTimer); ccTimer = null;
    clearTimeout(previewTimer); previewTimer = null;
    mode.disabled = quantize.disabled = curve.disabled = false;
    // A control still held is no longer recorded: its later moves and its
    // release are ordinary knob edits again.
    endTouches();
    const other = base; base = null;
    const touches = current.recorder.stop(current.last);
    const back = () => (other ? onPreview(other) : onRestore());
    if (!touches.length || project?.id !== current.projectID) { back(); show(idleText()); return; }
    try {
      const next = applyTouches(project, current.armed.node, current.armed.lane, touches, current.options);
      const points = next.nodes.find(n => n.id === current.armed.node).lanes.find(l => l.id === current.armed.lane).points.length;
      const message = `Recorded into ${label(current.armed)}: ${touches.length} ${touches.length === 1 ? 'touch' : 'touches'}, the lane now has ${points} points.`;
      onCommit({ project: next, message });
      show(message);
    } catch (error) { back(); onError(error.message); show(idleText()); }
  }
  // Forget every control the recorder has taken (pass over, project changed).
  function endTouches() {
    for (const key of [...swallowed]) { const [nodeIndex, name] = key.split('/'); showKnob({ nodeIndex: Number(nodeIndex), name }); }
    swallowed.clear(); drag = null;
  }
  // Drop a pass without committing it (another project opened).
  function discard(message) {
    if (!pass) return;
    clearInterval(pass.timer); clearTimeout(previewTimer); clearTimeout(ccTimer); previewTimer = ccTimer = null;
    pass = null; base = null; endTouches();
    mode.disabled = quantize.disabled = curve.disabled = false;
    onRestore(); show(message);
  }

  // Raw CC sources come straight from the shared MIDI connection.
  const unsubscribe = midi?.onMessage?.(data => {
    const message = parseMIDIMessage(data);
    if (message?.type === 'cc' && armed?.source.cc === null) { armed.source = { cc: message.cc }; refresh(); }
    const source = armed?.source;
    if (message?.type !== 'cc' || source?.cc !== message.cc || (source.channel !== undefined && source.channel !== message.channel)) return;
    const lane = project.nodes.find(n => n.id === armed.node)?.lanes?.find(l => l.id === armed.lane);
    if (!lane) return;
    if (isPerforming()) { if (pass) finish(); return; }
    // A raw CC is not a rack edit, so pending source edits are checked here.
    if (!pass && !canRecord()) return;
    if (!move(lane.min + (lane.max - lane.min) * message.value / 127)) return;
    clearTimeout(ccTimer); ccTimer = setTimeout(() => { ccTimer = null; release(); }, CC_RELEASE_MS);
  }) || (() => {});

  // Back to showing the knob part (the drag or CC did not change it).
  function showKnob(change) {
    if (drag?.key === keyOf(change)) drag = null;
    const link = armed?.link || laneLinks(project).find(l => project.nodes[change.nodeIndex]?.id === l.target.node && l.target.param === change.name);
    onShowRecording({ nodeIndex: change.nodeIndex, name: change.name, value: null, knob: link ? knobValue(project, link) : undefined });
  }
  // Does a {nodeIndex, name} change move the armed control?
  const armedChange = change => armed?.link && project?.nodes?.[change?.nodeIndex]?.id === armed.source.node && change.name === armed.source.param;
  const keyOf = change => `${change.nodeIndex}/${change.name}`;

  arm.addEventListener('click', () => {
    if (armed) { disarm(); return; }
    const choice = choices[Number(target.value)];
    if (choice) armLane(choice.node, choice.lane, choice.source);
  });

  const api = {
    armLane, disarm,
    get armed() { return armed && { node: armed.node, lane: armed.lane, source: { ...armed.source } }; },
    get recording() { return !!pass; },
    /**
     * Control previews (dial drag moves, MIDI-mapped CCs): returns the changes
     * not taken. A change to the armed control is recorded while the
     * transport plays song time; otherwise it passes through.
     */
    capture(changes) {
      return changes.filter(change => {
        if (!armedChange(change)) return true;
        if (isPerforming()) { if (pass) finish(); return true; }
        if (!pass) pass = startPass();
        if (!pass) return true;
        const link = armed.link, key = keyOf(change);
        let target = change.value;
        if (change.drag || sums(project)) {
          // The dial (and a v2 CC mapping) give the knob part; the touch starts
          // from what the input hears now (the lane at the playhead through
          // the cable, plus the knob) and moves by the change of the knob, so a
          // drag never jumps and a CC jumps only by its distance from the knob.
          // Heard now: the value still being written (a latch) or the lane at the playhead.
          const writing = pass.recorder.value;
          if (drag?.key !== key) drag = { key, knob: knobValue(project, link), heard: writing !== null ? inputValueForLane(project, link, writing) : heardValue(pass.merged, link, beatNow(pass.clock)) };
          target = drag.heard + (change.value - drag.knob);
        }
        const value = laneValueForInput(project, link, target);
        if (value === null || !move(value)) return true;
        swallowed.add(key);
        // The dial shows the value heard while recording.
        const laneSpec = project.nodes.find(n => n.id === link.node).lanes.find(l => l.id === link.lane);
        const heard = inputValueForLane(project, link, Math.min(laneSpec.max, Math.max(laneSpec.min, value)));
        onShowRecording({ nodeIndex: change.nodeIndex, name: change.name, value: heard });
        return false;
      });
    },
    /**
     * Control commits (dial release, MIDI CC idle): returns the changes not
     * taken. A recorded control's commit ends its touch instead of setting the knob.
     */
    release(changes) {
      return changes.filter(change => {
        if (!swallowed.has(keyOf(change))) return true;
        // The commit carries the final position, which the last throttled
        // preview may not have: record it before the touch ends.
        if (pass && change.drag) api.capture([change]); // (a CC commit comes 300 ms idle later: not a move)
        swallowed.delete(keyOf(change));
        release(pass && change.drag ? beatNow(pass.clock) : undefined);
        showKnob(change);
        return false;
      });
    },
    /**
     * A dial drag was cancelled (Escape): for the recorded control the touch
     * being written is dropped, like the drag never happened (touches already
     * closed in the pass stay); for any other control its preview is undone.
     */
    cancel(change) {
      const key = change ? keyOf(change) : [...swallowed][0];
      if (key && swallowed.delete(key)) {
        const [nodeIndex, name] = key.split('/');
        pass?.recorder.cancel(); showKnob({ nodeIndex: Number(nodeIndex), name });
        sendPreview();
        return;
      }
      api.restore();
    },
    /** Every other live preview (another knob, the lane editor): composed with a running pass. */
    preview(candidate) {
      if (!pass) { onPreview(candidate); return; }
      base = candidate; sendPreview();
    },
    /** Undo another control's preview (cancelled drag, failed commit). */
    restore() {
      base = null;
      if (pass) sendPreview(); else onRestore();
    },
    transportPlaying(playing) { if (!playing) finish(); },
    setProject(next) {
      const changed = project?.id !== next?.id, previous = project;
      let discarded = '';
      project = next;
      // A renamed lane (same node, same position, old id gone) stays armed under its new id.
      if (armed && !changed) {
        const lanes = node => node?.lanes?.map(l => l?.id) || [];
        const before = lanes(previous?.nodes?.find(n => n?.id === armed.node)), after = lanes(project?.nodes?.find(n => n?.id === armed.node));
        const index = before.indexOf(armed.lane), renamed = after[index];
        if (index >= 0 && !after.includes(armed.lane) && renamed && !before.includes(renamed)) armed.lane = renamed;
      }
      // Another edit was committed: it now includes any other control's preview.
      base = null;
      if (changed) { if (pass) discard(discarded = 'Recording discarded: another project was opened.'); else { swallowed.clear(); drag = null; } }
      const lane = armed && project?.nodes?.find(n => n?.id === armed.node && n.type === 'automation')?.lanes?.find(l => l?.id === armed.lane);
      if (armed && (changed || !lane || (armed.link && !laneLinks(project).some(l => l.node === armed.node && l.lane === armed.lane && l.target.node === armed.source.node && l.target.param === armed.source.param)))) {
        if (pass) discard(discarded = 'Recording discarded: its lane or cable is no longer in the project.');
        endTouches();
        armed = null; onStatus('Automation recording disarmed: its lane or cable is no longer in the project.');
      } else if (armed?.link) armed.link = laneLinks(project).find(l => l.node === armed.node && l.lane === armed.lane && l.target.node === armed.source.node && l.target.param === armed.source.param);
      // Another edit during a pass: the recorded touches sit on top of it.
      if (pass) previewMerged();
      mode.disabled = quantize.disabled = curve.disabled = !!pass;
      refresh();
      if (discarded) show(discarded); // refresh() shows the idle text
    },
    destroy() { if (pass) clearInterval(pass.timer); clearTimeout(ccTimer); clearTimeout(previewTimer); unsubscribe(); },
  };
  return api;
}
