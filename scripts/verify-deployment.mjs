import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Resolver } from 'node:dns/promises';
import https from 'node:https';

const origin = new URL(process.env.DEPLOYMENT_URL || 'https://pipe-go-doep.aquarat.co.uk');
// Public DNS avoids the LAN resolver's negative cache after a new domain is added.
const resolver = new Resolver();
resolver.setServers(['1.1.1.1', '1.0.0.1']);
const address = origin.protocol === 'https:' ? (await resolver.resolve4(origin.hostname))[0] : null;
async function get(path) {
  const url = new URL(path, origin);
  if (!address) return fetch(url);
  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      lookup: (_host, options, callback) => options.all
        ? callback(null, [{ address, family: 4 }])
        : callback(null, address, 4),
      timeout: 30000,
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve(new Response(Buffer.concat(chunks), {
        status: response.statusCode, headers: response.headers,
      })));
    });
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error(`Timed out: ${path}`)));
  });
}
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
// A fresh deploy can take a little while to reach every edge location, so a
// mismatch is retried for up to about two minutes before the check fails.
async function verify() {
  const page = await get('/');
  assert.equal(page.status, 200, 'public homepage');
  // Zone-level Cloudflare features (bot detection, Web Analytics) may inject
  // scripts into HTML; the page's own CSP blocks them. Compare without them.
  const html = (await page.text()).replace(/<script\b[^>]*>[\s\S]*?<\/script>\n?/g,
    element => /cdn-cgi\/challenge-platform|cloudflareinsights\.com/.test(element) ? '' : element);
  assert.match(html, /\/static\/app\.js/);
  assert.equal(hash(html), hash(await readFile('dist/index.html')), 'deployed hash: /');
  assert.match(page.headers.get('content-security-policy'), /'wasm-unsafe-eval'/);
  assert.equal(page.headers.get('cross-origin-opener-policy'), null);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  assert.deepEqual(await (await get('/runtime.json')).json(), { renderer: 'wasm' });
  const examples = JSON.parse(await readFile('dist/examples/index.json', 'utf8'));
  assert.ok(examples.length > 0);
  const worker = await get('/sw.js');
  assert.equal(worker.status, 200, '/sw.js');
  // Browsers register a service worker only from a JavaScript MIME type.
  assert.match(worker.headers.get('content-type'), /^(?:text|application)\/javascript/, '/sw.js content type');
  assert.equal(hash(Buffer.from(await worker.arrayBuffer())), hash(await readFile('dist/sw.js')), 'deployed hash: /sw.js');
  for (const path of ['/runtime.json', ...(await readdir('dist/static')).map(name => `/static/${name}`),
    ...(await readdir('dist/examples')).map(name => `/examples/${name}`)]) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    if (path.endsWith('.wasm')) assert.match(response.headers.get('content-type'), /^application\/wasm/);
    assert.equal(hash(Buffer.from(await response.arrayBuffer())), hash(await readFile(`dist${path}`)), `deployed hash: ${path}`);
    console.log(`Verified ${path}`);
  }
  // Nothing dynamic remains: the old API paths and build-only files are absent.
  for (const path of ['/_headers', '/api/runtime', '/api/examples', '/.env', '/go.mod', '/worker/index.js', '/static/app.js.map', '/static/rack-model.test.mjs']) {
    assert.equal((await get(path)).status, 404, `absent: ${path}`);
  }
}
for (let attempt = 1; ; attempt++) {
  try { await verify(); break; }
  catch (error) {
    if (attempt >= 8 || !(error instanceof assert.AssertionError)) throw error;
    console.log(`Attempt ${attempt} failed (${error.message.split('\n')[0]}); retrying in 15 s`);
    await new Promise(resolve => setTimeout(resolve, 15000));
  }
}
console.log(`Static site, headers, offline worker and all asset hashes verified at ${origin.origin}`);
