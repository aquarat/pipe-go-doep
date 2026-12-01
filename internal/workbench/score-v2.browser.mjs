// Optional integration check of score format v2 in the workbench against a
// running build (npm run dev, or `pipe-go-doep serve`): a version 1 project is
// migrated on load (knobs a cable replaced are dropped, no default knob is
// filled in under a cable), renders, saves as version 2, and the new inputs
// (tune, envelope times, mixer gains) appear as jacks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(modulePath).href : 'playwright');
const url = process.env.WORKBENCH_URL || 'http://127.0.0.1:8797';

test('a v1 project opens as v2, keeps its sound and exposes the new inputs', { timeout: 90000 }, async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1500, height: 1100 }, serviceWorkers: 'block' })).newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const fixture = {
      version: 1, title: 'Version check', sample_rate: 8000, bpm: 120, beats: 4, tail_seconds: 0, seed: 1, tracks: [],
      nodes: [
        { id: 'sweep', type: 'lfo', params: { rate: 2, depth: 400, offset: 900 } },
        { id: 'osc', type: 'saw', params: { freq: 220 } },
        { id: 'env', type: 'adsr', params: { attack: 0.2 } },
        { id: 'lp', type: 'lowpass', params: { cutoff: 3200 } },
        { id: 'amp', type: 'vca' },
      ],
      connections: [{ from: 'osc.out', to: 'lp.in' }, { from: 'sweep.out', to: 'lp.cutoff' }, { from: 'lp.out', to: 'amp.in' }],
      output: { left: 'amp.out', right: 'amp.out', gain: .2 },
    };
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Lantern Duel');
    // Bundled examples are already v2.
    assert.equal(JSON.parse(await page.locator('#editor').inputValue()).version, 2);
    await page.locator('#file').setInputFiles({ name: 'version-check.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(fixture)) });
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Version check');
    const project = JSON.parse(await page.locator('#editor').inputValue());
    assert.equal(project.version, 2);
    const lp = project.nodes.find(n => n.id === 'lp');
    assert.equal(Object.hasOwn(lp.params, 'cutoff'), false, 'the dead v1 knob under the cable is gone');
    assert.equal(lp.params.in, undefined, 'no default knob is filled in under a cable');
    assert.equal(project.nodes.find(n => n.id === 'osc').params.tune, 0, 'unpatched knobs are materialised');
    // The rack shows the centred knob of the patched cutoff as 0.
    const cutoff = page.locator('#rack-view [data-node-key="node:3"] [data-parameter="cutoff"]');
    await assert.doesNotReject(cutoff.waitFor());
    assert.match(await cutoff.textContent(), /KNOB \+ CV/);
    assert.match(await cutoff.locator('.rack-param-value').textContent(), /^0/);
    // New inputs have jacks.
    for (const [node, port] of [['node:1', 'tune'], ['node:2', 'attack'], ['node:2', 'sustain']]) {
      assert.equal(await page.locator(`#rack-view .rack-jack[data-node-key="${node}"][data-port="${port}"][data-direction="input"]`).count() > 0, true, `${node}.${port} jack`);
    }
    await page.click('#render');
    await page.waitForFunction(() => document.querySelector('#render-state').textContent === 'Rendered · ready to play');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
