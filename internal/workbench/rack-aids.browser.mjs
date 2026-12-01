// Optional integration check of the rack's patching aids (cable trims, auto-
// routing, macros, MIDI learn and CC mapping) against a running static build
// (npm run dev). Playwright is a development-only dependency; point
// PLAYWRIGHT_MODULE at an external install.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(modulePath).href : 'playwright');
const url = process.env.WORKBENCH_URL || 'http://127.0.0.1:8797';

// A fake Web MIDI controller (as in live-input.browser.mjs; midi-access.browser.mjs
// has one with permission states and hot-plug).
function instrument() {
  const input = { id: 'fake', name: 'Test Knobs', state: 'connected', onmidimessage: null };
  window.midiSend = bytes => input.onmidimessage?.({ data: new Uint8Array(bytes), timeStamp: performance.now() });
  Object.defineProperty(navigator, 'requestMIDIAccess', {
    value: async () => ({ inputs: new Map([['fake', input]]), outputs: new Map(), onstatechange: null }),
  });
}

test('rack trims, auto-routing, macros and MIDI CC learn edit the project', { timeout: 120000 }, async () => {
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'],
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  try {
    const context = await browser.newContext({ viewport: { width: 1500, height: 1100 }, serviceWorkers: 'block' });
    await context.addInitScript(instrument);
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');
    const project = async () => JSON.parse(await page.locator('#editor').inputValue());
    const statusIs = pattern => page.waitForFunction(source => new RegExp(source).test(document.querySelector('#status').textContent), pattern.source);
    const rack = page.locator('#rack-view');

    // Legend names every signal class; cables carry their class.
    assert.deepEqual(await rack.locator('.rack-legend > span[data-signal]').allTextContents(), ['audio', 'pitch / Hz', 'gate / trigger', 'modulation', 'out L', 'out R']);
    const classes = await rack.locator('.rack-cable[data-signal]').evaluateAll(els => [...new Set(els.map(e => e.dataset.signal))].sort());
    assert.deepEqual(classes, ['audio', 'gate', 'left', 'mod', 'pitch', 'right']);

    // Trim: select the first cable, set scale and offset.
    await rack.locator('.rack-route-picker summary').click();
    await rack.locator('.rack-route-picker .rack-route', { hasText: /^melody_seq\.freq → melody_osc\.freq$/ }).click();
    await rack.locator('.rack-trim input[name="scale"]').fill('2');
    await rack.locator('.rack-trim input[name="offset"]').fill('-10');
    await rack.locator('.rack-trim-apply').click();
    await statusIs(/now sends source × 2 \+ -10/);
    assert.deepEqual((await project()).connections[0], { from: 'melody_seq.freq', to: 'melody_osc.freq', scale: 2, offset: -10 });
    assert.equal(await rack.locator('.rack-cable[data-trimmed="true"]').count(), 1);
    assert.equal(await rack.locator('.rack-cable[data-trimmed="true"] .rack-cable-trim text').textContent(), '×2 −10');
    assert.equal(await rack.locator('.rack-trim input[name="scale"]').inputValue(), '2', 'the cable stays selected');
    await rack.locator('.rack-trim-reset').click();
    await statusIs(/trim reset/);
    assert.deepEqual((await project()).connections[0], { from: 'melody_seq.freq', to: 'melody_osc.freq' }, 'defaults are omitted');

    // Auto-route: a new pulse oscillator gets the first sequence's pitch and a free mixer input.
    const before = (await project()).connections.length;
    assert.equal(await rack.locator('.rack-auto-route input').isChecked(), true);
    await rack.locator('select[aria-label="Module type to add"]').selectOption('pulse');
    await rack.locator('.rack-add-module').click();
    await statusIs(/Added pulse_1 .*Auto-routed: melody_seq\.freq → pulse_1\.freq, pulse_1\.out → melodic_l\.d\./);
    let current = await project();
    assert.deepEqual(current.connections.slice(before), [{ from: 'melody_seq.freq', to: 'pulse_1.freq' }, { from: 'pulse_1.out', to: 'melodic_l.d' }]);
    assert.equal(await rack.locator('.rack-module.is-selected strong').first().textContent(), 'pulse_1', 'the new module is selected');
    // With auto-routing off, no cables.
    await rack.locator('.rack-auto-route input').uncheck();
    await rack.locator('select[aria-label="Module type to add"]').selectOption('sine');
    await rack.locator('.rack-add-module').click();
    await statusIs(/Added sine_1 \(Sine oscillator\)\.$/);
    assert.equal((await project()).connections.length, before + 2);

    // Macro on pulse_1.duty: the sound is unchanged, then the knob drives it.
    await rack.locator('.rack-macro-add select[aria-label="Input for a macro"]').selectOption('pulse_1.duty');
    await rack.locator('.rack-macro-create').click();
    await statusIs(/Macro macro_1 now drives pulse_1\.duty/);
    current = await project();
    const macro = current.nodes.find(n => n.id === 'macro_1'), cable = current.connections.find(c => c.from === 'macro_1.out');
    assert.ok(Math.abs(macro.params.value * cable.scale + cable.offset - 0.5) < 1e-9, 'adding a macro keeps the duty at 0.5');
    const knob = rack.locator('.rack-macro[data-node-key] .rack-macro-knob');
    await knob.focus();
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => JSON.parse(document.querySelector('#editor').value).nodes.find(n => n.id === 'macro_1').params.value > 0.5);

    // MIDI learn on the macro, then CCs move it. Connecting leaves Play live off.
    await page.click('#input-midi');
    await page.waitForFunction(() => document.querySelector('#input-midi').textContent === 'MIDI: Test Knobs');
    assert.equal(await page.isChecked('#input-enabled'), false);
    await rack.locator('.rack-learn').click();
    assert.equal(await rack.locator('.rack-learn').getAttribute('aria-pressed'), 'true');
    await rack.locator('.rack-macro-name', { hasText: 'macro_1' }).click();
    await page.waitForFunction(() => /map macro_1\.value/.test(document.querySelector('.rack-learn-hint').textContent));
    assert.equal(await rack.locator('.rack-macro.is-learn-armed').count(), 1);
    await page.evaluate(() => midiSend([0xb0, 21, 64]));
    await statusIs(/CC 21 now controls macro_1\.value \(0 to 1\)/);
    assert.deepEqual((await project())._ui.midi_map, [{ cc: 21, node: 'macro_1', param: 'value', min: 0, max: 1 }]);
    assert.match(await rack.locator('.rack-midi-map summary').textContent(), /MIDI map \(1\)/);
    await page.evaluate(() => { for (let v = 64; v <= 127; v += 7) midiSend([0xb0, 21, v]); midiSend([0xb0, 21, 127]); });
    // The knob follows before the debounced commit, then the project is committed.
    await page.waitForFunction(() => document.querySelector('.rack-macro-value').textContent === '1');
    await statusIs(/MIDI set macro_1\.value 1/);
    assert.equal((await project()).nodes.find(n => n.id === 'macro_1').params.value, 1);

    // MIDI learn on a rack dial (pulse_1 duty is patched by the macro, so use sine_1 freq).
    const dial = rack.locator('.rack-module[data-module-type="sine"]').filter({ hasText: 'sine_1' }).locator('.rack-param[data-parameter="freq"]');
    await dial.click();
    await page.waitForFunction(() => /map sine_1\.freq/.test(document.querySelector('.rack-learn-hint').textContent));
    assert.equal(await dial.evaluate(el => el.classList.contains('is-learn-armed')), true);
    await page.evaluate(() => midiSend([0xb3, 74, 0]));
    await statusIs(/CC 74 now controls sine_1\.freq \(110 to 1760\)/);
    assert.equal(await rack.locator('.rack-module').filter({ hasText: 'sine_1' }).locator('.rack-param[data-parameter="freq"] .rack-param-cc').textContent(), 'CC74');
    await page.evaluate(() => midiSend([0xb3, 74, 127]));
    await page.waitForFunction(() => [...document.querySelectorAll('.rack-module')].find(m => m.textContent.includes('sine_1'))
      ?.querySelector('.rack-param[data-parameter="freq"] .rack-param-value').textContent === '1760');
    await page.waitForFunction(() => JSON.parse(document.querySelector('#editor').value).nodes.find(n => n.id === 'sine_1').params.freq === 1760);
    await rack.locator('.rack-learn').click();
    assert.equal(await rack.locator('.rack-learn').getAttribute('aria-pressed'), 'false');

    // The map list edits ranges and removes mappings.
    await rack.locator('.rack-midi-map summary').click();
    const row = rack.locator('.rack-midi-row').filter({ hasText: 'sine_1.freq' });
    await row.locator('input[aria-label="CC 74 max"]').fill('880');
    await row.locator('input[aria-label="CC 74 max"]').press('Enter');
    await statusIs(/CC 74 max set to 880/);
    assert.equal((await project())._ui.midi_map[1].max, 880);
    await rack.locator('.rack-midi-row').filter({ hasText: 'macro_1.value' }).locator('.rack-midi-remove').click();
    await statusIs(/CC 21 → macro_1\.value removed/);
    assert.deepEqual((await project())._ui.midi_map.map(m => m.cc), [74]);

    // A cable can be removed, a module removed with its cables.
    await rack.locator('.rack-route-picker summary').click();
    await rack.locator('.rack-route-picker .rack-route', { hasText: /^pulse_1\.out → melodic_l\.d$/ }).click();
    await rack.locator('.rack-remove-cable').click();
    await statusIs(/Cable pulse_1\.out → melodic_l\.d removed/);
    await rack.locator('.rack-module').filter({ hasText: 'pulse_1' }).locator('.rack-module-head').click();
    await rack.locator('.rack-remove-module').click();
    await statusIs(/Removed pulse_1 and 2 cables/);
    assert.equal((await project()).nodes.some(n => n.id === 'pulse_1'), false);
    assert.equal(await page.locator('#status.error').count(), 0, await page.locator('#status').textContent());
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('keyboard focus survives rack rebuilds; MIDI learn never maps across projects or index shifts', { timeout: 120000 }, async () => {
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'],
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  try {
    const context = await browser.newContext({ viewport: { width: 1500, height: 1100 }, serviceWorkers: 'block' });
    await context.addInitScript(instrument);
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');
    const project = async () => JSON.parse(await page.locator('#editor').inputValue());
    const statusIs = pattern => page.waitForFunction(source => new RegExp(source).test(document.querySelector('#status').textContent), pattern.source);
    const focused = () => page.evaluate(() => document.activeElement?.dataset?.focusKey || document.activeElement?.tagName);
    const rack = page.locator('#rack-view');

    // A macro knob keeps focus across the commit's rebuild, so arrows keep working.
    await rack.locator('.rack-macro-add select[aria-label="Input for a macro"]').selectOption('melody_osc.duty');
    await rack.locator('.rack-macro-create').click();
    await statusIs(/Macro macro_1 now drives/);
    await rack.locator('.rack-macro-knob').focus();
    const start = (await project()).nodes.find(n => n.id === 'macro_1').params.value;
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(v => JSON.parse(document.querySelector('#editor').value).nodes.find(n => n.id === 'macro_1').params.value > v, start);
    assert.equal(await focused(), 'macro-knob:macro_1');
    const once = (await project()).nodes.find(n => n.id === 'macro_1').params.value;
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(v => JSON.parse(document.querySelector('#editor').value).nodes.find(n => n.id === 'macro_1').params.value > v, once);
    assert.equal(await focused(), 'macro-knob:macro_1');

    // The trim form keeps focus in its field after Enter applies (and the cable is reselected).
    await rack.locator('.rack-route-picker summary').click();
    await rack.locator('.rack-route-picker .rack-route', { hasText: /^melody_seq\.freq → melody_osc\.freq$/ }).click();
    await rack.locator('.rack-trim input[name="scale"]').fill('2');
    await rack.locator('.rack-trim input[name="scale"]').press('Enter');
    await statusIs(/now sends source × 2/);
    await page.waitForFunction(() => document.activeElement?.dataset?.focusKey === 'trim:scale');

    // MIDI learn armed in one project is cancelled by opening another.
    // (MIDI learn connects by itself: no Connect MIDI first.)
    await rack.locator('.rack-learn').click();
    await page.waitForFunction(() => document.querySelector('#input-midi').textContent === 'MIDI: Test Knobs');
    await rack.locator('.rack-module').filter({ hasText: 'melody_env' }).locator('.rack-param[data-parameter="gain"]').first().click();
    await page.waitForFunction(() => /map melody_env\.gain/.test(document.querySelector('.rack-learn-hint').textContent));
    await page.selectOption('#examples', 'neon-dojo.json'); await page.click('#load');
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Neon Dojo');
    assert.doesNotMatch(await rack.locator('.rack-learn-hint').textContent(), /melody_env/);
    assert.equal(await rack.locator('.is-learn-armed').count(), 0);
    await page.evaluate(() => midiSend([0xb0, 30, 64]));
    await page.waitForTimeout(400);
    assert.equal((await project())._ui.midi_map, undefined, 'nothing mapped in the other project');

    // Armed, then an earlier module is removed (indices shift): the CC still maps the armed node.
    const nodes = (await project()).nodes;
    const target = nodes.at(-1);
    const dial = rack.locator(`.rack-module[data-node-key="node:${nodes.length - 1}"] .rack-param[data-learn-key]`).first();
    const param = await dial.getAttribute('data-parameter');
    await dial.click();
    await page.waitForFunction(id => new RegExp(`map ${id}\\.`).test(document.querySelector('.rack-learn-hint').textContent), target.id);
    // Remove the first module that does not feed the stereo output.
    const current = await project();
    const used = new Set([current.output.left, current.output.right].map(r => r.split('.')[0]));
    const victim = current.nodes.findIndex(n => !used.has(n.id) && n.id !== target.id);
    await rack.locator(`.rack-module[data-node-key="node:${victim}"] .rack-module-head`).click();
    await rack.locator('.rack-remove-module').click();
    await statusIs(/^Removed /);
    await page.waitForFunction(id => new RegExp(`map ${id}\\.`).test(document.querySelector('.rack-learn-hint').textContent), target.id);
    await page.evaluate(() => midiSend([0xb0, 31, 0]));
    await statusIs(/CC 31 now controls/);
    assert.deepEqual((await project())._ui.midi_map.map(m => `${m.cc}:${m.node}.${m.param}`), [`31:${target.id}.${param}`]);

    // The MIDI map min field keeps focus after Enter commits.
    await rack.locator('.rack-midi-map summary').click();
    const min = rack.locator('input[aria-label="CC 31 min"]');
    await min.fill('0.5'); await min.press('Enter');
    await statusIs(/CC 31 min set to 0\.5/);
    assert.equal(await focused(), `midi:${target.id}.${param}:min`);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
