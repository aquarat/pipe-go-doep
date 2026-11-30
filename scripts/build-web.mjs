import { cp, mkdir, readdir, readFile, rm, access, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const staticDir = join(dist, 'static');
await rm(dist, { recursive: true, force: true });
await mkdir(staticDir, { recursive: true });
await mkdir(join(dist, 'examples'), { recursive: true });
await cp(join(root, 'internal/workbench/index.html'), join(dist, 'index.html'));
const sourceStatic = join(root, 'internal/workbench/static');
for (const entry of await readdir(sourceStatic, { withFileTypes: true })) {
  if (entry.isFile() && /\.(js|css)$/.test(entry.name) && !/\.(test|spec|browser)\./.test(entry.name)) {
    await cp(join(sourceStatic, entry.name), join(staticDir, entry.name));
  }
}
const examples = (await readdir(join(root, 'examples'), { withFileTypes: true }))
  .filter(entry => entry.isFile() && entry.name.endsWith('.json') && entry.name !== 'index.json').map(entry => entry.name).sort();
for (const name of examples) await cp(join(root, 'examples', name), join(dist, 'examples', name));
await writeFile(join(dist, 'examples/index.json'), `${JSON.stringify(examples)}\n`);
// The page asks runtime.json which renderer to use; the native Go workbench
// answers the same path with "server".
await writeFile(join(dist, 'runtime.json'), `${JSON.stringify({ renderer: 'wasm' })}\n`);

execFileSync('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', join(staticDir, 'synth.wasm'), './cmd/pipe-go-doep-wasm'], {
  cwd: root, env: { ...process.env, GOOS: 'js', GOARCH: 'wasm' }, stdio: 'inherit',
});
const goroot = execFileSync('go', ['env', 'GOROOT'], { cwd: root, encoding: 'utf8' }).trim();
let wasmExec = join(goroot, 'lib/wasm/wasm_exec.js');
try { await access(wasmExec); } catch { wasmExec = join(goroot, 'misc/wasm/wasm_exec.js'); }
await cp(wasmExec, join(staticDir, 'wasm_exec.js'));

// Every published file, as the URL path the browser requests. index.html is
// requested as "/".
async function files(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await files(path));
    else if (entry.isFile()) result.push(path);
  }
  return result;
}
const published = (await files(dist)).sort();
const assets = published.map(path => {
  const url = '/' + relative(dist, path).split(sep).join('/');
  return url === '/index.html' ? '/' : url;
});
const version = createHash('sha256');
for (const [index, path] of published.entries()) {
  version.update(assets[index]).update('\0').update(await readFile(path)).update('\0');
}
const worker = (await readFile(join(root, 'internal/workbench/sw.js'), 'utf8'))
  .replace("'__VERSION__'", JSON.stringify(version.digest('hex').slice(0, 16)))
  .replace('__ASSETS__', JSON.stringify(assets));
await writeFile(join(dist, 'sw.js'), worker);

// Response headers for the static host (Cloudflare Workers Static Assets reads
// _headers and does not publish it). The CSP matches the native workbench's
// apart from the extra image/object/form restrictions.
const policy = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');
// File names are stable, so browsers revalidate after each deployment. No
// COOP/COEP: pop-out panes adopt the parent's DOM.
await writeFile(join(dist, '_headers'), [
  '/*',
  `  Content-Security-Policy: ${policy}`,
  '  X-Content-Type-Options: nosniff',
  '  Referrer-Policy: same-origin',
  '  Cache-Control: no-cache',
  '',
].join('\n'));
console.log(`Built static browser workbench in ${dist} (${assets.length} files)`);
