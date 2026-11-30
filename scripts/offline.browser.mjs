// Optional check against a running static build (`npm run dev`, or the public
// site via WORKBENCH_URL): after one online visit the workbench opens, loads
// examples, validates and renders with the network switched off. Playwright is
// a development-only dependency; point PLAYWRIGHT_MODULE at an external install.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(modulePath).href : 'playwright');
const url = process.env.WORKBENCH_URL || 'http://127.0.0.1:8797';

test('workbench works offline after one online visit', { timeout: 180000 }, async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  try {
    const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('#editor')?.value.includes('sample_rate'));
    // Wait for the service worker to control the page and finish its copy.
    const offlineSet = await page.evaluate(async () => {
      const deadline = Date.now() + 30000;
      while (!navigator.serviceWorker.controller) {
        if (Date.now() > deadline) throw new Error('no service worker controls the page after 30 s');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const names = (await caches.keys()).filter(name => name.startsWith('pipe-go-doep-'));
      const cache = await caches.open(names[0]);
      return { names, paths: (await cache.keys()).map(request => new URL(request.url).pathname) };
    });
    assert.equal(offlineSet.names.length, 1);
    for (const path of ['/', '/runtime.json', '/static/app.js', '/static/synth.wasm', '/static/wasm_exec.js', '/examples/index.json']) {
      assert.ok(offlineSet.paths.includes(path), `offline copy has ${path}`);
    }

    await context.setOffline(true);
    assert.equal(await page.evaluate(() => fetch('/runtime.json?probe').then(() => 'reached', () => 'offline')), 'offline',
      'a request the offline copy does not hold fails, so the network is really off');
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#editor')?.value.includes('sample_rate'));
    const examples = await page.locator('#examples option').evaluateAll(options => options.map(option => option.value));
    assert.ok(examples.length >= 2, `examples listed offline: ${examples}`);
    for (const name of examples) {
      await page.selectOption('#examples', name);
      await page.click('#load');
      await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Project opened'));
    }
    await page.click('#validate');
    await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Valid project'), null, { timeout: 60000 });
    await page.click('#render');
    await page.waitForFunction(() => document.querySelector('#render-state').textContent === 'Rendered · ready to play', null, { timeout: 120000 });
    assert.match(await page.locator('#audio').getAttribute('src'), /^blob:/);

    // A new tab opened while offline also starts from the offline copy.
    const second = await context.newPage();
    second.on('pageerror', error => errors.push(error.message));
    await second.goto(url);
    await second.waitForFunction(() => document.querySelector('#editor')?.value.includes('sample_rate'));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
