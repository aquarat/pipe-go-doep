import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareProject, migrateProject, SCORE_VERSION, UUID, escapePointer, atPointer, setPointer, soundSignature, storeProjectState, readProjectState, listSavedProjects } from './project-state.js';

test('legacy identity and metadata round trip without changing sound', () => {
  const old = { version: 2, title: 'test', nodes: [], seed: 42 };
  const before = soundSignature(old), project = prepareProject(structuredClone(old));
  assert.match(project.id, UUID); assert.deepEqual(project._ui.tree_expanded, []);
  assert.equal(soundSignature(project), before);
  project._ui.tree_expanded.push('', '/nodes');
  const reopened = prepareProject(JSON.parse(JSON.stringify(project)));
  assert.equal(reopened.id, project.id); assert.deepEqual(reopened._ui.tree_expanded, ['', '/nodes']);
  assert.equal(soundSignature(reopened), before);
});

test('JSON Pointer escaping and prototype keys remain ordinary data', () => {
  const p = JSON.parse('{"a/b":{"~key":2},"__proto__":{"safe":3}}');
  assert.equal(escapePointer('a/b~'), 'a~1b~0');
  assert.equal(atPointer(p, '/a~1b/~0key'), 2);
  setPointer(p, '/a~1b/~0key', 4); assert.equal(p['a/b']['~key'], 4);
  setPointer(p, '/__proto__/safe', 5); assert.equal(p.__proto__.safe, 5);
  assert.equal({}.safe, undefined);
  assert.throws(() => setPointer(p, '/constructor/prototype/x', 1));
});

test('browser state is isolated by project UUID', () => {
  const data = new Map(), storage = { getItem: k => data.get(k) ?? null, setItem: (k,v) => data.set(k,v), key: i => [...data.keys()][i], get length() { return data.size; } };
  const a = prepareProject({}).id, b = prepareProject({}).id;
  storeProjectState(storage, a, { title: 'A', draft: '{}', panes: { json: true } });
  storeProjectState(storage, b, { title: 'B', draft: '{}', panes: { json: false } });
  assert.equal(readProjectState(storage, a).panes.json, true);
  assert.equal(readProjectState(storage, b).panes.json, false);
  assert.equal(listSavedProjects(storage).length, 2);
});

test('version 1 projects migrate to version 2 like score.Migrate', () => {
  const v1 = { version: 1, nodes: [
    { id: 'seq', type: 'sequence', track: 'lead' },
    { id: 'osc', type: 'saw', params: { freq: 440, reset: 0 } },
    { id: 'lp', type: 'lowpass', params: { cutoff: 900, in: 0 } },
  ], connections: [{ from: 'seq.freq', to: 'osc.freq' }, { from: 'osc.out', to: 'lp.in' }, { from: 'seq.velocity', to: 'lp.cutoff', scale: 4000 }] };
  const project = structuredClone(v1);
  assert.equal(migrateProject(project), true);
  assert.equal(project.version, SCORE_VERSION);
  // Knobs a cable replaced in v1 are gone; unpatched knobs stay.
  assert.deepEqual(project.nodes[1].params, { reset: 0 });
  assert.deepEqual(project.nodes[2].params, {});
  assert.deepEqual(project.connections, v1.connections);
  assert.equal(migrateProject(project), false, 'idempotent');
  for (const other of [{ version: 3, nodes: [] }, { nodes: [] }, null, []]) assert.equal(migrateProject(other), false);
  // prepareProject (every load path) migrates.
  assert.equal(prepareProject(structuredClone(v1)).version, 2);
});
