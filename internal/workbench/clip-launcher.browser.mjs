// Integration check of live cue mode against a running static build
// (npm run dev): the clip launcher sends cues on the worker's read payloads
// and the engine's reported clip state flips exactly at the pattern boundary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(modulePath).href : 'playwright');
const url = process.env.WORKBENCH_URL || 'http://127.0.0.1:8797';

// Taps on read requests to the live worker and on its results.
function instrument() {
  window.wire = []; window.results = [];
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    postMessage(message, transfer) {
      if (message?.action === 'read') wire.push(JSON.parse(message.json));
      super.postMessage(message, transfer);
    }
    set onmessage(handler) {
      super.onmessage = event => {
        const data = event.data;
        if (data?.type === 'result' && 'performing' in data) results.push({ position: data.position, frames: data.frames, performing: data.performing, clips: data.clips });
        handler(event);
      };
    }
  };
}

test('clip launcher cues clips on read payloads and follows the engine state', { timeout: 120000 }, async () => {
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'],
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  try {
    const context = await browser.newContext({ viewport: { width: 1500, height: 1100 }, serviceWorkers: 'block' });
    await context.addInitScript(instrument);
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');
    const launcher = page.locator('#clip-launcher');
    // One column per track; cells stay disabled until live mode is on.
    assert.equal(await launcher.locator('.cl-head').count(), 6);
    assert.equal(await launcher.locator('.cl-cell[data-track="melody"]').first().isDisabled(), true);

    await page.click('#transport-play');
    await page.waitForFunction(() => results.length > 3);
    await launcher.locator('.cl-toggle input').check();
    await page.waitForFunction(() => wire.some(read => read.perform === true) && results.some(r => r.performing));
    assert.equal(await page.evaluate(() => results.at(-1).clips.length), 6);

    // Cue a pattern at the end of the current pattern.
    const cell = launcher.locator('.cl-cell[data-track="melody"]').nth(1);
    const pattern = await cell.getAttribute('data-pattern');
    await cell.click();
    await page.waitForFunction(() => wire.some(read => read.cues));
    const sent = await page.evaluate(() => wire.find(read => read.cues).cues);
    assert.deepEqual(sent, [{ track: 'melody', pattern, quantize: 'pattern' }]);
    await page.waitForFunction(() => results.some(r => r.clips?.[0]?.pending));
    const fire = await page.evaluate(() => results.find(r => r.clips?.[0]?.pending).clips[0].pending.frame);
    await page.waitForFunction(at => results.some(r => r.position + r.frames > at), fire, { timeout: 10000 });
    const states = await page.evaluate(at => results.filter(r => r.clips?.[0]?.pending || r.position + r.frames > at)
      .map(r => ({ end: r.position + r.frames, clip: r.clips[0] })), fire);
    for (const { end, clip } of states) {
      if (end <= fire) assert.equal(clip.pending.pattern, pattern, `pending until ${fire}`);
      else { assert.equal(clip.mode, 'pattern'); assert.equal(clip.pattern, pattern); assert.equal(clip.start, fire); assert.equal(clip.pending, null); break; }
    }
    // The UI follows once the speakers reach the boundary.
    await page.waitForFunction(name => document.querySelector(`#clip-launcher .cl-cell[data-track="melody"][data-pattern="${name}"]`).classList.contains('is-playing'), pattern, { timeout: 10000 });

    // A scene (row) cue on the next bar cues every track together.
    await launcher.locator('select').selectOption('4');
    await launcher.locator('.cl-scene[data-scene="2"]').click();
    await page.waitForFunction(() => wire.filter(read => read.cues).length === 2);
    const scene = await page.evaluate(() => wire.filter(read => read.cues)[1].cues);
    assert.equal(scene.length, 6);
    assert.ok(scene.every(cue => cue.entry === 2 && cue.quantize === '4'));
    await page.waitForFunction(() => {
      const last = results.at(-1).clips;
      return last.every(clip => clip.mode === 'order' && clip.entry >= 2 && !clip.pending);
    }, null, { timeout: 10000 });
    const starts = await page.evaluate(() => results.at(-1).clips.map(clip => clip.start));
    assert.equal(new Set(starts).size, 1, `tracks started together: ${starts}`);

    // Leaving live mode returns to the song.
    await launcher.locator('.cl-toggle input').uncheck();
    await page.waitForFunction(() => wire.some(read => read.perform === false) && !results.at(-1).performing);
    assert.equal(await launcher.locator('.cl-cell').first().isDisabled(), true);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
