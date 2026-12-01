// Node helper for the isolated browser checks: the text of an ES module with
// its relative imports (recursively) replaced by data: URLs, so a page built
// with setContent can import it without a server. Identical modules get the
// same data: URL, so the browser shares one instance of each.
import { readFile } from 'node:fs/promises';

const encode = text => `data:text/javascript;base64,${Buffer.from(text).toString('base64')}`;

export async function inlineSource(url, cache = new Map()) {
  let source = await readFile(url, 'utf8');
  for (const spec of new Set([...source.matchAll(/from '(\.\/[\w.-]+\.js)'/g)].map(m => m[1]))) {
    const target = new URL(spec, url).href;
    if (!cache.has(target)) cache.set(target, encode(await inlineSource(new URL(target), cache)));
    source = source.replaceAll(`'${spec}'`, `'${cache.get(target)}'`);
  }
  return source;
}
