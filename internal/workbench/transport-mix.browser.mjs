// Optional integration check of track mute/solo and render options against a
// running static build (npm run dev). Playwright is a development-only
// dependency; point PLAYWRIGHT_MODULE at an external install.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(modulePath).href : 'playwright');
const url = process.env.WORKBENCH_URL || 'http://127.0.0.1:8797';
const TRACKS = ['melody', 'counter', 'bass', 'hat', 'snare', 'thud'];

// Taps on what the page sends to the live and render workers and to the
// audio worklet.
function instrument() {
  window.wire = []; window.renders = []; window.blocks = []; window.clicked = 0;
  document.addEventListener('click', () => { window.clicked = performance.now(); }, true);
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    postMessage(message, transfer) {
      if (message?.type === 'request' && message.epoch !== undefined) wire.push({ at: performance.now(), action: message.action, ...(message.action === 'read' ? JSON.parse(message.json) : {}) });
      if (message?.type === 'request' && message.action === 'render') renders.push(message.options ? JSON.parse(message.options) : null);
      super.postMessage(message, transfer);
    }
  };
  // The native workbench renders on its server: /api/render?options=...
  const nativeFetch = window.fetch;
  window.fetch = (input, init) => {
    const target = new URL(typeof input === 'string' ? input : input.url, location.href);
    if (target.pathname === '/api/render') { const o = target.searchParams.get('options'); renders.push(o ? JSON.parse(o) : null); }
    return nativeFetch(input, init);
  };
  const NativeNode = window.AudioWorkletNode;
  window.AudioWorkletNode = class extends NativeNode {
    constructor(...args) {
      super(...args);
      const post = this.port.postMessage.bind(this.port);
      this.port.postMessage = (message, transfer) => {
        if (message?.type === 'block') {
          let peak = 0;
          for (const v of message.body) peak = Math.max(peak, Math.abs(v));
          blocks.push({ at: performance.now(), peak, free: false });
        }
        return post(message, transfer);
      };
    }
  };
}

// Stored ZIP entry names (the page writes one with zip-store.js).
function zipNames(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), end = bytes.length - 22, names = [];
  let at = view.getUint32(end + 16, true);
  for (let i = 0; i < view.getUint16(end + 10, true); i++) {
    const length = view.getUint16(at + 28, true);
    names.push(new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + length)));
    at += 46 + length;
  }
  return names;
}

test('mute/solo reach the live engine within one read and combine with live input', { timeout: 120000 }, async () => {
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'],
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  try {
    const context = await browser.newContext({ viewport: { width: 1500, height: 1100 }, serviceWorkers: 'block' });
    await context.addInitScript(instrument);
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');
    const strip = page.locator('#transport-tracks');
    assert.deepEqual(await strip.locator('.transport-track-name').allTextContents(), TRACKS);
    const button = (kind, track) => strip.locator(`button[data-kind=${kind}][data-track=${track}]`);
    const now = () => page.evaluate(() => performance.now());
    // The first read sent after `from` (a gesture) and how many reads came before it.
    const firstReadAfter = async (from, predicate) => page.evaluate(([gesture, source]) => new Promise((resolve, reject) => {
      const at = gesture === 'click' ? window.clicked : gesture;
      const test = new Function('r', `return (${source})(r)`), started = performance.now();
      const poll = () => {
        const after = wire.filter(r => r.at >= at);
        const reads = after.filter(r => r.action === 'read'), index = reads.findIndex(r => test(r));
        if (index >= 0) resolve({ index, read: reads[index], seeks: after.filter(r => r.action === 'seek' || r.action === 'open').length });
        else if (performance.now() - started > 5000) reject(new Error('no matching read: ' + JSON.stringify(reads.slice(-3))));
        else setTimeout(poll, 20);
      };
      poll();
    }), [from, predicate.toString()]);
    const peakBetween = (from, to) => page.evaluate(([a, b]) => Math.max(0, ...blocks.filter(x => x.at >= a && x.at <= b).map(x => x.peak)), [from, to]);

    await page.click('#transport-play');
    await page.waitForFunction(() => wire.filter(r => r.action === 'read').length > 4 && blocks.length > 4);
    // Mute: the very next read carries it, with no seek or reopen.
    await button('mute', 'bass').click();
    let hit = await firstReadAfter('click', r => r.voices?.bass?.mute === true && r.voices.bass.active === false);
    assert.equal(hit.index, 0, 'mute rides on the first read after the click');
    assert.equal(hit.seeks, 0, 'mute does not seek or rebuild the stream');
    assert.equal(await button('mute', 'bass').getAttribute('aria-pressed'), 'true');
    // Solo melody: every other track is muted, melody is not.
    await button('solo', 'melody').click();
    hit = await firstReadAfter('click', r => !!r.voices);
    assert.equal(hit.index, 0);
    assert.deepEqual(Object.keys(hit.read.voices).sort(), TRACKS.filter(t => t !== 'melody').sort());
    assert.ok(Object.values(hit.read.voices).every(v => v.mute && !v.active));
    assert.equal(await strip.locator('.transport-track.is-muted').count(), 5);
    // Mute everything: the patch goes quiet (envelopes and echoes die away).
    await button('mute', 'melody').click();
    await page.waitForTimeout(3000);
    const quietFrom = await now();
    await page.waitForTimeout(800);
    assert.ok(await peakBetween(quietFrom, await now()) < 2e-3, 'all tracks muted is silent');
    // Clear: an empty voice map hands every track back to the score.
    let at = await now();
    await button('mute', 'melody').click(); await button('solo', 'melody').click(); await button('mute', 'bass').click();
    hit = await firstReadAfter(at, r => r.voices && Object.keys(r.voices).length === 0);
    assert.equal(hit.seeks, 0);
    const loudFrom = await now();
    await page.waitForTimeout(1500);
    assert.ok(await peakBetween(loudFrom, await now()) > .01, 'unmuted score plays again');
    await page.click('#transport-stop');

    // Mutes are saved per project in this browser.
    await button('mute', 'hat').click();
    await page.waitForTimeout(400);
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');
    assert.equal(await button('mute', 'hat').getAttribute('aria-pressed'), 'true');
    assert.equal(await button('mute', 'bass').getAttribute('aria-pressed'), 'false');

    // Monitor mode: live input on a user-muted track still sounds; the voice
    // keeps mute (score silent) and the user's other mutes ride along.
    await page.selectOption('#input-track', 'hat');
    await page.check('#input-enabled');
    await page.waitForFunction(() => wire.some(r => r.free));
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    at = await now();
    await page.keyboard.down('a');
    hit = await firstReadAfter(at, r => r.free && r.voices?.hat?.active === true);
    assert.equal(hit.read.voices.hat.mute, true);
    await page.waitForFunction(from => blocks.some(b => b.at >= from && b.peak > .01), at);
    await page.keyboard.up('a');
    // Unmuting the live-played track keeps its score silent while input is on.
    at = await now();
    await button('mute', 'hat').click();
    hit = await firstReadAfter(at, r => !!r.voices);
    assert.equal(hit.read.voices.hat.mute, true);
    await page.uncheck('#input-enabled');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('render options: loop range, repeats, mutes and stems', { timeout: 180000 }, async () => {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  try {
    const context = await browser.newContext({ viewport: { width: 1500, height: 1100 }, acceptDownloads: true, serviceWorkers: 'block' });
    await context.addInitScript(instrument);
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');
    const rendered = async () => {
      await page.waitForFunction(() => !document.querySelector('#render').disabled && /rendered in|stem/.test(document.querySelector('#status').textContent), null, { timeout: 120000 });
      return page.locator('#status').textContent();
    };

    // A plain render sends no options.
    await page.click('#render');
    await rendered();
    assert.deepEqual(await page.evaluate(() => renders), [null]);
    assert.equal(await page.locator('#download').getAttribute('download'), 'lantern-duel.wav');

    // Loop range 4–8 beats, twice, with bass muted.
    await page.fill('#transport-loop-start', '4'); await page.fill('#transport-loop-end', '8');
    await page.locator('#transport-loop-end').dispatchEvent('change');
    await page.locator('#transport-tracks button[data-kind=mute][data-track=bass]').click();
    await page.click('#render-options summary');
    // The popover shows what it will use once it opens (toggle is async).
    await page.waitForFunction(() => document.querySelector('#render-range-beats').textContent === 'beats 4–8');
    assert.equal(await page.locator('#render-mutes-list').textContent(), '(bass)');
    await page.check('#render-range');
    await page.fill('#render-repeats', '2');
    await page.click('#render');
    assert.match(await rendered(), /WAV player/);
    assert.deepEqual(await page.evaluate(() => renders.at(-1)), { mute: ['bass'], start_beat: 4, end_beat: 8, repeats: 2 });
    // 4 beats at 160 BPM = 1.5 s, twice, plus the 2 s tail.
    await page.waitForFunction(() => Number.isFinite(document.querySelector('#audio').duration));
    const seconds = await page.evaluate(() => document.querySelector('#audio').duration);
    assert.ok(Math.abs(seconds - 5) < .01, `range render lasts ${seconds}s`);
    assert.equal(await page.locator('#download').getAttribute('download'), 'lantern-duel-beats-4-8-x2-muted.wav');
    assert.equal(await page.locator('#render-state').textContent(), 'Rendered range · bass muted · WAV player only');

    // Stems: one WAV per unmuted track in one ZIP, same range and repeats.
    const download = page.waitForEvent('download');
    await page.click('#render-stems');
    const file = await download;
    assert.equal(file.suggestedFilename(), 'lantern-duel-stems-beats-4-8-x2.zip');
    const names = zipNames(new Uint8Array(await readFile(await file.path())));
    assert.deepEqual(names, TRACKS.filter(t => t !== 'bass').map(t => `lantern-duel-${t}-beats-4-8-x2.wav`));
    const stemOptions = await page.evaluate(() => renders.slice(-5));
    assert.deepEqual(stemOptions[0], { mute: TRACKS.filter(t => t !== 'melody'), start_beat: 4, end_beat: 8, repeats: 2 });
    assert.match(await rendered(), /Rendered 5 stems/);

    // A mute-only full render keeps the timeline, so it plays through the
    // transport, but the monitor and the transport both say what is missing.
    await page.uncheck('#render-range'); await page.fill('#render-repeats', '1');
    await page.click('#render');
    assert.match(await rendered(), /Rendered with bass muted/);
    assert.deepEqual(await page.evaluate(() => renders.at(-1)), { mute: ['bass'] });
    assert.equal(await page.locator('#render-state').textContent(), 'Rendered · bass muted · ready to play');
    await page.selectOption('#transport-mode', 'rendered');
    await page.waitForFunction(() => /bass muted/.test(document.querySelector('#transport-state').textContent));
    assert.equal(await page.locator('#transport-state').textContent(), 'Rendered WAV · bass muted · snapshot of the last render');
    // Without mutes the labels are the plain ones again.
    await page.uncheck('#render-mutes');
    await page.click('#render');
    await rendered();
    assert.deepEqual(await page.evaluate(() => renders.at(-1)), null);
    assert.equal(await page.locator('#render-state').textContent(), 'Rendered · ready to play');
    assert.equal(await page.locator('#transport-state').textContent(), 'Rendered WAV · snapshot of the last render');

    // Bad options are reported, not sent.
    await page.fill('#render-repeats', '0');
    const before = await page.evaluate(() => renders.length);
    await page.click('#render');
    await page.waitForFunction(() => /Repeats/.test(document.querySelector('#status').textContent));
    assert.equal(await page.evaluate(() => renders.length), before);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
