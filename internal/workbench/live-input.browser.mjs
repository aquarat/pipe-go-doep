// Optional integration check of live keyboard input against a running static
// build (npm run dev). Playwright is a development-only dependency; point
// PLAYWRIGHT_MODULE at an external install.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(modulePath).href : 'playwright');
const url = process.env.WORKBENCH_URL || 'http://127.0.0.1:8797';

// A fake Web MIDI keyboard, and taps on what the page sends to the live worker
// and to the audio worklet.
function instrument() {
  window.wire = []; window.blocks = [];
  const input = { id: 'fake', name: 'Test Keys', state: 'connected', onmidimessage: null };
  window.midiSend = bytes => input.onmidimessage?.({ data: new Uint8Array(bytes), timeStamp: performance.now() });
  Object.defineProperty(navigator, 'requestMIDIAccess', {
    value: async () => ({ inputs: new Map([['fake', input]]), outputs: new Map(), onstatechange: null }),
  });
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    postMessage(message, transfer) {
      if (message?.action === 'read') wire.push({ at: performance.now(), ...JSON.parse(message.json) });
      super.postMessage(message, transfer);
    }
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
          blocks.push({ at: performance.now(), peak });
        }
        return post(message, transfer);
      };
    }
  };
}

test('live keyboard and MIDI play the patch, record takes and write them into the score', { timeout: 120000 }, async () => {
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'],
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  try {
    const context = await browser.newContext({ viewport: { width: 1500, height: 1100 }, acceptDownloads: true, serviceWorkers: 'block' });
    await context.addInitScript(instrument);
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');
    const project = async () => JSON.parse(await page.locator('#editor').inputValue());
    const peakSince = (at, ms = 0) => page.evaluate(([from, wait]) => new Promise(resolve => setTimeout(() =>
      resolve(Math.max(0, ...blocks.filter(b => b.at >= from).map(b => b.peak))), wait)), [at, ms]);
    const now = () => page.evaluate(() => performance.now());

    assert.deepEqual(await page.locator('#input-track option').allTextContents(), ['melody', 'counter', 'bass', 'hat', 'snare', 'thud']);
    assert.equal(await page.locator('#record').isDisabled(), true);
    await page.selectOption('#input-track', 'melody');
    await page.check('#input-enabled');
    // Monitor mode: free reads with the score silent, in small blocks.
    await page.waitForFunction(() => wire.some(r => r.free) && blocks.length > 5);
    const quiet = await now();
    assert.ok(await peakSince(quiet, 300) < 1e-3, 'silent until a key is played');
    const reads = await page.evaluate(() => wire.filter(r => r.free).map(r => r.frames));
    assert.ok(Math.max(...reads) <= 1024, `live blocks are small: ${Math.max(...reads)}`);
    assert.match(await page.locator('#transport-state').textContent(), /Live input/);

    // Computer keys: A is C4.
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    const pressed = await now();
    await page.keyboard.down('a');
    await page.waitForFunction(from => blocks.some(b => b.at >= from && b.peak > .01), pressed);
    const latency = await page.evaluate(from => blocks.find(b => b.at >= from && b.peak > .01).at - from, pressed);
    console.log(`key to first audible block: ${latency.toFixed(1)} ms`);
    assert.ok(latency < 250, `key to audible block took ${latency} ms`);
    const sent = await page.evaluate(from => wire.find(r => r.at >= from && r.voices).voices, pressed);
    assert.deepEqual(sent, { melody: { mute: true, active: true, note: 60, velocity: .8, retrigger: true } });
    assert.equal(await page.locator('#input-note').textContent(), 'C4 · 102');
    await page.keyboard.up('a');
    await page.waitForFunction(() => document.querySelector('#input-note').textContent === '—');
    const released = await now();
    await page.waitForTimeout(800); // release and delay tails
    assert.ok(await peakSince(released + 700, 300) < 1e-3, 'silent again after release');

    // A key released after focus moved to a text field, or with a modifier
    // held, still stops; keys work right after ticking a checkbox.
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.keyboard.down('a');
    await page.waitForFunction(() => document.querySelector('#input-note').textContent !== '—');
    await page.locator('#tempo').focus();
    await page.keyboard.down('Control'); await page.keyboard.up('a'); await page.keyboard.up('Control');
    await page.waitForFunction(() => document.querySelector('#input-note').textContent === '—');
    await page.uncheck('#input-keys'); await page.check('#input-keys');
    await page.keyboard.down('d');
    await page.waitForFunction(() => document.querySelector('#input-note').textContent.startsWith('E4'));
    await page.keyboard.up('d');
    await page.waitForFunction(() => document.querySelector('#input-note').textContent === '—');

    // Typing in a field does not play notes.
    await page.locator('#tempo').focus();
    const typed = await now();
    await page.keyboard.press('s');
    assert.equal(await page.evaluate(from => wire.some(r => r.at >= from && r.voices?.melody?.active), typed), false);

    // A MIDI keyboard.
    await page.click('#input-midi');
    await page.waitForFunction(() => document.querySelector('#input-midi').textContent === 'MIDI: Test Keys');
    const midiAt = await now();
    await page.evaluate(() => midiSend([0x90, 69, 127]));
    await page.waitForFunction(from => blocks.some(b => b.at >= from && b.peak > .01), midiAt);
    assert.equal(await page.locator('#input-note').textContent(), 'A4 · 127');
    await page.evaluate(() => midiSend([0x80, 69, 0]));

    // A free take: starts at its first note.
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.click('#record');
    assert.match(await page.locator('#record-state').textContent(), /first note/);
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    for (const key of ['a', 'd', 'g']) { await page.keyboard.down(key); await page.waitForTimeout(180); await page.keyboard.up(key); await page.waitForTimeout(40); }
    await page.click('#record');
    assert.match(await page.locator('#record-state').textContent(), /^Take: 3 notes over/);
    const download = page.waitForEvent('download');
    await page.click('#take-midi');
    const file = await download;
    assert.equal(file.suggestedFilename(), 'lantern-duel-take.mid');
    const bytes = await readFile(await file.path());
    assert.equal(bytes.subarray(0, 4).toString(), 'MThd');
    await page.click('#take-write');
    await page.waitForFunction(() => /Take written to melody/.test(document.querySelector('#status').textContent));
    const written = await project();
    const melody = written.tracks.find(t => t.id === 'melody');
    assert.deepEqual(melody.order, ['take_1']);
    assert.deepEqual(melody.patterns.take_1.filter(s => s.note !== '.').map(s => s.note), ['C4', 'E4', 'G4']);
    assert.notEqual(melody.patterns.take_1[0].note, '.', 'a free take starts with its first note');
    assert.ok(melody.patterns.a1, 'earlier patterns are kept');

    // A take recorded with the transport keeps its place and ends on stop.
    await page.click('#transport-play');
    await page.waitForFunction(() => document.querySelector('#transport-play').textContent === 'Pause');
    await page.waitForTimeout(400);
    await page.click('#record');
    assert.match(await page.locator('#record-state').textContent(), /with the transport/);
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.waitForTimeout(300);
    await page.keyboard.down('h'); await page.waitForTimeout(250); await page.keyboard.up('h');
    await page.click('#transport-stop');
    await page.waitForFunction(() => /^Take: 1 notes/.test(document.querySelector('#record-state').textContent));
    await page.click('#take-write');
    await page.waitForFunction(() => /take_2/.test(document.querySelector('#status').textContent));
    const take2 = (await project()).tracks.find(t => t.id === 'melody').patterns.take_2;
    assert.equal(take2[0].note, '.');
    assert.ok(take2[0].beats >= 1, `leading rest ${take2[0].beats} beats`);
    assert.equal(take2[1].note, 'A4');

    // Keys still play when the monitor pane is popped out into its own window.
    const popupOpened = context.waitForEvent('page');
    await page.locator('#monitor-pane .pane-window-button').click();
    const popup = await popupOpened;
    await popup.waitForFunction(() => !!document.querySelector('#input-enabled'));
    await popup.locator('body').click({ position: { x: 5, y: 5 } });
    const popped = await now();
    await popup.keyboard.down('j');
    await page.waitForFunction(from => wire.some(r => r.at >= from && r.voices?.melody?.active && r.voices.melody.note === 71), popped);
    await popup.keyboard.up('j');
    await popup.close(); // a user close docks the pane again
    await page.waitForFunction(() => !document.querySelector('#monitor-pane').classList.contains('pane-is-detached'));

    // Switching project with Play live on keeps it on without an error.
    await page.selectOption('#examples', 'neon-dojo.json'); await page.click('#load');
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Neon Dojo');
    await page.waitForFunction(() => /Live input/.test(document.querySelector('#transport-state').textContent));
    assert.equal(await page.locator('#status.error').count(), 0, await page.locator('#status').textContent());
    assert.equal(await page.isChecked('#input-enabled'), true);

    // Turning live input off stops the free-running engine.
    await page.uncheck('#input-enabled');
    await page.waitForTimeout(200);
    const off = await now();
    await page.waitForTimeout(400);
    assert.equal(await page.evaluate(from => blocks.filter(b => b.at >= from).length, off), 0);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
