import test from 'node:test';
import assert from 'node:assert/strict';
import { createMidiMapper } from './midi-map.js';

// Manual timers so throttling and the idle commit are deterministic.
function fakeTimers() {
  let now = 0, id = 0;
  const queue = new Map();
  return {
    setTimeout(fn, ms) { queue.set(++id, { fn, at: now + ms }); return id; },
    clearTimeout(i) { queue.delete(i); },
    advance(ms) {
      now += ms;
      for (;;) {
        const due = [...queue].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        queue.delete(due[0]); due[1].fn();
      }
    },
  };
}

const project = {
  id: 'p1', sample_rate: 48000,
  nodes: [{ id: 'f', type: 'lowpass', params: { cutoff: 2000 } }, { id: 'k', type: 'constant', params: { value: 0.25 } }],
  _ui: { midi_map: [
    { cc: 74, node: 'f', param: 'cutoff', min: 100, max: 10000 },
    { cc: 74, channel: 1, node: 'k', param: 'value', min: 0, max: 1 },
    { cc: 20, node: 'gone', param: 'value', min: 0, max: 1 },
  ] },
};

function setup(current = () => project) {
  const timers = fakeTimers(), log = [];
  const mapper = createMidiMapper({
    getProject: current, timers,
    onLearn: (mapping, target) => log.push(['learn', mapping, target]),
    onPreview: changes => log.push(['preview', changes]),
    onCommit: changes => log.push(['commit', changes]),
  });
  return { mapper, timers, log };
}

test('MIDI learn maps the next CC to the armed control with a default range', () => {
  const { mapper, log } = setup();
  assert.equal(mapper.handle({ type: 'on', note: 60 }), false);
  mapper.arm({ nodeIndex: 0, name: 'cutoff' });
  assert.deepEqual(mapper.armed, { projectID: 'p1', node: 'f', name: 'cutoff' });
  assert.equal(mapper.handle({ type: 'cc', channel: 3, cc: 21, value: 5 }), true);
  assert.deepEqual(log, [['learn', { cc: 21, node: 'f', param: 'cutoff', min: 500, max: 8000 }, { projectID: 'p1', node: 'f', name: 'cutoff' }]]);
  assert.equal(mapper.armed, null, 'learning disarms');
});

test('CCs preview at most once per frame and commit once after idle', () => {
  const { mapper, timers, log } = setup();
  assert.equal(mapper.handle({ type: 'cc', channel: 0, cc: 74, value: 0 }), true);
  mapper.handle({ type: 'cc', channel: 0, cc: 74, value: 127 });
  assert.deepEqual(log, [], 'nothing before the frame');
  timers.advance(16);
  assert.deepEqual(log, [['preview', [{ nodeIndex: 0, name: 'cutoff', value: 10000 }]]], 'latest value only; channel 1 mapping skipped');
  mapper.handle({ type: 'cc', channel: 1, cc: 74, value: 127 });
  timers.advance(200);
  assert.deepEqual(log[1], ['preview', [{ nodeIndex: 0, name: 'cutoff', value: 10000 }, { nodeIndex: 1, name: 'value', value: 1 }]], 'previews carry every change since the last commit');
  assert.equal(log.length, 2);
  timers.advance(300);
  assert.deepEqual(log[2], ['commit', [{ nodeIndex: 0, name: 'cutoff', value: 10000 }, { nodeIndex: 1, name: 'value', value: 1 }]]);
  timers.advance(1000);
  assert.equal(log.length, 3, 'one commit per burst');
  assert.equal(mapper.handle({ type: 'cc', channel: 0, cc: 20, value: 3 }), false, 'dangling mappings are ignored');
  assert.equal(mapper.handle({ type: 'cc', channel: 0, cc: 99, value: 3 }), false);
});

test('pending moves are dropped when another project opens or nothing is editable', () => {
  let current = project;
  const { mapper, timers, log } = setup(() => current);
  mapper.handle({ type: 'cc', channel: 0, cc: 74, value: 64 });
  current = { ...project, id: 'p2' };
  timers.advance(1000);
  assert.deepEqual(log, []);
  current = null;
  assert.equal(mapper.handle({ type: 'cc', channel: 0, cc: 74, value: 64 }), false);
  current = project;
  mapper.handle({ type: 'cc', channel: 0, cc: 74, value: 64 });
  mapper.cancel(); timers.advance(1000);
  assert.deepEqual(log, []);
  mapper.handle({ type: 'cc', channel: 0, cc: 74, value: 127 });
  mapper.flush();
  assert.deepEqual(log.map(e => e[0]), ['preview', 'commit']);
});

test('MIDI learn is keyed by project and node id, never by a shifting index', () => {
  let current = project;
  const { mapper, log } = setup(() => current);
  mapper.arm({ nodeIndex: 1, name: 'value' });
  assert.deepEqual(mapper.armed, { projectID: 'p1', node: 'k', name: 'value' });
  // Removing an earlier node shifts indices; the armed node is still k.
  current = { ...project, nodes: [project.nodes[1]] };
  assert.equal(mapper.validate(), false);
  mapper.handle({ type: 'cc', channel: 0, cc: 5, value: 1 });
  assert.equal(log[0][1].node, 'k');
  // Another project, even one with a node of the same id at that index: disarmed.
  current = project;
  mapper.arm({ node: 'f', name: 'cutoff' });
  current = { ...project, id: 'p2' };
  assert.equal(mapper.validate(), true);
  assert.equal(mapper.armed, null);
  mapper.arm({ node: 'f', name: 'cutoff' });
  current = { ...project, id: 'p3' };
  assert.equal(mapper.handle({ type: 'cc', channel: 0, cc: 6, value: 1 }), false, 'a stale target is cancelled, not mapped');
  assert.equal(log.length, 1);
  // The armed node removed: disarmed.
  mapper.arm({ node: 'f', name: 'cutoff' });
  current = { ...current, nodes: [project.nodes[1]] };
  assert.equal(mapper.validate(), true);
  // Arming a node that does not exist arms nothing.
  mapper.arm({ node: 'zz', name: 'value' });
  assert.equal(mapper.armed, null);
});
