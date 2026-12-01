// Optional integration check of automation recording against a running static
// build (npm run dev): CC moves from a fake MIDI controller, mapped to a
// control that an automation lane is cabled to, are recorded into the lane
// while the transport plays; the live synth hears the user's value while
// they move; the pass is one undo step. Playwright is a development-only
// dependency; point PLAYWRIGHT_MODULE at an external install.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(modulePath).href : 'playwright');
const url = process.env.WORKBENCH_URL || 'http://127.0.0.1:8797';

// A fake Web MIDI controller with granted permission, and a tap on the
// projects the page sends to the live engine.
function instrument() {
  const input = { id: 'fake', name: 'Test Knobs', state: 'connected', onmidimessage: null };
  window.midiSend = bytes => input.onmidimessage?.({ data: new Uint8Array(bytes), timeStamp: performance.now() });
  const access = { inputs: new Map([['fake', input]]), outputs: new Map(), onstatechange: null };
  Object.defineProperty(navigator, 'requestMIDIAccess', { value: async () => access });
  window.updates = [];
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    postMessage(message, transfer) {
      if (message?.action === 'update' || message?.action === 'open') {
        const lane = JSON.parse(message.json).nodes?.find(n => n.id === 'auto')?.lanes?.[0];
        if (lane) updates.push({ at: performance.now(), points: lane.points });
      }
      super.postMessage(message, transfer);
    }
  };
}

test('one recorder armed from the MIDI map, lane editor or bar records CCs and dial drags into a lane, one undo step per pass', { timeout: 120000 }, async () => {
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
    const heardPast = seconds => page.waitForFunction(s => Number(document.querySelector('#transport-seek').value) >= s, seconds, { timeout: 20000 });
    const statusIs = pattern => page.waitForFunction(source => new RegExp(source).test(document.querySelector('#status').textContent), pattern.source);
    const bar = page.locator('#automation-record');
    const recordedPass = async () => {
      try { await page.waitForFunction(() => /Recorded into auto\.pan: 1 touch,/.test(document.querySelector('.automation-record-state').textContent), null, { timeout: 10000 }); }
      catch { assert.fail(`no pass recorded: ${await bar.locator('.automation-record-state').textContent()} | ${await page.locator('#status').textContent()}`); }
    };
    assert.match(await bar.locator('.automation-record-state').textContent(), /Cable an automation lane/);
    assert.equal(await bar.locator('.automation-record-arm').isDisabled(), true);

    // An automation lane cabled to the melody's pan, and CC 21 mapped to that pan.
    const start = await project();
    start.nodes.push({ id: 'auto', type: 'automation', lanes: [{ id: 'pan', min: -1, max: 1, points: [{ beat: 0, value: .5 }] }] });
    start.connections.push({ from: 'auto.pan', to: 'melody_pan.pan' });
    // Version 2 sums knob and cable: like "Automate this knob", centre the knob
    // so the lane is the absolute pan. The lane holds 0.5, so the input hears
    // 0.5 while the knob shows 0: a recorded touch must start from 0.5.
    assert.equal(start.version, 2);
    delete start.nodes.find(n => n.id === 'melody_pan').params.pan;
    start._ui = { ...start._ui, midi_map: [{ cc: 21, node: 'melody_pan', param: 'pan', min: -1, max: 1 }] };
    await page.locator('#json-pane > summary').click();
    await page.locator('#source-pane > summary').click();
    await page.locator('#editor').fill(JSON.stringify(start));
    await page.click('#apply-source');
    await page.waitForFunction(() => /auto\.pan → melody_pan\.pan/.test(document.querySelector('.automation-record-target').textContent));
    await page.locator('#json-pane > summary').click();

    // Arm (MIDI connects silently: permission is handled in midi-access tests).
    await page.click('#input-midi');
    await page.waitForFunction(() => document.querySelector('#input-midi').textContent === 'MIDI: Test Knobs');
    // Arm from the rack's MIDI map row; the record bar and the lane editor
    // show the same (one) recorder armed.
    const rack = page.locator('#rack-view'), editorArm = page.locator('#automation-editor .ae-lane-arm[aria-label="Record into lane pan"]');
    await rack.locator('.rack-midi-map summary').click();
    const rowRec = rack.locator('.rack-midi-row').filter({ hasText: 'melody_pan.pan' }).locator('.rack-midi-rec');
    await rowRec.click();
    await page.waitForFunction(() => document.querySelector('.automation-record-arm').getAttribute('aria-pressed') === 'true');
    assert.match(await bar.locator('.automation-record-state').textContent(), /Armed: melody_pan\.pan moves .* auto\.pan/);
    assert.equal(await rowRec.getAttribute('aria-pressed'), 'true');
    await page.waitForFunction(() => document.querySelector('#automation-editor .ae-lane-arm[aria-label="Record into lane pan"]')?.getAttribute('aria-pressed') === 'true');
    // The dial's context menu offers to stop it.
    await rack.locator('.rack-module').filter({ hasText: 'melody_pan' }).locator('.rack-param[data-parameter="pan"]').first().click({ button: 'right' });
    assert.equal(await page.locator('.rack-menu .rack-menu-item', { hasText: 'Stop recording automation' }).count(), 1);
    await page.keyboard.press('Escape');

    // Stopped: a CC moves the knob as usual, nothing is recorded.
    await page.evaluate(() => midiSend([0xb0, 21, 127]));
    await statusIs(/MIDI set melody_pan\.pan 1/);
    assert.deepEqual((await project()).nodes.find(n => n.id === 'auto').lanes[0].points, [{ beat: 0, value: .5 }], 'nothing recorded');
    await page.click('#undo');
    await page.waitForFunction(() => JSON.parse(document.querySelector('#editor').value).nodes.find(n => n.id === 'melody_pan').params?.pan === undefined);
    const before = await project();

    // Play, sweep CC 21 from 0 to 127, hold, then stop.
    await page.click('#transport-play');
    await page.waitForFunction(() => document.querySelector('#transport-play').textContent === 'Pause');
    // Wait until the song is heard (the position moves), not a fixed time:
    // a slower machine or network takes longer before the first block plays.
    await heardPast(.3);
    const [swept, sweptEnd] = await page.evaluate(async () => {
      const from = performance.now();
      for (let v = 0; v <= 127; v += 8) { midiSend([0xb0, 21, v]); await new Promise(r => setTimeout(r, 25)); }
      midiSend([0xb0, 21, 127]);
      return [from, performance.now()];
    });
    await page.waitForFunction(() => /Recording auto\.pan/.test(document.querySelector('.automation-record-state').textContent));
    // While moving, the live synth plays the lane held at the user's value.
    await page.waitForFunction(from => updates.some(u => u.at >= from && u.points.length === 1 && u.points[0].value > .5), swept);
    await page.waitForTimeout(600); // idle: the touch is released
    await page.click('#transport-stop');
    await recordedPass();

    const after = await project();
    const points = after.nodes.find(n => n.id === 'auto').lanes[0].points;
    // 17 CC moves; the audible clock in headless Chromium is uneven, so the
    // sweep is not a straight line in beats and thinning keeps its corners.
    // The lane's own point, the edge before the touch, the touch, the edge after.
    assert.deepEqual(points.slice(0, 2).map(p => p.value), [.5, .5]);
    assert.equal(points.at(-1).value, .5, 'after the touch the lane returns to its own value');
    const sweep = points.slice(2, -1);
    assert.ok(sweep.length >= 2 && sweep.length <= 18, `points: ${JSON.stringify(points)}`);
    assert.ok(sweep.every((p, i) => i === 0 || p.value >= sweep[i - 1].value), 'a rising sweep');
    assert.ok(sweep[0].beat > .05, `starts where the sweep was heard (after Play, allowing for the output latency): ${sweep[0].beat}`);
    assert.ok(points.every((p, i) => i === 0 || p.beat > points[i - 1].beat));
    // A v2 CC sets the knob offset: heard = 0.5 (lane) + CC value (-1..1), clamped to the lane.
    assert.ok(Math.abs(sweep[0].value - -.5) < .01, `sweep starts at 0.5 − 1: ${sweep[0].value}`);
    assert.equal(sweep.at(-1).value, 1);
    // The touch ends at the last move (the CC going idle releases it).
    // It spans no more song time than the sweep took (at 160 BPM) plus the
    // 16 ms preview throttle, not the 300 ms idle that released it. (Less is
    // fine: on a slow machine the heard position stalls during dropouts.)
    const span = sweep.at(-1).beat - sweep[0].beat, wall = (sweptEnd - swept) / 1000 * 160 / 60;
    assert.ok(span > 0 && span <= wall + .1, `span ${span} beats for a ${wall}-beat sweep: ${JSON.stringify(points)}`);
    assert.equal(after.nodes.find(n => n.id === 'melody_pan').params?.pan, undefined, 'the knob itself is not moved');

    // One undo step restores the lane.
    await page.click('#undo');
    await page.waitForFunction(() => JSON.parse(document.querySelector('#editor').value).nodes.find(n => n.id === 'auto').lanes[0].points.length === 1);
    assert.deepEqual(await project(), before);
    await page.click('#redo');
    await page.waitForFunction(() => JSON.parse(document.querySelector('#editor').value).nodes.find(n => n.id === 'auto').lanes[0].points.length > 0);

    // A dial drag on the armed control records too (touch until release). The
    // dial shows its knob part (0, centred); past the sweep the lane is back
    // at 0.5, so the drag must start from 0.5 (the value heard), not jump to 0.
    const recorded = (await project()).nodes.find(n => n.id === 'auto').lanes[0].points;
    const dial = rack.locator('.rack-module').filter({ hasText: 'melody_pan' }).locator('.rack-param[data-parameter="pan"]').first();
    await page.click('#transport-play');
    await page.waitForFunction(() => document.querySelector('#transport-play').textContent === 'Pause');
    await heardPast(1.5); // past the first pass (it ended near beat 2, 0.75 s)
    await dial.scrollIntoViewIfNeeded();
    const box = await dial.boundingBox();
    const knobText = await dial.locator('.rack-param-value').textContent();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
    for (let i = 1; i <= 8; i++) {
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + i * 6); await page.waitForTimeout(40);
      if (i === 4) {
        // While recording the dial shows the value heard, a little under 0.5.
        assert.equal(await dial.evaluate(e => e.classList.contains('is-recording')), true);
        const shown = Number(await dial.locator('.rack-param-value').textContent());
        assert.ok(shown > .2 && shown < .5, `dial shows the heard value: ${shown}`);
      }
    }
    await page.mouse.up();
    await page.waitForTimeout(300);
    // Released: back to the knob part, which the drag did not change.
    assert.equal(await dial.evaluate(e => e.classList.contains('is-recording')), false);
    assert.equal(await dial.locator('.rack-param-value').textContent(), knobText);
    await page.click('#transport-stop');
    await recordedPass();
    const dragged = await project();
    const lane = dragged.nodes.find(n => n.id === 'auto').lanes[0].points;
    assert.ok(lane.length > recorded.length, `drag points added: ${JSON.stringify(lane)}`);
    // [edge before, touch..., edge after]: the touch's first point is near 0.5, not 0.
    const touch = lane.filter(p => p.beat > recorded.at(-1).beat + .01);
    // The first recorded sample may come a few pointer moves into the drag on a
    // slow machine (previews go out once per frame), so it is at most a little
    // under 0.5, never back at the dial's 0; the drag (24 steps of 0.01 down)
    // ends at 0.5 − 0.24.
    assert.ok(touch[1].value > .3 && touch[1].value <= .5, `no jump at touch start: ${JSON.stringify(touch)}`);
    assert.ok(Math.abs(touch.at(-2).value - .26) < .02, `the drag moved the pan down relative to 0.5: ${JSON.stringify(touch)}`);
    assert.equal(lane.at(-1).value, .5, 'after the touch the lane returns to its own value');
    assert.equal(dragged.nodes.find(n => n.id === 'melody_pan').params?.pan, undefined, 'the dial drag did not set the knob');
    await page.click('#undo');
    await page.waitForFunction(n => JSON.parse(document.querySelector('#editor').value).nodes.find(x => x.id === 'auto').lanes[0].points.length === n, recorded.length);

    // Disarm from the lane editor: everything shows it disarmed.
    await editorArm.evaluate(button => button.click());
    await page.waitForFunction(() => document.querySelector('.automation-record-arm').getAttribute('aria-pressed') === 'false');
    await page.waitForFunction(() => document.querySelector('#automation-editor .ae-lane-arm[aria-label="Record into lane pan"]')?.getAttribute('aria-pressed') === 'false');
    assert.equal(await rack.locator('.rack-midi-row').filter({ hasText: 'melody_pan.pan' }).locator('.rack-midi-rec').getAttribute('aria-pressed'), 'false');
    // Armed from the editor with no source given: the lane's cabled control.
    await page.locator('#automation-editor .ae-lane-arm[aria-label="Record into lane pan"]').evaluate(button => button.click());
    await page.waitForFunction(() => /Armed: melody_pan\.pan/.test(document.querySelector('.automation-record-state').textContent));
    // Renaming the armed lane keeps it armed under its new name.
    const laneName = page.locator('#automation-editor .ae-lane-id');
    await laneName.evaluate(input => { input.value = 'sweep'; input.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.waitForFunction(() => /written to auto\.sweep/.test(document.querySelector('.automation-record-state').textContent));
    await page.waitForFunction(() => document.querySelector('#automation-editor .ae-lane-arm[aria-label="Record into lane sweep"]')?.getAttribute('aria-pressed') === 'true');
    assert.equal((await project()).connections.at(-1).from, 'auto.sweep');
    await bar.locator('.automation-record-arm').click();
    await page.waitForFunction(() => document.querySelector('.automation-record-arm').getAttribute('aria-pressed') === 'false');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
