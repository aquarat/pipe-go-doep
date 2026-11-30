// Offline copy of the static workbench. scripts/build-web.mjs fills in VERSION
// (a hash of every published file) and ASSETS (their paths), so each deployment
// installs as a complete, consistent set.
//
// Requests go to the network first, so an online visitor always gets the
// deployed files. The installed copy answers instead when the network fails,
// does not answer within NETWORK_TIMEOUT_MS, returns a server error, or
// redirects (a captive portal); none of the site's own files redirect.
const VERSION = '__VERSION__';
const ASSETS = __ASSETS__;
const PREFIX = 'pipe-go-doep-';
const CACHE = PREFIX + VERSION;
const NETWORK_TIMEOUT_MS = 5000;
const STALLED_MS = 30000;
let stalledUntil = 0;

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // Bypass the HTTP cache so the set matches this deployment.
    await cache.addAll(ASSETS.map(path => new Request(path, { cache: 'reload' })));
    // A deployment during the copy could mix two builds under one name. Keep
    // the copy only if this worker is still the deployed one; otherwise the
    // install fails and the browser retries with the new worker.
    const deployed = await (await fetch('/sw.js', { cache: 'no-store' })).text();
    if (!deployed.includes(JSON.stringify(VERSION))) {
      await caches.delete(CACHE);
      throw new Error('a newer deployment replaced this service worker during install');
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith(PREFIX) && name !== CACHE) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

async function fromCache(request) {
  const cache = await caches.open(CACHE);
  if (request.mode === 'navigate') return cache.match('/');
  return cache.match(request);
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith((async () => {
    // After a timeout, use the stored copy directly for a while rather than
    // making every file of a page load wait out its own timeout.
    if (Date.now() < stalledUntil) {
      const cached = await fromCache(request);
      if (cached) return cached;
    }
    const network = fetch(request);
    network.catch(() => {}); // Handled below; avoid an unhandled rejection after a timeout.
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        stalledUntil = Date.now() + STALLED_MS;
        reject(new Error('network timeout'));
      }, NETWORK_TIMEOUT_MS);
    });
    try {
      const response = await Promise.race([network, timeout]);
      if (response.status < 500 && !response.redirected && response.type !== 'opaqueredirect') return response;
      return (await fromCache(request)) || response;
    } catch (error) {
      const cached = await fromCache(request);
      if (cached) return cached;
      // Nothing stored for this request (for example a query the app does not
      // make): wait for the network after all rather than fail on the timeout.
      return network;
    } finally {
      clearTimeout(timer);
    }
  })());
});
