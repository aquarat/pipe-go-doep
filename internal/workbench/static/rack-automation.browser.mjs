// Browser check that an automation node renders with one output jack per
// lane, cables and scope probes from lanes resolve, and lane edits re-render.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
import { inlineSource } from './inline-modules.mjs';
const js = await inlineSource(new URL('./rack-view.js', import.meta.url));
const css = await readFile(new URL('./rack-view.css', import.meta.url), 'utf8');

const project = {
  version: 1, title: 'Automation', sample_rate: 44100, bpm: 120, beats: 8, tail_seconds: 0.5, seed: 1,
  tracks: [{ id: 'lead', patterns: { a: [{ note: 'A3', beats: 1 }] }, order: ['a'], transpose: 0 }],
  nodes: [
    { id: 'seq', type: 'sequence', track: 'lead' },
    { id: 'osc', type: 'saw' },
    { id: 'filter', type: 'lowpass' },
    { id: 'auto', type: 'automation', lanes: [
      { id: 'cutoff', min: 200, max: 8000, points: [{ beat: 0, value: 400 }, { beat: 4, value: 6000, curve: 'smooth' }] },
      { id: 'pan', min: -1, max: 1, points: [] },
    ] },
    { id: 'panner', type: 'pan' },
  ],
  connections: [
    { from: 'seq.freq', to: 'osc.freq' }, { from: 'osc.out', to: 'filter.in' }, { from: 'auto.cutoff', to: 'filter.cutoff' },
    { from: 'filter.out', to: 'panner.in' }, { from: 'auto.pan', to: 'panner.pan' },
  ],
  output: { left: 'panner.left', right: 'panner.right', gain: 0.4 },
  _ui: { scope: { inputs: { y1: { node: 'auto', port: 'cutoff', direction: 'output' } } } },
};

test('an automation node shows one output per lane, with resolved cables and probes', async t => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.setContent('<style>body{margin:0;background:#10171b} main{width:100%;min-width:0}</style><main></main>');
  await page.addStyleTag({ content: css });
  await page.evaluate(async ({ source, project }) => {
    const { createRackView } = await import(`data:text/javascript;base64,${source}`);
    const screen = document.createElement('div'); screen.append(document.createElement('canvas'));
    window.rack = createRackView(document.querySelector('main'), { scopeScreen: screen });
    window.rack.setProject(project);
    await new Promise(requestAnimationFrame);
  }, { source: Buffer.from(js).toString('base64'), project });
  const card = page.locator('article.rack-module[data-node-key="node:3"]');
  assert.equal(await card.getAttribute('data-module-type'), 'automation');
  const ports = direction => card.locator(`[data-direction="${direction}"]`).evaluateAll(els => els.map(el => el.dataset.port));
  assert.deepEqual(await ports('output'), ['cutoff', 'pan']);
  assert.deepEqual(await ports('input'), []);
  // Lane cables and the lane probe resolve: no jack is marked invalid.
  assert.equal(await page.locator('.rack-jack.is-invalid').count(), 0);
  assert.equal(await card.locator('[data-port="cutoff"]').evaluate(el => el.classList.contains('is-connected') && el.classList.contains('is-probed')), true);
  assert.equal(await card.locator('[data-port="pan"]').evaluate(el => el.classList.contains('is-connected')), true);
  // Adding a lane adds a jack; renaming one leaves its old cable on an invalid jack.
  const next = structuredClone(project);
  next.nodes[3].lanes.push({ id: 'drive', min: 0, max: 10, points: [] });
  next.nodes[3].lanes[1].id = 'width';
  await page.evaluate(async p => { window.rack.setProject(p); await new Promise(requestAnimationFrame); }, next);
  assert.deepEqual(await ports('output'), ['cutoff', 'width', 'drive', 'pan']);
  const invalid = await page.locator('.rack-jack.is-invalid').evaluateAll(els => els.map(el => `${el.dataset.nodeKey}.${el.dataset.port}`));
  assert.deepEqual(invalid, ['node:3.pan']);
  assert.deepEqual(errors, []);
});
