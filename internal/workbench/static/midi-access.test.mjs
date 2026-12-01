import test from 'node:test';
import assert from 'node:assert/strict';
import { createMidiAccess, describeMidi } from './midi-access.js';
import { createMidiMapper } from './midi-map.js';

// A fake Web MIDI navigator with a permission state and hot-pluggable inputs.
function fakeNavigator({ permission = 'prompt', answer = 'allow', query = true } = {}) {
  const inputs = new Map(), status = { state: permission, onchange: null };
  const access = { inputs, outputs: new Map(), onstatechange: null };
  const nav = {
    requests: 0, options: null,
    requestMIDIAccess(options) {
      nav.requests++; nav.options = options;
      if (status.state === 'prompt') status.state = answer === 'allow' ? 'granted' : 'denied';
      if (status.state === 'denied') return Promise.reject(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }));
      return Promise.resolve(access);
    },
    permissions: query ? { query: async ({ name }) => { if (name !== 'midi') throw TypeError('unknown'); return status; } } : undefined,
    plug(id, name) {
      const port = inputs.get(id) || { id, name, manufacturer: 'Fake', state: 'connected', onmidimessage: null, closed: 0, close() { this.closed++; return Promise.resolve(); } };
      port.state = 'connected'; inputs.set(id, port);
      access.onstatechange?.({ port });
      return port;
    },
    unplug(id) { const port = inputs.get(id); port.state = 'disconnected'; access.onstatechange?.({ port }); },
    send(id, bytes) { inputs.get(id).onmidimessage?.({ data: Uint8Array.from(bytes) }); },
    setPermission(state) { status.state = state; status.onchange?.(); },
  };
  return nav;
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test('access is requested once, without sysex, and shared by every listener', async () => {
  const nav = fakeNavigator();
  nav.plug('a', 'Keys');
  const midi = createMidiAccess({ navigator: nav });
  assert.equal(midi.state.status, 'idle');
  const seen = [];
  midi.onMessage((data, port) => seen.push([port.name, ...data]));
  const [first, second] = [midi.request(), midi.request()];
  assert.equal(midi.state.status, 'requesting');
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(nav.requests, 1);
  assert.deepEqual(nav.options, { sysex: false });
  assert.equal(await midi.request(), true);
  assert.equal(nav.requests, 1);
  nav.send('a', [0x90, 60, 100]);
  assert.deepEqual(seen, [['Keys', 0x90, 60, 100]]);
  assert.deepEqual(describeMidi(midi.state), { label: 'MIDI: Keys', tone: 'ok', text: '1 input connected.' });
});

test('restore reconnects silently only when permission is already granted', async () => {
  const granted = fakeNavigator({ permission: 'granted' });
  granted.plug('a', 'Keys');
  const midi = createMidiAccess({ navigator: granted });
  assert.equal(await midi.restore(), true);
  assert.equal(granted.requests, 1);
  assert.equal(midi.state.status, 'connected');

  const prompt = fakeNavigator({ permission: 'prompt' });
  const idle = createMidiAccess({ navigator: prompt });
  assert.equal(await idle.restore(), false);
  assert.equal(prompt.requests, 0, 'never prompts on load');
  assert.equal(idle.state.status, 'idle');
  // Granted later (e.g. in another tab or the site settings): connects then.
  prompt.setPermission('granted');
  await tick();
  assert.equal(idle.state.status, 'connected');

  const blocked = fakeNavigator({ permission: 'denied' });
  const denied = createMidiAccess({ navigator: blocked });
  assert.equal(await denied.restore(), false);
  assert.equal(blocked.requests, 0);
  assert.equal(denied.state.status, 'denied');

  // No Permissions API, or no 'midi' permission name: stays idle, no error.
  for (const nav of [fakeNavigator({ query: false }), { requestMIDIAccess() { throw Error('unexpected'); }, permissions: { query: async () => { throw TypeError('midi'); } } }]) {
    const quiet = createMidiAccess({ navigator: nav });
    assert.equal(await quiet.restore(), false);
    assert.equal(quiet.state.status, 'idle');
  }
});

test('denial, failure and missing Web MIDI are reported with how to fix them', async () => {
  const midi = createMidiAccess({ navigator: fakeNavigator({ answer: 'deny' }) });
  assert.equal(await midi.request(), false);
  assert.equal(midi.state.status, 'denied');
  assert.match(describeMidi(midi.state).text, /permission denied.*site settings.*Connect MIDI again/);
  assert.equal(describeMidi(midi.state).tone, 'error');

  const broken = createMidiAccess({ navigator: { requestMIDIAccess: () => Promise.reject(Error('No MIDI service')) } });
  assert.equal(await broken.request(), false);
  assert.equal(broken.state.status, 'error');
  assert.match(describeMidi(broken.state).text, /No MIDI service/);

  const safari = createMidiAccess({ navigator: {} });
  assert.equal(safari.supported, false);
  assert.equal(await safari.request(), false);
  assert.match(describeMidi(safari.state).text, /no Web MIDI \(Safari/);
  assert.match(describeMidi({ ...safari.state, secure: false }).text, /HTTPS or localhost/);
});

test('hot-plug and per-device enable decide which inputs are heard', async () => {
  const nav = fakeNavigator({ permission: 'granted' }), storage = new Map();
  const store = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) };
  const midi = createMidiAccess({ navigator: nav, storage: store });
  const states = [], seen = [];
  midi.subscribe(state => states.push(describeMidi(state).label));
  midi.onMessage((data, port) => seen.push(port.id));
  await midi.request();
  assert.equal(describeMidi(midi.state).label, 'MIDI: no devices');
  const keys = nav.plug('a', 'Keys'), knobs = nav.plug('b', 'Knobs');
  assert.deepEqual(states.slice(-2), ['MIDI: Keys', 'MIDI: 2 devices']);
  nav.send('a', [0x90, 60, 1]); nav.send('b', [0xb0, 1, 1]);
  assert.deepEqual(seen, ['a', 'b']);

  midi.setEnabled('b', false);
  assert.equal(knobs.onmidimessage, null);
  assert.equal(knobs.closed, 1, 'a switched-off device is closed for other applications');
  assert.equal(describeMidi(midi.state).text, '1 input connected, 1 switched off.');
  assert.deepEqual(JSON.parse(storage.get('pipe-go-doep.midi.disabled')), ['b']);

  nav.unplug('a');
  assert.deepEqual(midi.state.inputs.map(i => [i.id, i.connected, i.enabled]), [['a', false, true], ['b', true, false]]);
  assert.equal(describeMidi(midi.state).label, 'MIDI: all off');
  nav.plug('a', 'Keys'); // replugged: heard again
  assert.equal(typeof keys.onmidimessage, 'function');
  nav.send('a', [0x90, 61, 1]);
  assert.deepEqual(seen, ['a', 'b', 'a']);

  // The switched-off choice is remembered by a new page.
  const again = createMidiAccess({ navigator: nav, storage: store });
  await again.request();
  assert.deepEqual(again.state.inputs.map(i => i.enabled), [true, false]);
});

test('a revoked permission stops listening', async () => {
  const nav = fakeNavigator({ permission: 'granted' });
  const port = nav.plug('a', 'Keys');
  const midi = createMidiAccess({ navigator: nav });
  await midi.restore();
  assert.equal(typeof port.onmidimessage, 'function');
  nav.setPermission('denied');
  assert.equal(midi.state.status, 'denied');
  assert.equal(port.onmidimessage, null);
});

test('the MIDI mapper takes CCs from the shared access and arming learn asks for it', async () => {
  const nav = fakeNavigator();
  nav.plug('a', 'Knobs');
  const midi = createMidiAccess({ navigator: nav });
  const project = { id: 'p', sample_rate: 48000, nodes: [{ id: 'k', type: 'constant', params: { value: 0.5 } }] };
  const learned = [], access = [];
  const mapper = createMidiMapper({ access: midi, getProject: () => project, onLearn: m => learned.push(m), onPreview() {}, onCommit() {}, onAccess: ok => access.push(ok) });
  mapper.arm({ node: 'k', name: 'value' });
  assert.equal(nav.requests, 1, 'arming MIDI learn requested access');
  await tick();
  assert.deepEqual(access, [true]);
  nav.send('a', [0xb2, 21, 64]);
  assert.deepEqual(learned, [{ cc: 21, node: 'k', param: 'value', min: 0, max: 1 }]);
  mapper.arm({ node: 'k', name: 'value' });
  assert.equal(nav.requests, 1, 'no second request once connected');
  mapper.destroy();
  nav.send('a', [0xb0, 22, 64]);
  assert.equal(learned.length, 1, 'destroyed mapper no longer listens');
});
