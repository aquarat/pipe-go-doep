// Regression tests from the independent review of live cue mode: cue
// coalescing, and pause/resume/edits in live mode keeping clips (no re-seek).
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(modulePath).href : 'playwright');
const url = process.env.WORKBENCH_URL || 'http://127.0.0.1:8797';

function instrument() {
  window.wire = []; window.results = [];
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    postMessage(message, transfer) {
      if (message?.type === 'request') wire.push({ action: message.action, at: performance.now(), body: message.action === 'open' || message.action === 'update' ? null : JSON.parse(message.json) });
      super.postMessage(message, transfer);
    }
    set onmessage(handler) {
      super.onmessage = event => {
        const data = event.data;
        if (data?.type === 'result') results.push({ status: data.status, error: data.error, position: data.position, frames: data.frames, performing: data.performing, clips: data.clips });
        handler(event);
      };
    }
  };
}

async function open(browser) {
  const context = await browser.newContext({ viewport: { width: 1500, height: 1100 }, serviceWorkers: 'block' });
  await context.addInitScript(instrument);
  const page = await context.newPage();
  page.errors = [];
  page.on('pageerror', error => page.errors.push(error.message));
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');
  return page;
}
const launch = () => chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'],
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });

test('cues queued while stopped coalesce to one per track', { timeout: 60000 }, async () => {
  const browser = await launch();
  try {
    const page = await open(browser);
    const launcher = page.locator('#clip-launcher');
    await launcher.locator('.cl-toggle input').check();
    for (let i = 0; i < 11; i++) await launcher.locator('button', { hasText: 'Stop all' }).click(); // 66 cues
    await page.click('#transport-play');
    await page.waitForFunction(() => results.some(r => r.status && r.status !== 200) || results.filter(r => r.performing).length > 5, null, { timeout: 20000 });
    const failed = await page.evaluate(() => results.find(r => r.status && r.status !== 200));
    const sent = await page.evaluate(() => wire.filter(w => w.body?.cues).map(w => w.body.cues.length));
    const state = await page.locator('#transport-state').textContent().catch(() => '');
    assert.equal(failed, undefined, `read with ${sent[0]} cues rejected: ${failed?.error}`);
    assert.deepEqual(sent, [6]);
  } finally { await browser.close(); }
});

test('pause and resume in live mode past the song end carry on without a seek', { timeout: 90000 }, async () => {
  const browser = await launch();
  try {
    const page = await open(browser);
    const launcher = page.locator('#clip-launcher');
    await page.click('#transport-play');
    await page.waitForFunction(() => results.filter(r => 'performing' in r).length > 3);
    await launcher.locator('.cl-toggle input').check();
    await page.waitForFunction(() => results.some(r => r.performing));
    // Seek near the end (38 s) and play on past it.
    await page.evaluate(() => { const s = document.querySelector('#transport-seek'); s.value = '37'; s.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.waitForFunction(() => results.some(r => r.performing && r.position > 44100 * 39.5), null, { timeout: 30000 });
    await page.click('#transport-play'); // pause
    await page.waitForTimeout(300);
    const mark = await page.evaluate(() => wire.length);
    await page.click('#transport-play'); // resume
    await page.waitForFunction(m => wire.slice(m).some(w => w.action === 'read'), mark, { timeout: 10000 });
    const after = await page.evaluate(m => wire.slice(m).filter(w => w.action === 'seek' || w.action === 'read').slice(0, 3), mark);
    assert.ok(!after.some(w => w.action === 'seek'), `resume sent ${JSON.stringify(after.find(w => w.action === 'seek'))} (restarts the song; clips lost)`);
  } finally { await browser.close(); }
});

test('with the loop enabled, pause and resume in live mode carry on without a seek', { timeout: 90000 }, async () => {
  const browser = await launch();
  try {
    const page = await open(browser);
    const launcher = page.locator('#clip-launcher');
    await page.locator('#transport-loop').check(); // beats 0..4 = 1.5 s
    await launcher.locator('.cl-toggle input').check();
    await page.click('#transport-play');
    await page.waitForFunction(() => results.some(r => r.performing && r.position > 44100 * 4), null, { timeout: 30000 });
    // Cue a pattern loop so there's a clip to lose.
    await launcher.locator('.cl-cell[data-track="melody"]').nth(1).click();
    await page.waitForTimeout(3000);
    await page.click('#transport-play'); // pause
    await page.waitForTimeout(300);
    const mark = await page.evaluate(() => wire.length);
    await page.click('#transport-play'); // resume
    await page.waitForFunction(m => wire.slice(m).some(w => w.action === 'read'), mark, { timeout: 10000 });
    const after = await page.evaluate(m => wire.slice(m).filter(w => w.action === 'seek' || w.action === 'read').slice(0, 3), mark);
    const clip = await page.evaluate(() => results.filter(r => r.clips).at(-1).clips[0]);
    assert.equal(clip.mode, 'pattern', JSON.stringify(clip));
    assert.ok(!after.some(w => w.action === 'seek'), `resume sent ${JSON.stringify(after.find(w => w.action === 'seek'))}`);
  } finally { await browser.close(); }
});

test('a sample-rate edit in live mode past the song end keeps playing', { timeout: 90000 }, async () => {
  const browser = await launch();
  try {
    const page = await open(browser);
    const launcher = page.locator('#clip-launcher');
    await page.click('#transport-play');
    await page.waitForFunction(() => results.filter(r => 'performing' in r).length > 3);
    await launcher.locator('.cl-toggle input').check();
    await page.waitForFunction(() => results.some(r => r.performing));
    await page.evaluate(() => { const s = document.querySelector('#transport-seek'); s.value = '37.5'; s.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.waitForFunction(() => results.some(r => r.performing && r.position > 44100 * 38.5), null, { timeout: 30000 });
    const mark = await page.evaluate(() => results.length);
    await page.locator('#source-pane').evaluate(node => { node.closest('details#json-pane').open = true; node.open = true; });
    const source = JSON.parse(await page.locator('#editor').inputValue());
    source.sample_rate = 48000;
    await page.locator('#editor').fill(JSON.stringify(source, null, 2));
    await page.click('#apply-source');
    await page.waitForFunction(m => results.slice(m).some(r => r.performing && r.position > 48000 * 38.5), mark, { timeout: 20000 });
    const failures = await page.evaluate(m => results.slice(m).filter(r => r.status && r.status !== 200), mark);
    assert.deepEqual(failures, []);
    assert.deepEqual(page.errors, []);
  } finally { await browser.close(); }
});
