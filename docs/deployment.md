# Cloud deployment

Public instance: <https://pipe-go-doep.aquarat.co.uk>, served by the Cloudflare
Worker `pipe-go-doep`.

## Architecture and build

The public application is a static site on Workers Static Assets: no Worker
script runs, so any static file host can serve `dist/`. The Go synthesis engine is compiled to WebAssembly and runs in dedicated browser
Web Workers. Live playback streams bounded PCM into an AudioWorklet; offline WAV
export uses an independent renderer. Live playback requires HTTPS or localhost;
plain LAN HTTP retains rendered-WAV playback. Projects and rendered audio stay in
the browser. The native Go CLI and LAN server remain supported independently.
There is no server-side synthesis service, database or user data storage.

`node scripts/build-web.mjs` builds `dist/` using Go from `PATH`: HTML, runtime
JS/CSS, example JSON and its sorted index, `synth.wasm`, and the matching Go
toolchain's `wasm_exec.js`, plus `runtime.json`, the service worker `sw.js` and
the headers file `_headers` (below). Tests, source maps and Go source are excluded.
`scripts/check-dist.mjs` checks the result.
CI uses Node 24 and Go 1.27.3. Wrangler is pinned in `package-lock.json`.

```sh
npm ci
npm run check          # Go/JS/actual-WASM bridge tests, build, dist check and Wrangler dry-run
npm run dev            # build and local Cloudflare preview on port 8797
```

Everything the page requests is a file:

- `/runtime.json`: `{"renderer":"wasm"}`. The native Go workbench answers the same
  path with `{"renderer":"server"}`.
- `/examples/index.json`: the sorted example filenames; `/examples/<name>`: one example.

`_headers` gives every response the CSP, `nosniff`, `Referrer-Policy` and
`Cache-Control: no-cache`; Cloudflare reads it and does not publish it. WASM is
served as `application/wasm`; CSP permits same-origin worker scripts and WebAssembly
compilation. Stable asset names revalidate. Blob audio playback and same-origin
popup DOM adoption are supported; no COOP browsing-context isolation is enabled.
Missing files return 404 rather than the app shell.

### Offline use

After one online visit the workbench works without a network. `sw.js` is a
service worker that, on install, stores every published file in a cache named
after a hash of the build. Requests go to the network first, so an online visitor
always gets the deployed files. When the network fails, takes more than 5 seconds,
returns a server error or redirects (a captive portal), the stored copy answers
(after a timeout, directly for the next 30 seconds),
and navigations fall back to the stored page. A new deployment installs a new
complete copy and deletes the old one. Projects already live in browser storage.
The copy is best-effort: browsers may evict it (Safari after 7 days unused).
The native Go workbench serves no `sw.js` and unregisters any leftover worker.
`scripts/offline.browser.mjs` is the browser check: it loads the site, switches the
network off, then reloads, opens every example, validates and renders.

## Deploying your own copy

1. Change `routes` in `wrangler.jsonc` to a hostname on a zone in your Cloudflare
   account (or remove `routes` and set `"workers_dev": true` for a `workers.dev`
   URL). Wrangler creates the custom domain's DNS record and certificate. Keep the
   entry on later deploys: removing it detaches the domain.
2. Create a Cloudflare API token with **Workers Scripts: Edit** and **Account
   Settings: Read** on the account, plus **Workers Routes: Edit** and **Zone: Read**
   on the zone. Cloudflare's Scripts permission is account-wide.
3. Export `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` (the account ID is
   deliberately not committed), then:

```sh
npm run check
npm exec wrangler deploy
DEPLOYMENT_URL=https://your.host.example npm run verify:deployment
```

Roll back with `npm exec wrangler versions list` and
`npm exec wrangler rollback -- <version-id>`. A lasting rollback should also
revert the source commit and publish that revision.

`npm run verify:deployment` checks the public page headers, `runtime.json`, WASM
MIME, source exclusions, that the old `/api/` paths are gone, and SHA-256 equality
of `sw.js` and every static/example file with `dist/`. A failed check is retried
every 15 s, up to 8 attempts, because a fresh deploy can take a minute or two to
reach every edge location (two release runs failed only for that reason).
It resolves the host through public DNS (1.1.1.1) to avoid stale local negative
caching immediately after a new domain is created. Browser behaviour is covered by
the optional Playwright suites described in [workbench](workbench.md).

## Continuous integration

Two workflow directories serve different hosts:

- `.github/workflows/ci.yml` (GitHub) runs `npm run check` on pushes and pull
  requests. It needs no secrets and never deploys.
- `.forgejo/workflows/deploy.yml` (the maintainer's Forgejo instance, which
  mirrors `main` to GitHub) runs the same checks, then publishes `main` pushes and
  manual runs when the repository variable `DEPLOY_ENABLED` is `true`. Pull
  requests never publish. It uses the secret `CLOUDFLARE_API_TOKEN` (only in the
  publish step) and the variable `CLOUDFLARE_ACCOUNT_ID`, then runs
  `verify:deployment` against the public URL. Runs for a branch serialize without
  interrupting an in-progress upload. Set `DEPLOY_ENABLED=false` to pause
  publishing, for example before an emergency rollback.

Forgejo uses `.forgejo/workflows` and ignores `.github/workflows` when both
exist, so each host runs only its own workflow.
