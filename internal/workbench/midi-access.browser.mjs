// Optional integration check of the Web MIDI connection (midi-access.js)
// against a running static build (npm run dev): when access is requested,
// that it never turns on Play live, reconnecting on load, hot-plug, per-device
// enable, denial, no Web MIDI, and a popped-out pane sharing the connection.
// Playwright is a development-only dependency; point PLAYWRIGHT_MODULE at an
// external install.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(modulePath).href : 'playwright');
const url = process.env.WORKBENCH_URL || 'http://127.0.0.1:8797';

// A fake Web MIDI implementation with a permission state ('prompt' is
// answered with `answer`), hot-pluggable inputs firing statechange, and a
// request counter. midiSend(bytes) plays from the first device.
function fakeMIDI({ permission = 'prompt', answer = 'allow', supported = true } = {}) {
  if (!supported) { Object.defineProperty(navigator, 'requestMIDIAccess', { value: undefined }); return; }
  const status = { name: 'midi', state: permission, onchange: null };
  const inputs = new Map();
  let access = null;
  const makePort = (id, name) => ({ id, name, manufacturer: 'Fake', type: 'input', state: 'connected', onmidimessage: null, close() { return Promise.resolve(this); } });
  inputs.set('knobs', makePort('knobs', 'Test Knobs'));
  window.midiFake = {
    requests: 0,
    plug(id, name) {
      const port = inputs.get(id) || makePort(id, name);
      port.state = 'connected'; inputs.set(id, port);
      access?.onstatechange?.({ port });
    },
    unplug(id) { const port = inputs.get(id); port.state = 'disconnected'; access?.onstatechange?.({ port }); },
    send(id, bytes) { inputs.get(id)?.onmidimessage?.({ data: new Uint8Array(bytes), timeStamp: performance.now() }); },
  };
  window.midiSend = bytes => window.midiFake.send('knobs', bytes);
  Object.defineProperty(navigator, 'requestMIDIAccess', {
    value: async () => {
      window.midiFake.requests++;
      if (status.state === 'prompt') status.state = answer === 'allow' ? 'granted' : 'denied';
      if (status.state === 'denied') throw new DOMException('Permission denied', 'NotAllowedError');
      access ??= { inputs, outputs: new Map(), onstatechange: null };
      return access;
    },
  });
  const query = navigator.permissions.query.bind(navigator.permissions);
  Object.defineProperty(navigator.permissions, 'query', { value: async descriptor => descriptor?.name === 'midi' ? status : query(descriptor) });
}

async function open(browser, options) {
  const context = await browser.newContext({ viewport: { width: 1500, height: 1100 }, serviceWorkers: 'block' });
  await context.addInitScript(fakeMIDI, options);
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');
  return { context, page, errors };
}
const launch = () => chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'],
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
const text = (page, selector) => page.locator(selector).textContent();
const buttonIs = (page, label) => page.waitForFunction(want => document.querySelector('#input-midi').textContent === want, label);
const statusMatches = (page, pattern) => page.waitForFunction(source => new RegExp(source).test(document.querySelector('#status').textContent), pattern.source);

test('MIDI learn asks for access; connecting never turns on Play live; notes need Play live', { timeout: 120000 }, async () => {
  const browser = await launch();
  try {
    const { page, errors } = await open(browser);
    const rack = page.locator('#rack-view');
    // Nothing is requested on load while permission is still to be asked.
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => midiFake.requests), 0);
    assert.equal(await text(page, '#input-midi'), 'Connect MIDI');
    assert.match(await text(page, '#input-midi-status'), /MIDI is off/);

    // MIDI learn alone connects, and maps a CC with Play live off.
    await rack.locator('.rack-learn').click();
    await buttonIs(page, 'MIDI: Test Knobs');
    assert.equal(await page.evaluate(() => midiFake.requests), 1);
    assert.equal(await page.isChecked('#input-enabled'), false, 'connecting does not turn on Play live');
    assert.equal(await text(page, '#input-midi-status'), '1 input connected.');
    await rack.locator('.rack-module').filter({ hasText: 'melody_env' }).locator('.rack-param[data-parameter="gain"]').first().click();
    await page.waitForFunction(() => /map melody_env\.gain/.test(document.querySelector('.rack-learn-hint').textContent));
    await page.evaluate(() => midiSend([0xb0, 40, 0]));
    await statusMatches(page, /CC 40 now controls melody_env\.gain/);
    const map = JSON.parse(await page.locator('#editor').inputValue())._ui.midi_map;
    assert.deepEqual(map.map(m => `${m.cc}:${m.node}.${m.param}`), ['40:melody_env.gain']);
    // A mapped CC moves the control with Play live off.
    await page.evaluate(() => midiSend([0xb0, 40, 127]));
    await statusMatches(page, /MIDI set melody_env\.gain/);

    // Notes are not played (and say why) until Play live is ticked.
    await page.evaluate(() => midiSend([0x90, 69, 127]));
    await statusMatches(page, /MIDI note received\. Tick Play live/);
    assert.equal(await text(page, '#input-note'), '—');
    await page.evaluate(() => midiSend([0x80, 69, 0]));
    await page.click('#input-midi');
    await statusMatches(page, /1 input connected\. Notes play while Play live is on/);
    assert.equal(await page.evaluate(() => midiFake.requests), 1, 'one request for the page');
    assert.equal(await page.isChecked('#input-enabled'), false);
    await page.check('#input-enabled');
    await page.evaluate(() => midiSend([0x90, 69, 127]));
    await page.waitForFunction(() => document.querySelector('#input-note').textContent === 'A4 · 127');
    await page.evaluate(() => midiSend([0x80, 69, 0]));
    await page.waitForFunction(() => document.querySelector('#input-note').textContent === '—');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('granted permission reconnects on load; devices hot-plug and can be switched off', { timeout: 120000 }, async () => {
  const browser = await launch();
  try {
    const { page, errors } = await open(browser, { permission: 'granted' });
    await buttonIs(page, 'MIDI: Test Knobs');
    assert.equal(await page.evaluate(() => midiFake.requests), 1, 'reconnected without a click');
    assert.equal(await page.isChecked('#input-enabled'), false);
    const devices = page.locator('#input-midi-devices');
    assert.deepEqual(await devices.locator('label').allTextContents(), [' Test Knobs']);

    // Hot-plug a second device.
    await page.evaluate(() => midiFake.plug('pads', 'Test Pads'));
    await buttonIs(page, 'MIDI: 2 devices');
    assert.equal(await text(page, '#input-midi-status'), '2 inputs connected.');
    assert.deepEqual(await devices.locator('label').allTextContents(), [' Test Knobs', ' Test Pads']);

    // Switch the pads off: their notes are ignored, the knobs' still play.
    await page.check('#input-enabled');
    await devices.locator('input[data-midi-device="pads"]').uncheck();
    assert.equal(await text(page, '#input-midi-status'), '1 input connected, 1 switched off.');
    await page.evaluate(() => midiFake.send('pads', [0x90, 60, 100]));
    await page.waitForTimeout(150);
    assert.equal(await text(page, '#input-note'), '—', 'a switched-off device is not heard');
    await page.evaluate(() => midiFake.send('knobs', [0x90, 62, 127]));
    await page.waitForFunction(() => document.querySelector('#input-note').textContent === 'D4 · 127');
    await page.evaluate(() => midiFake.send('knobs', [0x80, 62, 0]));

    // Unplugging shows the device as unplugged; replugging brings it back.
    await page.evaluate(() => midiFake.unplug('knobs'));
    await buttonIs(page, 'MIDI: all off');
    const knobs = devices.locator('label').filter({ hasText: 'Test Knobs' });
    assert.equal(await knobs.textContent(), ' Test Knobs (unplugged)');
    assert.equal(await knobs.locator('input').isDisabled(), true);
    await page.evaluate(() => midiFake.plug('knobs', 'Test Knobs'));
    await buttonIs(page, 'MIDI: Test Knobs');

    // The switched-off choice is remembered after a reload.
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');
    await page.evaluate(() => midiFake.plug('pads', 'Test Pads'));
    await page.waitForFunction(() => document.querySelector('#input-midi-status').textContent === '1 input connected, 1 switched off.');
    assert.equal(await devices.locator('input[data-midi-device="pads"]').isChecked(), false);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('denied permission and a browser without Web MIDI say what to do', { timeout: 120000 }, async () => {
  const browser = await launch();
  try {
    // Blocked before the page loaded: shown at once, no request until asked.
    const blocked = await open(browser, { permission: 'denied' });
    await buttonIs(blocked.page, 'MIDI blocked');
    assert.equal(await blocked.page.evaluate(() => midiFake.requests), 0);
    assert.match(await text(blocked.page, '#input-midi-status'), /permission denied.*site settings/);
    await blocked.page.click('#input-midi');
    await statusMatches(blocked.page, /MIDI permission denied/);
    assert.equal(await blocked.page.locator('#status.error').count(), 1);
    await blocked.context.close();

    // Refused at the prompt that MIDI learn raised.
    const refused = await open(browser, { answer: 'deny' });
    await refused.page.locator('#rack-view .rack-learn').click();
    await statusMatches(refused.page, /MIDI learn needs MIDI access\. MIDI permission denied/);
    await buttonIs(refused.page, 'MIDI blocked');
    await refused.context.close();

    // No Web MIDI at all (Safari).
    const safari = await open(browser, { supported: false });
    assert.equal(await text(safari.page, '#input-midi'), 'MIDI unavailable');
    assert.match(await text(safari.page, '#input-midi-status'), /no Web MIDI \(Safari/);
    await safari.page.locator('#rack-view .rack-learn').click();
    await statusMatches(safari.page, /MIDI learn needs MIDI access\. This browser has no Web MIDI/);
    for (const { errors } of [blocked, refused, safari]) assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('a popped-out monitor pane uses the page\'s one MIDI connection', { timeout: 120000 }, async () => {
  const browser = await launch();
  try {
    const { context, page, errors } = await open(browser);
    const popupOpened = context.waitForEvent('page');
    await page.locator('#monitor-pane .pane-window-button').click();
    const popup = await popupOpened;
    await popup.waitForFunction(() => !!document.querySelector('#input-midi'));
    await popup.click('#input-midi');
    await popup.waitForFunction(() => document.querySelector('#input-midi').textContent === 'MIDI: Test Knobs');
    assert.equal(await page.evaluate(() => midiFake.requests), 1, 'requested through the main page');
    assert.equal(await popup.evaluate(() => midiFake.requests), 0, 'the popup has no connection of its own');
    assert.deepEqual(await popup.locator('#input-midi-devices label').allTextContents(), [' Test Knobs']);
    await popup.check('#input-enabled');
    await page.evaluate(() => midiSend([0x90, 64, 127]));
    await popup.waitForFunction(() => document.querySelector('#input-note').textContent === 'E4 · 127');
    await page.evaluate(() => midiSend([0x80, 64, 0]));
    // MIDI learn in the main window uses the same connection: no new request.
    await page.locator('#rack-view .rack-learn').click();
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => midiFake.requests), 1);
    await popup.close();
    await page.waitForFunction(() => !document.querySelector('#monitor-pane').classList.contains('pane-is-detached'));
    assert.equal(await text(page, '#input-midi'), 'MIDI: Test Knobs', 'still connected after the pane docks');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
