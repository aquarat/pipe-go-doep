// Optional browser check that the table, lfo and ahd modules render in the rack.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const model = Buffer.from(await readFile(new URL('./rack-model.js', import.meta.url), 'utf8')).toString('base64');
const js = (await readFile(new URL('./rack-view.js', import.meta.url), 'utf8')).replace("'./rack-model.js'", `'data:text/javascript;base64,${model}'`);
const css = await readFile(new URL('./rack-view.css', import.meta.url), 'utf8');

// The docs/modules.md demo patch.
const project = {
  version: 1, title: 'Modulators', sample_rate: 44100, bpm: 132, beats: 8, tail_seconds: 0.5, seed: 7,
  tracks: [{ id: 'lead', patterns: { a: [{ note: 'A3', beats: 1 }] }, order: ['a'], transpose: 0 }],
  nodes: [
    { id: 'seq', type: 'sequence', track: 'lead' },
    { id: 'arp', type: 'table', params: { step_beats: 0.125 }, rows: [{ transpose: 0 }, { transpose: 12, level: 0.6 }] },
    { id: 'osc', type: 'pulse' },
    { id: 'wobble', type: 'lfo', params: { shape: 1, sync_beats: 2, depth: 0.3, offset: 0.5 } },
    { id: 'env', type: 'ahd', params: { attack: 0.002, hold: 0.05, decay: 0.35, curve: 1 } },
    { id: 'amp', type: 'vca' },
  ],
  connections: [
    { from: 'seq.freq', to: 'arp.freq' }, { from: 'seq.trigger', to: 'arp.trigger' }, { from: 'arp.freq', to: 'osc.freq' },
    { from: 'wobble.out', to: 'osc.duty' }, { from: 'osc.out', to: 'amp.in' }, { from: 'seq.trigger', to: 'env.trigger' }, { from: 'env.out', to: 'amp.gain' },
  ],
  output: { left: 'amp.out', right: 'amp.out', gain: 0.4 },
};

test('table, lfo and ahd modules show their ports, params, icons and cables', async t => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.setContent('<style>body{margin:0;background:#10171b} main{width:100%;min-width:0}</style><main></main>');
  await page.addStyleTag({ content: css });
  await page.evaluate(async ({ source, project }) => {
    const { createRackView } = await import(`data:text/javascript;base64,${source}`);
    window.edits = [];
    window.rack = createRackView(document.querySelector('main'), { onEditParameter: async x => { window.edits.push(x); return false; } });
    window.rack.setProject(project);
    await new Promise(requestAnimationFrame);
  }, { source: Buffer.from(js).toString('base64'), project });
  assert.equal(await page.locator('.rack-module').count(), project.nodes.length + 1);
  assert.equal(await page.locator('.rack-cable').count(), project.connections.length + 2);
  const ports = (key, direction) => page.locator(`[data-node-key="${key}"] [data-direction="${direction}"]`).evaluateAll(els => els.map(el => el.dataset.port));
  assert.deepEqual(await ports('node:1', 'output'), ['freq', 'ratio', 'level']);
  assert.deepEqual(await ports('node:1', 'input'), ['freq', 'trigger']);
  assert.deepEqual(await ports('node:3', 'input'), ['rate', 'trigger', 'depth', 'offset']);
  assert.deepEqual(await ports('node:4', 'input'), ['trigger']);
  for (const [key, type, params] of [['node:1', 'table', ['step', 'step_beats', 'loop', 'length']], ['node:3', 'lfo', ['shape', 'sync_beats', 'mode']], ['node:4', 'ahd', ['attack', 'hold', 'decay', 'curve']]]) {
    const card = page.locator(`article.rack-module[data-node-key="${key}"]`);
    assert.equal(await card.getAttribute('data-module-type'), type);
    for (const name of params) assert.equal(await card.locator(`[data-parameter="${name}"]`).count(), 1, `${type}.${name}`);
    // A known icon, not the fallback box.
    assert.notEqual(await card.locator('.rack-function-icon path').first().getAttribute('d'), 'M3 4 H29 V20 H3 Z M10 12 H22');
  }
  assert.equal(await page.locator('article.rack-module[data-node-key="node:4"]').evaluate(el => el.classList.contains('rack-family-envelope')), true);
  // Integer shape control steps by one.
  const shape = page.locator('[data-node-key="node:3"] [data-parameter="shape"]');
  await shape.focus(); await page.keyboard.press('ArrowUp');
  assert.deepEqual(await page.evaluate(() => window.edits.at(-1)), { nodeIndex: 3, name: 'shape', value: 2 });
  assert.deepEqual(errors, []);
});
