// Integration check of the score pane's pattern editor and the workbench's
// undo/redo against a running static build (npm run dev). Playwright is a
// development-only dependency; point PLAYWRIGHT_MODULE at an external install.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(modulePath).href : 'playwright');
const url = process.env.WORKBENCH_URL || 'http://127.0.0.1:8797';

test('tracker editing, clipboard, interpolation, order edits and undo/redo across panes', { timeout: 120000 }, async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  try {
    const context = await browser.newContext({ viewport: { width: 1500, height: 1100 }, serviceWorkers: 'block' });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');
    const json = async () => JSON.parse(await page.locator('#editor').inputValue());
    const until = async (check, message) => {
      for (let i = 0; i < 100; i++) {
        const project = await json();
        try { if (check(project)) return project; } catch { /* not yet */ }
        await page.waitForTimeout(50);
      }
      assert.fail(`${message}; status: ${await page.locator('#status').textContent()}`);
    };
    const melody = p => p.tracks.find(t => t.id === 'melody');
    const cell = (row, col) => page.locator(`#score-editor [role="gridcell"][data-row="${row}"][data-col="${col}"]`);
    const editor = page.locator('#score-editor');
    const original = await json();
    assert.equal(await page.locator('#undo').isDisabled(), true);

    // Accessible grid with a roving focusable cell.
    assert.equal(await editor.locator('[role="grid"]').count(), 1);
    assert.equal(await editor.locator('[role="columnheader"]').count(), 6);
    await editor.locator('.se-toolbar select').nth(1).selectOption('a1');
    assert.equal(await editor.locator('[role="row"]').count(), 11, 'header + 10 steps of a1');
    await cell(0, 0).click();
    assert.equal(await cell(0, 0).getAttribute('tabindex'), '0');
    assert.equal(await cell(1, 0).getAttribute('tabindex'), '-1');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.row + '/' + document.activeElement.dataset.col), '0/0');

    // Notes typed with the live-input piano layout; the cursor advances.
    // Z / X change the editor's octave, not the live input's.
    const liveOctave = await page.locator('#input-octave').textContent();
    await page.keyboard.press('a'); await page.keyboard.press('d');
    await page.keyboard.press('x'); await page.keyboard.press('a'); await page.keyboard.press('z');
    await page.keyboard.press('.');
    let project = await until(p => melody(p).patterns.a1[3].note === '.' && melody(p).patterns.a1[2].note === 'C5', 'notes entered');
    assert.deepEqual(melody(project).patterns.a1.slice(0, 4).map(s => s.note), ['C4', 'E4', 'C5', '.']);
    assert.equal(await page.locator('#input-octave').textContent(), liveOctave, 'live keys ignore the grid');
    assert.equal(await page.locator('#input-note').textContent(), '—');
    assert.equal(await cell(4, 0).getAttribute('tabindex'), '0', 'cursor moved past the entered rows');

    // Decimal entry in the velocity column; Enter commits.
    await cell(0, 2).click();
    await page.keyboard.type('.2'); await page.keyboard.press('Enter');
    await cell(4, 2).click();
    await page.keyboard.press('Enter'); await page.keyboard.press('Control+a'); await page.keyboard.type('1'); await page.keyboard.press('Enter');
    project = await until(p => melody(p).patterns.a1[0].velocity === 0.2 && melody(p).patterns.a1[4].velocity === 1, 'velocities typed');

    // Interpolate across a selection.
    await cell(0, 2).click();
    for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowDown');
    assert.equal(await editor.locator('[aria-selected="true"]').count(), 5);
    await page.keyboard.press('Control+i');
    project = await until(p => melody(p).patterns.a1[2].velocity === 0.6, 'interpolated');
    assert.deepEqual(melody(project).patterns.a1.slice(0, 5).map(s => s.velocity), [0.2, 0.4, 0.6, 0.8, 1]);

    // Select, copy and paste whole rows of note + beats.
    await cell(0, 0).click();
    await page.keyboard.press('Shift+ArrowDown'); await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('Control+c');
    await cell(6, 0).click();
    await page.keyboard.press('Control+v');
    project = await until(p => melody(p).patterns.a1[6].note === 'C4' && melody(p).patterns.a1[7].note === 'E4', 'pasted');
    assert.equal(melody(project).patterns.a1[6].beats, melody(project).patterns.a1[0].beats);
    assert.equal(melody(project).patterns.a1[6].velocity, original.tracks[0].patterns.a1[6].velocity, 'only copied columns change');

    // Transpose the selection, insert and remove a step.
    await cell(6, 0).click(); await page.keyboard.press('Shift+ArrowDown');
    await page.keyboard.press('Alt+Shift+ArrowUp');
    project = await until(p => melody(p).patterns.a1[6].note === 'C5' && melody(p).patterns.a1[7].note === 'E5', 'transposed an octave');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Insert');
    project = await until(p => melody(p).patterns.a1.length === 11 && melody(p).patterns.a1[7].note === '.', 'step inserted');
    await page.keyboard.press('Backspace');
    project = await until(p => melody(p).patterns.a1.length === 10, 'step removed');

    // Effects text is parsed; an unknown effect is refused before the synth.
    await cell(0, 4).click();
    await page.keyboard.type('wobble 3'); await page.keyboard.press('Enter');
    await page.waitForFunction(() => /Unknown effect/.test(document.querySelector('#status').textContent));

    // Order: select the a1 entry, add another after it, clone it.
    await editor.locator('.se-entry[data-order="2"]').click();
    assert.equal(await editor.locator('.se-entry[data-order="2"]').getAttribute('aria-pressed'), 'true');
    await editor.getByRole('button', { name: 'Add', exact: true }).click();
    project = await until(p => melody(p).order.length === original.tracks[0].order.length + 1, 'order entry added');
    assert.deepEqual(melody(project).order.slice(1, 5), ['pickup', 'a1', 'a1', 'a2']);
    await editor.getByRole('button', { name: 'Clone', exact: true }).click();
    project = await until(p => melody(p).patterns.a1_2, 'pattern cloned');
    assert.deepEqual(melody(project).order.slice(2, 4), ['a1', 'a1_2'], 'the selected entry plays the clone');
    assert.deepEqual(melody(project).patterns.a1_2, melody(project).patterns.a1);
    assert.equal(await editor.locator('.se-toolbar select').nth(1).inputValue(), 'a1_2');

    // A rack edit, then undo/redo walks back across rack and score edits.
    const knob = page.locator('#rack-view .rack-param[role="slider"]').first();
    const beforeKnob = await json();
    await knob.focus(); await page.keyboard.press('ArrowUp'); await page.keyboard.press('ArrowUp');
    const afterKnob = await until(p => JSON.stringify(p.nodes) !== JSON.stringify(beforeKnob.nodes), 'knob edit applied');
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('Control+z');
    await until(p => JSON.stringify(p.nodes) === JSON.stringify(beforeKnob.nodes), 'both knob presses undone as one');
    await page.keyboard.press('Control+z');
    await until(p => !melody(p).patterns.a1_2, 'clone undone');
    await page.locator('#undo').click();
    await until(p => melody(p).order.length === original.tracks[0].order.length, 'order add undone');
    await page.keyboard.press('Control+Shift+z');
    await until(p => melody(p).order.length === original.tracks[0].order.length + 1, 'order add redone');
    await page.keyboard.press('Control+y');
    await until(p => melody(p).patterns.a1_2, 'clone redone');
    await page.locator('#redo').click();
    await until(p => JSON.stringify(p.nodes) === JSON.stringify(afterKnob.nodes), 'knob redone');
    assert.equal(await page.locator('#redo').isDisabled(), true);
    // The views follow undo: the grid shows the restored pattern.
    await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
    await until(p => !melody(p).patterns.a1_2, 'clone undone again');
    assert.equal(await editor.locator('.se-toolbar select').nth(1).inputValue(), 'a1');
    assert.equal(await cell(6, 0).textContent(), 'C5');

    // Ctrl+Z inside a text field is the field's own undo.
    const settled = await json();
    await page.locator('#tempo').fill('99'); await page.locator('#tempo').press('Control+z');
    assert.deepEqual(await json(), settled);
    // Tempo changes are undoable too.
    await page.locator('#tempo').fill('133'); await page.click('#apply-tempo');
    await until(p => p.bpm === 133, 'tempo');
    await page.locator('#undo').click();
    await until(p => p.bpm === original.bpm, 'tempo undone');

    // A JSON source apply is one undo step.
    await page.evaluate(() => { document.querySelector('#json-pane').open = true; document.querySelector('#source-pane').open = true; });
    const source = await json(); source.title = 'Edited title';
    await page.locator('#editor').evaluate((area, text) => { area.value = text; area.dispatchEvent(new Event('input')); }, JSON.stringify(source, null, 2));
    await page.click('#apply-source');
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Edited title');
    await page.locator('#undo').click();
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');

    // Step effects and chain transposes go through the synth's validation.
    await cell(0, 4).click();
    await page.keyboard.press('Enter'); await page.keyboard.type('arp 0 4 7 · slide .25'); await page.keyboard.press('Enter');
    project = await until(p => melody(p).patterns.a1[0].fx?.slide === 0.25, 'effects written');
    assert.deepEqual(melody(project).patterns.a1[0].fx, { arp: [0, 4, 7], slide: 0.25 });
    assert.equal(await cell(0, 4).textContent(), 'arp 0 4 7 · slide .25');
    await cell(0, 4).click(); await page.keyboard.type('arp_speed 9'); await page.keyboard.press('Enter');
    await page.waitForFunction(() => /arp_speed must be/.test(document.querySelector('#status').textContent));
    await editor.locator('.se-entry[data-order="2"]').click();
    await editor.getByLabel('Transpose of the selected order entry, semitones').fill('5');
    await editor.getByLabel('Transpose of the selected order entry, semitones').press('Enter');
    project = await until(p => melody(p).order[2]?.transpose === 5, 'order transpose');
    assert.deepEqual(melody(project).order[2], { pattern: 'a1', transpose: 5 });
    assert.equal(await editor.locator('.se-entry[data-order="2"]').textContent(), '3 a1 +5');
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('Control+z');
    await until(p => melody(p).order[2] === 'a1', 'order transpose undone');

    // Opening another project starts a new history.
    await page.selectOption('#examples', 'neon-dojo.json'); await page.click('#load');
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Neon Dojo');
    assert.equal(await page.locator('#undo').isDisabled(), true);
    assert.equal(await page.locator('#redo').isDisabled(), true);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

// Regressions from review: page scroll, undo during validation, queued edits,
// follow vs. the transpose field, preview vs. held notes, module-window undo,
// and blur commits.
async function open(options = {}) {
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'], ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  const context = await browser.newContext({ viewport: { width: 1500, height: 1100 }, serviceWorkers: 'block', ...options });
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  context.on('page', child => child.on('pageerror', error => errors.push(error.message)));
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');
  const json = async () => JSON.parse(await page.locator('#editor').inputValue());
  const melody = p => p.tracks.find(t => t.id === 'melody');
  const cell = (row, col) => page.locator(`#score-editor [role="gridcell"][data-row="${row}"][data-col="${col}"]`);
  const keys = list => page.evaluate(list => { for (const init of list) document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })); }, list);
  return { browser, context, page, errors, json, melody, cell, keys };
}

test('edits elsewhere do not scroll the page to the editor', { timeout: 60000 }, async () => {
  const { browser, page, errors } = await open();
  try {
    const out = await page.evaluate(async () => {
      const cursor = document.querySelector('#score-editor .is-cursor');
      scrollTo(0, cursor.getBoundingClientRect().top + scrollY + 700);
      await new Promise(r => setTimeout(r, 100));
      const dial = [...document.querySelectorAll('#rack-view .rack-param[role="slider"]')].find(d => { const r = d.getBoundingClientRect(); return r.top > 50 && r.bottom < innerHeight - 50; });
      const before = scrollY;
      dial.focus({ preventScroll: true });
      dial.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 600));
      return { before, after: scrollY, status: document.querySelector('#status').textContent };
    });
    assert.match(out.status, /updated/);
    assert.equal(out.after, out.before);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('undo waits for a score edit being validated and keeps redo', { timeout: 60000 }, async () => {
  const { browser, page, errors, json, melody, cell, keys } = await open();
  try {
    await page.fill('#tempo', '101'); await page.click('#apply-tempo');
    await page.waitForFunction(() => !document.querySelector('#undo').disabled);
    await page.locator('#score-editor .se-toolbar select').nth(1).selectOption('a1');
    const first = melody(await json()).patterns.a1[0].note;
    await cell(0, 0).click();
    await keys([{ key: 'a', code: 'KeyA' }, { key: 'z', code: 'KeyZ', ctrlKey: true }]);
    await page.waitForFunction(() => /^Undid/.test(document.querySelector('#status').textContent));
    let p = await json();
    assert.equal(p.bpm, 101, 'the tempo edit stays');
    assert.equal(melody(p).patterns.a1[0].note, first, 'the typed note is what was undone');
    assert.equal(await page.locator('#redo').isDisabled(), false);
    await page.locator('#redo').click();
    await page.waitForFunction(() => JSON.parse(document.querySelector('#editor').value).tracks[0].patterns.a1[0].note === 'C4');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('queued edits act on the cursor and selection of their keypress', { timeout: 60000 }, async () => {
  const { browser, page, errors, json, melody, cell, keys } = await open();
  try {
    await page.locator('#score-editor .se-toolbar select').nth(1).selectOption('a1');
    const before = melody(await json()).patterns.a1.map(s => s.note);
    await cell(0, 0).click();
    await keys([{ key: 'Delete', code: 'Delete' }, { key: 'ArrowDown', code: 'ArrowDown' }, { key: 'ArrowDown', code: 'ArrowDown' }]);
    await page.waitForFunction(() => JSON.parse(document.querySelector('#editor').value).tracks[0].patterns.a1[0].note === '.');
    assert.deepEqual(melody(await json()).patterns.a1.slice(1).map(s => s.note), before.slice(1), 'only the step under the cursor at Delete is cleared');
    // Fill from a two-row selection, then move away before it applies.
    await cell(4, 0).click();
    await keys([{ key: 'ArrowDown', code: 'ArrowDown', shiftKey: true }, { key: 'd', code: 'KeyD', ctrlKey: true }, { key: 'ArrowDown', code: 'ArrowDown' }, { key: 'ArrowDown', code: 'ArrowDown' }]);
    await page.waitForFunction(note => JSON.parse(document.querySelector('#editor').value).tracks[0].patterns.a1[5].note === note, before[4]);
    assert.equal(melody(await json()).patterns.a1[7].note, before[7]);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('playback follow leaves the transpose field on its entry; previews spare held notes', { timeout: 90000 }, async () => {
  const { browser, page, errors, json, melody, cell } = await open();
  try {
    // Follow on in the score view; the editor edits order entry 1 (rest).
    await page.locator('#score-view .sv-button', { hasText: 'Follow' }).click();
    await page.locator('#score-editor .se-entry[data-order="0"]').click();
    const field = page.getByLabel('Transpose of the selected order entry, semitones');
    await field.focus();
    await page.click('#transport-play'); // keyboard focus moves; give it back, as a user would
    await field.focus();
    await page.waitForFunction(() => document.querySelector('#score-view .sv-detail-title').textContent.includes('pickup'), null, { timeout: 15000 });
    await field.fill('3'); await field.press('Enter');
    await page.click('#transport-stop');
    const p = await page.waitForFunction(() => {
      const order = JSON.parse(document.querySelector('#editor').value).tracks[0].order;
      return order[0]?.transpose === 3 ? order : null;
    });
    assert.equal((await p.jsonValue())[1], 'pickup', 'the entry under playback is untouched');

    // Play live: a held key is not cut and the input track is not changed.
    await page.check('#input-enabled');
    await page.selectOption('#input-track', 'bass');
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.keyboard.down('a');
    await page.waitForFunction(() => document.querySelector('#input-note').textContent.startsWith('C4'));
    await page.locator('#score-editor .se-toolbar select').nth(1).selectOption('a1');
    await cell(0, 0).focus();
    await page.keyboard.press('g');
    await page.waitForTimeout(400);
    assert.match(await page.locator('#input-note').textContent(), /^C4/, 'held note still sounds');
    assert.equal(await page.locator('#input-track').inputValue(), 'bass');
    await page.keyboard.up('a');
    await page.waitForFunction(() => document.querySelector('#input-note').textContent === '—');
    // With nothing held, a preview borrows the edited track, then hands it back.
    await cell(1, 0).focus();
    await page.keyboard.press('j');
    await page.waitForFunction(() => /^B4/.test(document.querySelector('#input-note').textContent));
    await page.waitForFunction(() => document.querySelector('#input-note').textContent === '—');
    assert.equal(await page.locator('#input-track').inputValue(), 'bass');
    assert.equal(melody(await json()).patterns.a1[1].note, 'B4');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('undo keys work in a popped-out module window; blur outside the window keeps a cell edit open', { timeout: 60000 }, async () => {
  const { browser, page, errors, json, melody, cell } = await open();
  try {
    const index = (await json()).nodes.findIndex(node => node.type === 'pulse');
    const pending = page.waitForEvent('popup');
    await page.locator(`#rack-view .rack-module[data-node-key="node:${index}"] .rack-module-pop`).click();
    const child = await pending; await child.waitForLoadState();
    const before = (await json()).nodes[index].params.duty;
    await child.locator('.rack-module.is-window [data-parameter="duty"]').focus();
    await child.keyboard.press('ArrowUp');
    await page.waitForFunction(([i, b]) => JSON.parse(document.querySelector('#editor').value).nodes[i].params.duty !== b, [index, before]);
    await child.keyboard.press('Control+z');
    await page.waitForFunction(([i, b]) => JSON.parse(document.querySelector('#editor').value).nodes[i].params.duty === b, [index, before]);

    await page.bringToFront();
    await page.locator('#score-editor .se-toolbar select').nth(1).selectOption('a1');
    await cell(0, 2).click();
    await page.keyboard.type('.3');
    await page.evaluate(() => { document.hasFocus = () => false; document.activeElement.blur(); });
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#score-editor .se-input').count(), 1, 'still editing');
    assert.notEqual(melody(await json()).patterns.a1[0].velocity, 0.3);
    await page.evaluate(() => { delete document.hasFocus; });
    await page.locator('#score-editor .se-input').press('Enter');
    await page.waitForFunction(() => JSON.parse(document.querySelector('#editor').value).tracks[0].patterns.a1[0].velocity === 0.3);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
