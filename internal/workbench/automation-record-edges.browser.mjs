// Optional integration checks of automation recording edge cases against a
// running static build (npm run dev), from a review of the recorder: a CC
// still turning across Stop, a latch across a forward seek, and another
// control previewed during a held touch. Playwright is a development-only
// dependency; point PLAYWRIGHT_MODULE at an external install.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(modulePath).href : 'playwright');
const url = process.env.WORKBENCH_URL || 'http://127.0.0.1:8797';

function instrument() {
  const input = { id: 'fake', name: 'Test Knobs', state: 'connected', onmidimessage: null };
  window.midiSend = bytes => input.onmidimessage?.({ data: new Uint8Array(bytes), timeStamp: performance.now() });
  const access = { inputs: new Map([['fake', input]]), outputs: new Map(), onstatechange: null };
  Object.defineProperty(navigator, 'requestMIDIAccess', { value: async () => access });
  window.engineJSON = null;
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    postMessage(message, transfer) {
      if (message?.action === 'update' || message?.action === 'open') window.engineJSON = message.json;
      super.postMessage(message, transfer);
    }
  };
}

async function setup(page, edit) {
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');
  const start = JSON.parse(await page.locator('#editor').inputValue());
  edit(start);
  await page.locator('#json-pane > summary').click();
  await page.locator('#source-pane > summary').click();
  await page.locator('#editor').fill(JSON.stringify(start));
  await page.click('#apply-source');
  await page.waitForFunction(() => /auto\.pan → melody_pan\.pan/.test(document.querySelector('.automation-record-target')?.textContent || ''));
  await page.locator('#json-pane > summary').click();
}
const project = async page => JSON.parse(await page.locator('#editor').inputValue());
const withLane = points => p => {
  p.nodes.push({ id: 'auto', type: 'automation', lanes: [{ id: 'pan', min: -1, max: 1, points }] });
  p.connections.push({ from: 'auto.pan', to: 'melody_pan.pan' });
  delete p.nodes.find(n => n.id === 'melody_pan').params.pan;
  p._ui = { ...p._ui, midi_map: [{ cc: 21, node: 'melody_pan', param: 'pan', min: -1, max: 1 }] };
};
async function browserPage() {
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'],
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  const context = await browser.newContext({ viewport: { width: 1500, height: 1100 }, serviceWorkers: 'block' });
  await context.addInitScript(instrument);
  const page = await context.newPage();
  return { browser, page };
}
async function armFromBar(page, mode = 'touch') {
  await page.click('#input-midi');
  await page.waitForFunction(() => document.querySelector('#input-midi').textContent === 'MIDI: Test Knobs');
  await page.selectOption('.automation-record-mode', mode);
  await page.click('.automation-record-arm');
  await page.waitForFunction(() => document.querySelector('.automation-record-arm').getAttribute('aria-pressed') === 'true');
}
async function play(page) {
  await page.click('#transport-play');
  await page.waitForFunction(() => document.querySelector('#transport-play').textContent === 'Pause');
  // Until the song is heard (the position moves), however long the first block takes.
  await page.waitForFunction(() => Number(document.querySelector('#transport-seek').value) >= .3, null, { timeout: 20000 });
}

test('CC still turning when the transport stops: the post-stop moves are committed, and the engine is not left on a preview', { timeout: 60000 }, async () => {
  const { browser, page } = await browserPage();
  try {
    await setup(page, withLane([{ beat: 0, value: 0 }]));
    await armFromBar(page);
    await play(page);
    await page.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      for (let v = 64; v <= 90; v += 2) { midiSend([0xb0, 21, v]); await wait(20); }
      document.querySelector('#transport-stop').click(); // the pass commits; the controller keeps turning
      for (let v = 92; v <= 120; v += 2) { midiSend([0xb0, 21, v]); await wait(20); }
    });
    await page.waitForTimeout(800); // mapper idle commit
    const after = await project(page);
    const knob = after.nodes.find(n => n.id === 'melody_pan').params?.pan;
    const engine = JSON.parse(await page.evaluate(() => window.engineJSON));
    const engineKnob = engine.nodes.find(n => n.id === 'melody_pan').params?.pan;
    const status = await page.locator('#status').textContent();
    assert.equal(engineKnob, knob, `engine plays melody_pan.pan=${engineKnob} but the project has ${knob} (status: ${status})`);
    assert.ok(typeof knob === 'number', `the CC moves after Stop were previewed but never committed (knob ${knob}, status: ${status})`);
  } finally { await browser.close(); }
});

test('latch, then seek forward while playing: the skipped part of the lane is kept', { timeout: 60000 }, async () => {
  const { browser, page } = await browserPage();
  try {
    await setup(page, withLane([{ beat: 0, value: 0 }, { beat: 16, value: .9 }, { beat: 24, value: -.9 }, { beat: 300, value: 0 }]));
    await armFromBar(page, 'latch');
    await play(page);
    for (let v = 64; v <= 80; v += 4) { await page.evaluate(v => midiSend([0xb0, 21, v]), v); await page.waitForTimeout(20); }
    await page.waitForTimeout(400);
    // Seek forward with the score ruler (keyboard: End = song end) while playing.
    await page.locator('#score-pane > summary').evaluate(s => { if (!s.parentElement.open) s.click(); });
    const ruler = page.locator('.sv-ruler');
    await ruler.focus(); await page.keyboard.press('End');
    await page.waitForTimeout(600);
    await page.click('#transport-stop');
    await page.waitForFunction(() => /Recorded into auto\.pan/.test(document.querySelector('.automation-record-state').textContent), null, { timeout: 5000 });
    const points = (await project(page)).nodes.find(n => n.id === 'auto').lanes[0].points;
    assert.ok(points.some(p => p.beat === 16) && points.some(p => p.beat === 24), `latch + forward seek replaced beats never played: ${JSON.stringify(points)}`);
  } finally { await browser.close(); }
});

test('moving another mapped control during a held touch keeps the held lane in the engine', { timeout: 60000 }, async () => {
  const { browser, page } = await browserPage();
  try {
    await setup(page, p => { withLane([{ beat: 0, value: 0 }])(p); p._ui.midi_map.push({ cc: 22, node: 'melody_level', param: 'gain', min: 0, max: 1 }); });
    await armFromBar(page);
    await play(page);
    // Wait on the engine's state rather than fixed delays (a slow machine
    // delivers previews late); repeating the pan CC keeps its touch held
    // (a CC touch releases after 300 ms idle).
    const seen = await page.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms)), engine = () => JSON.parse(window.engineJSON);
      const lane = () => engine().nodes.find(n => n.id === 'auto').lanes[0].points, gain = () => engine().nodes.find(n => n.id === 'melody_level').params.gain;
      const until = async (ok, keep) => { for (let t = 0; t < 100 && !ok(); t++) { keep?.(); await wait(50); } return ok(); };
      for (let v = 64; v <= 120; v += 8) { midiSend([0xb0, 21, v]); await wait(20); }
      const hold = () => midiSend([0xb0, 21, 120]);
      const target = -1 + 2 * 120 / 127; // v2: the lane's 0 plus the knob offset the CC sets
      const settled = await until(() => lane().length === 1 && Math.abs(lane()[0].value - target) < 1e-4, hold);
      const held = lane();
      midiSend([0xb0, 22, 30]); // another knob, while the pan touch is still held
      const heard = await until(() => Math.abs(gain() - 30 / 127) < .01, hold);
      return { settled, heard, held, during: lane(), gain: gain() };
    });
    assert.ok(seen.settled, `the held lane reached the CC's value: ${JSON.stringify(seen)}`);
    assert.ok(seen.heard, `the other knob is heard: ${JSON.stringify(seen)}`);
    assert.deepEqual(seen.during, seen.held, `the other knob's preview dropped the held lane: ${JSON.stringify(seen)}`);
  } finally { await browser.close(); }
});
