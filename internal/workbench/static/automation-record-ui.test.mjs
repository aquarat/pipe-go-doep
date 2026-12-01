// automation-record-ui.js with a fake DOM, transport clock and MIDI: the
// recorder's coordination rules (regressions from the review of 3c7664e).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAutomationRecordUI } from './automation-record-ui.js';
import { createLaneRecorder, mergeTouch } from './automation-record.js';

// Minimal DOM.
function fakeElement(doc, tag) {
  const listeners = {};
  const classes = new Set();
  const el = {
    tagName: tag, ownerDocument: doc, children: [], attributes: {}, value: '', disabled: false, textContent: '', title: '',
    set className(v) { classes.clear(); String(v).split(' ').filter(Boolean).forEach(c => classes.add(c)); },
    classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), add: c => classes.add(c), contains: c => classes.has(c) },
    setAttribute(k, v) { this.attributes[k] = String(v); }, getAttribute(k) { return this.attributes[k]; },
    append(...kids) { this.children.push(...kids); }, replaceChildren(...kids) { this.children = kids; },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); }, click() { (listeners.click || []).forEach(fn => fn()); },
  };
  return el;
}
const doc = { createElement: tag => fakeElement(doc, tag) };

// Fake transport whose record clock the test drives.
function rig({ version = 2, mode = 'touch', performing = () => false, canRecord = () => true, midi = null } = {}) {
  let beat = 0, playing = true, seeks = 0;
  const bpm = 60; // 1 beat = 1 s
  const transport = { recordClock: () => playing ? { seconds: () => beat * 60 / bpm, running: () => playing, seeks: () => seeks } : null };
  const project = {
    id: 'p1', version, bpm, sample_rate: 44100,
    nodes: [
      { id: 'auto', type: 'automation', lanes: [{ id: 'pan', min: -1, max: 1, points: [{ beat: 0, value: 0 }, { beat: 10, value: 0 }, { beat: 20, value: .8 }, { beat: 40, value: -.8 }] }] },
      { id: 'mix', type: 'pan', params: {} },
    ],
    connections: [{ from: 'auto.pan', to: 'mix.pan' }],
    output: { left: 'mix.left', right: 'mix.right' },
  };
  const log = { previews: [], commits: [], restores: 0, errors: [], shown: [] };
  const root = fakeElement(doc, 'div');
  const rec = createAutomationRecordUI(root, {
    transport, isPerforming: performing, canRecord, midi,
    onPreview: p => log.previews.push(p), onRestore: () => log.restores++,
    onCommit: c => log.commits.push(c), onError: m => log.errors.push(m), onShowRecording: s => log.shown.push(s),
  });
  rec.setProject(project);
  // mode select is root.children[2]
  root.children[2].value = mode; root.children[3].value = '0'; root.children[4].value = 'linear';
  return { rec, root, project, log, set beat(b) { beat = b; }, get beat() { return beat; }, stop() { playing = false; rec.transportPlaying(false); }, play() { playing = true; }, seek(b) { seeks++; beat = b; } };
}
const pan = (value, drag = true) => ({ nodeIndex: 1, name: 'pan', value, drag });
const lanePoints = c => c.project.nodes[0].lanes[0].points;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const heldLane = p => p.nodes[0].lanes[0].points;

test('a control held across Stop is an ordinary knob edit afterwards (R1, P1)', () => {
  const r = rig();
  assert.equal(r.rec.armLane('auto', 'pan'), true);
  r.beat = 1;
  assert.deepEqual(r.rec.capture([pan(.1)]), [], 'recorded while playing');
  r.stop();
  assert.equal(r.log.commits.length, 1, 'pass committed');
  assert.deepEqual(r.log.shown.at(-1), { nodeIndex: 1, name: 'pan', value: null, knob: 0 }, 'the dial shows its knob again');
  assert.equal(r.rec.capture([pan(.3)]).length, 1, 'post-stop move passes through');
  assert.equal(r.rec.release([pan(.3)]).length, 1, 'and its release commits the knob');
  // A stale key never eats a later commit either.
  assert.equal(r.rec.release([pan(.2)]).length, 1);
  r.rec.destroy();
});

test('latch: a second drag starts from the latched value heard (R2)', async () => {
  const r = rig({ mode: 'latch' });
  r.rec.armLane('auto', 'pan');
  r.beat = 1; r.rec.capture([pan(0.01)]);
  r.beat = 1.5; r.rec.capture([pan(0.6)]);
  r.rec.release([pan(0.6)]);
  r.beat = 3; await wait(30);
  const held = heldLane(r.log.previews.at(-1));
  assert.equal(held.length, 1); assert.ok(Math.abs(held[0].value - .6) < .02, 'synth hears the latch');
  r.rec.capture([pan(0.01)]); await wait(30);
  const now = heldLane(r.log.previews.at(-1))[0].value;
  r.rec.destroy();
  assert.ok(Math.abs(now - .61) < .02, `second latch drag continues from 0.6: ${now}`);
});

test('latch: a forward seek keeps the part of the lane that was skipped (R3)', async () => {
  const r = rig({ mode: 'latch' });
  r.rec.armLane('auto', 'pan');
  r.beat = 1; r.rec.capture([pan(.01)]); r.rec.capture([pan(.5)]); r.rec.release([pan(.5)]);
  r.beat = 2; await wait(80);
  r.beat = 35; await wait(80); r.beat = 36; await wait(80); r.stop();
  const pts = lanePoints(r.log.commits[0]);
  r.rec.destroy();
  assert.ok(pts.some(p => p.beat === 20 && p.value === .8), `the never-played point at beat 20 is kept: ${JSON.stringify(pts)}`);
  assert.ok(pts.some(p => p.beat >= 35 && p.beat <= 36 && Math.abs(p.value - .5) < .01), 'the latch carries on after the seek');
});

test('pure recorder: latch + forward jump leaves the gap alone (R3b)', () => {
  const rec = createLaneRecorder({ mode: 'latch' });
  rec.move(1, .5); rec.tick(2); rec.tick(35); rec.tick(36);
  const touches = rec.stop(36);
  assert.equal(touches.length, 2);
  let lane = { min: -1, max: 1, points: [{ beat: 0, value: 0 }, { beat: 20, value: .8 }, { beat: 40, value: -.8 }] };
  for (const touch of touches) lane = { ...lane, points: mergeTouch(lane, touch) };
  assert.ok(lane.points.some(p => p.beat === 20 && p.value === .8), JSON.stringify(lane.points));
});

test('live cue mode starting mid-pass ends the pass (R4)', () => {
  let perf = false;
  const r = rig({ performing: () => perf });
  r.rec.armLane('auto', 'pan');
  r.beat = 1; r.rec.capture([pan(.01)]); r.rec.release([pan(.01)]);
  perf = true;
  r.beat = 2;
  assert.equal(r.rec.capture([pan(.4)]).length, 1, 'not recorded in live mode');
  assert.equal(r.rec.recording, false);
  assert.equal(r.log.commits.length, 1, 'what was recorded before live mode is kept');
  r.rec.destroy();
});

test('Escape on a recorded drag drops that touch only (R5)', () => {
  const r = rig();
  r.rec.armLane('auto', 'pan');
  r.beat = 1; r.rec.capture([pan(.01)]); r.beat = 1.5; r.rec.capture([pan(.7)]);
  r.rec.cancel(pan(.7));
  assert.equal(r.log.shown.at(-1).value, null);
  r.beat = 2; r.rec.capture([pan(.02)]); r.beat = 2.5; r.rec.capture([pan(.3)]); r.rec.release([pan(.3)]);
  r.beat = 3; r.stop();
  r.rec.destroy();
  assert.equal(r.log.commits.length, 1);
  const pts = lanePoints(r.log.commits[0]);
  assert.ok(!pts.some(p => p.beat > 1 - .01 && p.beat < 1.6 && p.value > .5), `the cancelled touch is gone: ${JSON.stringify(pts)}`);
  assert.ok(pts.some(p => p.beat >= 2 && p.beat <= 2.5 && p.value > .2), 'the next drag is recorded');
});

test('another control previewed during a pass is composed with the held lane; its cancel restores (P5)', async () => {
  const r = rig();
  r.rec.armLane('auto', 'pan');
  r.beat = 1; r.rec.capture([pan(.4)]); await wait(30);
  const other = structuredClone(r.project); other.nodes[1].params = { ...other.nodes[1].params, width: 1 };
  r.rec.preview(other); await wait(5);
  const sent = r.log.previews.at(-1);
  assert.equal(sent.nodes[1].params.width, 1, 'the other control is heard');
  assert.equal(heldLane(sent).length, 1, 'and the lane stays held'); assert.ok(Math.abs(heldLane(sent)[0].value - .4) < .02);
  r.rec.cancel({ nodeIndex: 1, name: 'width', value: 0 }); await wait(5); // not the recorded control
  const back = r.log.previews.at(-1);
  assert.equal(back.nodes[1].params.width, undefined, 'its preview is undone');
  assert.equal(heldLane(back).length, 1, 'the held lane is not');
  r.rec.destroy();
});

test('previews are throttled to one per 16 ms', async () => {
  const r = rig();
  r.rec.armLane('auto', 'pan');
  r.beat = 1;
  for (let i = 0; i < 20; i++) r.rec.capture([pan(i / 40)]);
  assert.equal(r.log.previews.length, 0);
  await wait(30);
  assert.equal(r.log.previews.length, 1);
  assert.ok(Math.abs(heldLane(r.log.previews[0])[0].value - 19 / 40) < .02, 'the latest value');
  r.rec.destroy();
});

test('a raw CC source needs canRecord (pending source edits)', async () => {
  let receive = null, allowed = false;
  const midi = { onMessage: fn => { receive = fn; return () => {}; }, request: async () => true };
  const r = rig({ midi, canRecord: () => allowed });
  r.rec.armLane('auto', 'pan', { cc: 30 });
  r.beat = 1; receive([0xb0, 30, 100]);
  assert.equal(r.rec.recording, false, 'not while source edits are pending');
  allowed = true; receive([0xb0, 30, 100]);
  assert.equal(r.rec.recording, true);
  r.rec.destroy();
});

test('opening another project mid-pass says the pass was discarded', () => {
  const r = rig();
  r.rec.armLane('auto', 'pan');
  r.beat = 1; r.rec.capture([pan(.4)]);
  r.rec.setProject({ ...r.project, id: 'p2' });
  assert.equal(r.rec.recording, false);
  assert.equal(r.log.commits.length, 0);
  assert.match(r.root.children[6].textContent, /Recording discarded: another project was opened/);
  assert.equal(r.rec.release([pan(.4)]).length, 1, 'no stale key');
  r.rec.destroy();
});

test('an audible-clock catch-up is not a seek; a reported seek is (one sweep stays one touch)', async () => {
  const r = rig({ mode: 'latch' });
  r.rec.armLane('auto', 'pan');
  r.beat = 1; r.rec.capture([pan(.01)]); r.rec.capture([pan(.5)]); r.rec.release([pan(.5)]);
  r.beat = 1.1; await wait(70);
  r.beat = 2.5; await wait(70); // 1.4 s ahead in one tick (worker catch-up, latency change): playback
  r.beat = 2.6; await wait(70);
  r.seek(30); await wait(70); // a reported seek: 27 s ahead
  r.beat = 30.5; await wait(70); r.stop();
  const pts = lanePoints(r.log.commits[0]);
  r.rec.destroy();
  assert.match(r.root.children[6].textContent, /2 touches/, 'split only at the seek');
  assert.ok(pts.some(p => p.beat === 20 && p.value === .8), `skipped beats keep their points: ${JSON.stringify(pts)}`);
  assert.ok(pts.some(p => p.beat >= 2.5 && p.beat <= 2.7 && Math.abs(p.value - .5) < .01), 'the latch ran on through the catch-up');
});
