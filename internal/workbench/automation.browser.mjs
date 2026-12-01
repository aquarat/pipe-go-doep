// Optional integration check of "Automate this knob", the automation lane
// editor and live knob LEDs against a running static build (npm run dev),
// with the real automation node validated by the WASM engine. Playwright is
// a development-only dependency; point PLAYWRIGHT_MODULE at an external install.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(modulePath).href : 'playwright');
const url = process.env.WORKBENCH_URL || 'http://127.0.0.1:8797';

test('automate a knob, then edit its lane with the pointer and keyboard; undo follows', { timeout: 180000 }, async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  try {
    const context = await browser.newContext({ viewport: { width: 1500, height: 1100 }, serviceWorkers: 'block' });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');
    const project = async () => JSON.parse(await page.locator('#editor').inputValue());
    const statusIs = async pattern => {
      try { await page.waitForFunction(source => new RegExp(source).test(document.querySelector('#status').textContent), pattern.source, { timeout: 20000 }); }
      catch { assert.fail(`status never matched ${pattern}: ${await page.locator('#status').textContent()}`); }
    };
    const rack = page.locator('#rack-view'), editor = page.locator('#automation-editor');
    const lane = async () => (await project()).nodes.find(n => n.id === 'automation').lanes[0];

    // A static setting explains why it cannot be automated.
    await rack.locator('.rack-module[data-node-key="node:21"] .rack-param[data-parameter="short"]').click({ button: 'right' });
    const blocked = page.locator('.rack-menu .rack-menu-item', { hasText: 'Automate this knob' });
    assert.equal(await blocked.isDisabled(), true);
    assert.match(await blocked.textContent(), /static setting/);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.rack-menu').count(), 0);

    // Automate hat_filter.cutoff from the keyboard context menu (Shift+F10).
    const cutoff = rack.locator('.rack-module[data-node-key="node:24"] .rack-param[data-parameter="cutoff"]');
    await cutoff.focus(); await page.keyboard.press('Shift+F10');
    await page.locator('.rack-menu .rack-menu-item', { hasText: 'Automate this knob' }).press('Enter');
    await statusIs(/hat_filter\.cutoff is now automated by automation\.hat_filter_cutoff/);
    let p = await project();
    const auto = p.nodes.find(n => n.id === 'automation');
    assert.deepEqual(auto, { id: 'automation', type: 'automation', lanes: [{ id: 'hat_filter_cutoff', min: 1, max: 19845, points: [{ beat: 0, value: 8500 }] }] });
    assert.deepEqual(p.connections.at(-1), { from: 'automation.hat_filter_cutoff', to: 'hat_filter.cutoff' });
    assert.equal('cutoff' in p.nodes[24].params, false, 'the knob part is cleared');
    assert.match(await page.locator('#undo').getAttribute('title'), /Undo patch edit/);

    // The editor shows the lane, focused; the rack has an automation faceplate and the dial's LED shows the lane value.
    const plot = editor.locator('.ae-plot[data-lane="hat_filter_cutoff"]');
    await page.waitForFunction(() => document.activeElement?.dataset?.lane === 'hat_filter_cutoff');
    assert.equal(await plot.locator('.ae-point').count(), 1);
    assert.equal(await rack.locator('[data-module-type="automation"] .rack-automation-lane').count(), 1);
    assert.equal(await rack.locator('[data-module-type="automation"] .rack-jack[data-direction="output"][data-port="hat_filter_cutoff"]').count(), 1);
    // LEDs are fed only for dials on screen.
    await rack.locator('.rack-module[data-node-key="node:24"] .rack-param[data-parameter="cutoff"]').scrollIntoViewIfNeeded();
    await page.waitForFunction(() => document.querySelector('.rack-module[data-node-key="node:24"] .rack-param[data-parameter="cutoff"]')?.dataset.live === '8500');
    assert.equal(await rack.locator('.rack-module[data-node-key="node:24"] .rack-param[data-parameter="cutoff"]').evaluate(e => e.classList.contains('has-live')), true);
    await plot.scrollIntoViewIfNeeded();

    // Own zoom: 16 px per beat from the left edge.
    await editor.locator('input[aria-label="Automation zoom, pixels per beat"]').evaluate(e => { e.value = '16'; e.dispatchEvent(new Event('input', { bubbles: true })); });
    const box = await plot.boundingBox(), y = value => box.y + 7 + (1 - (value - 1) / 19844) * (76 - 14);
    // Click adds a snapped point.
    await page.mouse.click(box.x + 8.1 * 16, y(10800));
    await statusIs(/add automation point/);
    let points = (await lane()).points;
    assert.equal(points.length, 2); assert.equal(points[1].beat, 8);
    assert.ok(Math.abs(points[1].value - 10800) < 400, `${points[1].value}`);
    // Drag it to beat 12: one commit, one undo step.
    await page.mouse.move(box.x + 8 * 16, y(points[1].value));
    await page.mouse.down(); await page.mouse.move(box.x + 10 * 16, y(points[1].value), { steps: 4 }); await page.mouse.move(box.x + 12 * 16, y(points[1].value), { steps: 4 }); await page.mouse.up();
    await statusIs(/move automation points/);
    points = (await lane()).points;
    assert.equal(points[1].beat, 12);
    assert.match(await page.locator('#undo').getAttribute('title'), /Undo move automation points/);

    // Keyboard: two value nudges coalesce, C cycles the curve, Delete removes.
    await plot.focus();
    const before = points[1].value;
    await page.keyboard.press('ArrowUp'); await statusIs(/nudge automation points/);
    await page.keyboard.press('ArrowUp');
    await page.waitForFunction(v => JSON.parse(document.querySelector('#editor').value).nodes.find(n => n.id === 'automation').lanes[0].points[1].value > v + 300, before);
    await page.keyboard.press('c'); await statusIs(/step automation curve/);
    assert.equal((await lane()).points[1].curve, 'step');
    // Copy the point and paste it at the playhead (beat 0): it replaces the first point.
    await page.keyboard.press('Control+c'); await page.keyboard.press('Control+v');
    await statusIs(/paste automation points/);
    points = (await lane()).points;
    assert.equal(points[0].curve, 'step'); assert.equal(points[0].value, points[1].value);
    // Box-select both and delete.
    await page.mouse.move(box.x + 14 * 16, box.y + 74); await page.mouse.down(); await page.mouse.move(box.x - 10, box.y + 1, { steps: 5 }); await page.mouse.up();
    await statusIs(/2 points selected/);
    await page.keyboard.press('Delete'); await statusIs(/delete automation points/);
    assert.deepEqual((await lane()).points, []);

    // Undo walks back: delete, paste, curve, nudges (one step), move.
    for (const label of ['delete automation points', 'paste automation points', 'step automation curve', 'nudge automation points', 'move automation points']) {
      assert.match(await page.locator('#undo').getAttribute('title'), new RegExp(`Undo ${label}`));
      await page.locator('#undo').click(); await statusIs(new RegExp(`Undid ${label}`));
    }
    const restored = (await lane()).points;
    assert.deepEqual(restored.map(pt => pt.beat), [0, 8], 'back to before the drag');
    assert.deepEqual(restored[0], { beat: 0, value: 8500 }); assert.equal(restored[1].curve, undefined);

    // Lane head: rename follows the cable, range clamps, the dial menu now offers Edit automation.
    const name = editor.locator('.ae-lane-id');
    await name.fill('hat_sweep'); await name.press('Enter'); await statusIs(/rename automation lane/);
    p = await project();
    assert.equal(p.connections.at(-1).from, 'automation.hat_sweep');
    await editor.locator('input[aria-label="Lane hat_sweep max"]').fill('9000'); await editor.locator('input[aria-label="Lane hat_sweep max"]').press('Enter');
    await statusIs(/automation lane max/);
    assert.ok((await lane()).points.every(pt => pt.value <= 9000));
    await rack.locator('.rack-module[data-node-key="node:24"] .rack-param[data-parameter="cutoff"]').click({ button: 'right' });
    assert.equal(await page.locator('.rack-menu .rack-menu-item', { hasText: 'Edit automation (automation.hat_sweep)' }).count(), 1);
    await page.keyboard.press('Escape');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

// Regressions from the round 2 browser review.
async function openWorkbench(init) {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  const context = await browser.newContext({ viewport: { width: 1500, height: 1100 }, serviceWorkers: 'block' });
  if (init) await context.addInitScript(init);
  const page = await context.newPage(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');
  const project = async () => JSON.parse(await page.locator('#editor').inputValue());
  const statusIs = async pattern => {
    try { await page.waitForFunction(source => new RegExp(source).test(document.querySelector('#status').textContent), pattern.source, { timeout: 20000 }); }
    catch { assert.fail(`status never matched ${pattern}: ${await page.locator('#status').textContent()}`); }
  };
  const applySource = async p => {
    await page.evaluate(text => { const e = document.querySelector('#editor'); e.value = text; e.dispatchEvent(new Event('input')); document.querySelector('#apply-source').click(); }, JSON.stringify(p, null, 2));
    await statusIs(/Source applied/);
  };
  const automateCutoff = async () => {
    await page.locator('#rack-view .rack-module[data-node-key="node:24"] .rack-param[data-parameter="cutoff"]').focus();
    await page.keyboard.press('Shift+F10');
    await page.locator('.rack-menu .rack-menu-item', { hasText: 'Automate this knob' }).press('Enter');
    await statusIs(/is now automated by automation\.hat_filter_cutoff/);
  };
  const lane = async () => (await project()).nodes.find(n => n.id === 'automation').lanes;
  return { browser, page, errors, project, statusIs, applySource, automateCutoff, lane };
}

test('review regressions: probes follow a lane rename, a drag survives an undo, lane keys stay out of live input, lane and knob removal', { timeout: 240000 }, async () => {
  const t = await openWorkbench();
  const { page, statusIs } = t;
  try {
    await t.automateCutoff();
    // A: the probe on a lane follows its rename (the editor path keeps the edit's _ui).
    let p = await t.project();
    p._ui.scope = { mode: 'yt', inputs: { y1: { node: 'automation', port: 'hat_filter_cutoff', direction: 'output' } } };
    p.nodes.find(n => n.id === 'automation').lanes[0].points = [{ beat: 0, value: 8000 }, { beat: 4, value: 8000 }, { beat: 8, value: 8000 }, { beat: 12, value: 8000 }];
    await t.applySource(p);
    const name = page.locator('#automation-editor .ae-lane-id');
    await name.fill('hat_sweep'); await name.press('Enter'); await statusIs(/rename automation lane/);
    assert.equal((await t.project())._ui.scope.inputs.y1.port, 'hat_sweep');

    // B: Ctrl+Z mid-drag (undoing an added point) still moves the grabbed point.
    const editor = page.locator('#automation-editor'), plot = editor.locator('.ae-plot').first();
    await editor.locator('input[aria-label="Automation zoom, pixels per beat"]').evaluate(e => { e.value = '16'; e.dispatchEvent(new Event('input', { bubbles: true })); });
    await plot.scrollIntoViewIfNeeded();
    const box = await plot.boundingBox(), y = v => box.y + 7 + (1 - (v - 1) / 19844) * 62;
    await page.mouse.click(box.x + 2 * 16, y(3000)); await statusIs(/add automation point/);
    await page.mouse.move(box.x + 8 * 16, y(8000)); await page.mouse.down();
    await page.mouse.move(box.x + 9 * 16, y(8000), { steps: 4 });
    await page.keyboard.press('Control+z'); await statusIs(/Undid add automation point/);
    await page.mouse.up(); await statusIs(/move automation points/);
    assert.deepEqual((await t.lane())[0].points.map(q => q.beat), [0, 4, 9, 12]);

    // C: keys in a focused lane do not reach live input's computer keys.
    await page.locator('#monitor-pane').evaluate(d => { d.open = true; });
    await page.locator('#input-enabled').check();
    const velocity = () => page.locator('#input-octave').evaluate(o => o.value);
    const before = await velocity();
    await plot.focus(); await page.keyboard.press('Home');
    await page.keyboard.press('c'); await statusIs(/step automation curve/);
    assert.equal(await velocity(), before);
    await page.locator('#input-enabled').uncheck();

    // D: the only lane cannot be removed (Go needs 1..8); Remove module can.
    assert.equal(await editor.locator('.ae-lane-remove').isDisabled(), true);

    // E: a negative offset on the patched knob; removing the lane that fed it drops the knob.
    const knob = page.locator('#rack-view .rack-module[data-node-key="node:24"] .rack-param[data-parameter="cutoff"]');
    await knob.scrollIntoViewIfNeeded(); await knob.focus();
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowDown');
    await page.waitForFunction(() => (JSON.parse(document.querySelector('#editor').value).nodes[24].params.cutoff ?? 0) < 0, null, { timeout: 15000 });
    await editor.locator('button', { hasText: 'Add lane' }).click(); await statusIs(/add automation lane/);
    await editor.locator('.ae-lane-remove').first().click(); await statusIs(/remove automation lane/);
    p = await t.project();
    assert.equal('cutoff' in p.nodes[24].params, false, 'the offset is dropped: the input is back at its default');
    assert.equal(p.connections.some(c => c.to === 'hat_filter.cutoff'), false);
    await editor.locator('button', { hasText: 'Remove module' }).click(); await statusIs(/remove automation module/);
    assert.equal((await t.project()).nodes.some(n => n.type === 'automation'), false);

    // F: window blur with the dial menu open closes it without errors.
    await knob.click({ button: 'right' });
    assert.equal(await page.locator('.rack-menu').count(), 1);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    assert.equal(await page.locator('.rack-menu').count(), 0);
    assert.deepEqual(t.errors, []);
  } finally { await t.browser.close(); }
});

test('knob LEDs do not animate while the transport is idle', { timeout: 120000 }, async () => {
  const t = await openWorkbench(() => {
    const raf = window.requestAnimationFrame.bind(window); window.__meterFrames = 0;
    window.requestAnimationFrame = cb => { if (cb.name === 'paintMeters') window.__meterFrames++; return raf(cb); };
  });
  try {
    await t.automateCutoff();
    await t.page.locator('#rack-view .rack-module[data-node-key="node:24"] .rack-param[data-parameter="cutoff"]').scrollIntoViewIfNeeded();
    await t.page.waitForFunction(() => document.querySelector('.rack-module[data-node-key="node:24"] .rack-param[data-parameter="cutoff"]')?.dataset.live === '8500');
    await t.page.waitForTimeout(500);
    const start = await t.page.evaluate(() => window.__meterFrames);
    await t.page.waitForTimeout(2000);
    const idle = await t.page.evaluate(() => window.__meterFrames) - start;
    assert.ok(idle <= 2, `meter frames in 2 s idle: ${idle}`);
  } finally { await t.browser.close(); }
});

test('quick keyboard nudges queue up: each applies to the points the previous one produced, as one undo step', { timeout: 120000 }, async () => {
  const t = await openWorkbench();
  const { page, statusIs } = t;
  try {
    await t.automateCutoff();
    const p = await t.project();
    p.nodes.find(n => n.id === 'automation').lanes[0].points = [{ beat: 2, value: 1000 }, { beat: 8, value: 5000 }];
    await t.applySource(p);
    const plot = page.locator('#automation-editor .ae-plot').first();
    await plot.scrollIntoViewIfNeeded(); await plot.focus();
    await page.keyboard.press('Home');
    // Faster than validation: the later presses are queued behind the first.
    for (let i = 0; i < 4; i++) await page.keyboard.press('Alt+ArrowRight');
    await page.keyboard.press('ArrowUp');
    await page.waitForFunction(() => {
      const points = JSON.parse(document.querySelector('#editor').value).nodes.find(n => n.id === 'automation').lanes[0].points;
      return points[0].beat === 3 && points[0].value > 1000;
    }, null, { timeout: 15000 });
    assert.doesNotMatch(await page.locator('#status').textContent(), /changed meanwhile/);
    assert.match(await page.locator('#undo').getAttribute('title'), /Undo nudge automation points/);
    await page.locator('#undo').click(); await statusIs(/Undid nudge automation points/);
    assert.deepEqual((await t.lane())[0].points[0], { beat: 2, value: 1000 }, 'one undo step for the burst');
    assert.deepEqual(t.errors, []);
  } finally { await t.browser.close(); }
});
