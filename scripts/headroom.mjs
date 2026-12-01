// Real-time headroom: renders every bundled example through the live engine in
// 2048-frame blocks, natively and as WebAssembly under node (the engine the
// browser runs), and prints × real time per example. Usage:
//   node scripts/headroom.mjs [--min N]   (N: fail any WASM render below N×)
import { access } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const at = process.argv.indexOf('--min'), minimum = at > 0 ? process.argv[at + 1] : '';
const goroot = execFileSync('go', ['env', 'GOROOT'], { cwd: root, encoding: 'utf8' }).trim();
let runner = join(goroot, 'lib/wasm/go_js_wasm_exec');
try { await access(runner); } catch { runner = join(goroot, 'misc/wasm/go_js_wasm_exec'); }
// As in test-wasm.mjs: Go/WASM has a small argv/environment area.
const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'GOROOT', 'GOPATH', 'GOCACHE', 'GOTOOLCHAIN']
  .filter(key => process.env[key]).map(key => [key, process.env[key]]));
const test = ['test', '-count=1', '-v', '-run', '^TestHeadroom$', './internal/engine'];
for (const [label, extra, args] of [['native', {}, test], ['wasm', { GOOS: 'js', GOARCH: 'wasm', PGD_HEADROOM_MIN: minimum }, ['test', '-exec', runner, ...test.slice(1)]]]) {
  const out = execFileSync('go', args, { cwd: root, env: { ...env, ...extra, PGD_HEADROOM: '1' }, encoding: 'utf8' });
  for (const line of out.split('\n')) if (line.includes('headroom ')) console.log(`${label.padEnd(6)} ${line.replace(/^.*headroom /, '')}`);
}
