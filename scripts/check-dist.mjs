// Checks the static build in dist/: everything the page requests is a file,
// the service worker's offline set lists exactly the published files, and the
// headers file carries the policy. Run after `npm run build`.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'dist');
async function files(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await files(path));
    else result.push('/' + relative(dist, path).split(sep).join('/'));
  }
  return result;
}
const published = (await files(dist)).sort();

assert.deepEqual(JSON.parse(await readFile(join(dist, 'runtime.json'), 'utf8')), { renderer: 'wasm' });
const examples = JSON.parse(await readFile(join(dist, 'examples/index.json'), 'utf8'));
assert.ok(examples.length > 0, 'examples');
for (const name of examples) assert.ok(published.includes(`/examples/${name}`), name);
for (const path of ['/index.html', '/static/app.js', '/static/synth.wasm', '/static/wasm_exec.js', '/sw.js', '/_headers']) {
  assert.ok(published.includes(path), path);
}
for (const path of published) {
  assert.doesNotMatch(path, /\/\.|\.(?:map|mjs|go|env|ts)$|\.(?:test|spec|browser)\./, `build-only file published: ${path}`);
}

const worker = await readFile(join(dist, 'sw.js'), 'utf8');
const version = worker.match(/^const VERSION = "([0-9a-f]{16})";$/m);
assert.ok(version, 'service worker version');
const assets = JSON.parse(worker.match(/^const ASSETS = (\[.*\]);$/m)[1]);
const expected = published.filter(path => path !== '/sw.js' && path !== '/_headers')
  .map(path => path === '/index.html' ? '/' : path).sort();
assert.deepEqual([...assets].sort(), expected, 'offline set matches published files');

const headers = await readFile(join(dist, '_headers'), 'utf8');
assert.match(headers, /^\/\*\n/);
assert.match(headers, /^  Content-Security-Policy: .*'wasm-unsafe-eval'.*worker-src 'self'.*connect-src 'self'/m);
assert.match(headers, /^  Cache-Control: no-cache$/m);
assert.doesNotMatch(headers, /Cross-Origin-(?:Opener|Embedder)-Policy/i);
console.log(`dist checked: ${published.length} files, offline set ${version[1]} with ${assets.length} entries`);
