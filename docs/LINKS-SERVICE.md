# Links service (`services/links`, links.overdeck.ai)

The overdeck.ai entry point for portable code links (PAN-6707; PRD `.pan/drafts/PAN-6707.md`). A static Cloudflare Worker with no storage, no secrets and no bindings beyond its own static assets. It forwards a portable code link to the viewer's own Overdeck dashboard; it never sees which repository, file, line or ref the link names.

## What it is

Every portable link starts here: `https://links.overdeck.ai/open#repo=…&path=…&line=…&column=…&ref=…`. The five link parameters ride in the URL **fragment** — the part after `#` — which browsers never send to any server. The entry point parses the fragment client-side and forwards the browser to the dashboard form PAN-6657 built, `<dashboard origin>/open?repo=…&path=…&line=…&column=…&ref=…`, at whatever address the viewer's own Overdeck runs at in that browser.

The first portable link a browser opens asks for that dashboard address (prefilled with the shipped default, `http://localhost:3011`) and remembers it in `localStorage`. Every later link in that browser forwards straight through. `https://links.overdeck.ai/` shows the saved address and lets the viewer change or forget it.

A browser can instead send links to the Overdeck desktop app (PAN-6723): the **Open in the desktop app** button on `/open`, or **Use the desktop app** on `/`, stores `overdeck.links.destination = desktop` in `localStorage`. With that choice saved, `/open` hands the browser `overdeck://open?<link parameters>` (built by `desktopOpenUrl`) and shows a manual link plus a link back to `/`. The choice wins over a saved address; saving an address removes it, and **Forget this address** removes both keys.

## Security properties

- **NFR-1 — a link's author cannot choose the destination.** The only code path that writes the saved dashboard address is the form-submit handler on `links.overdeck.ai` itself (`services/links/web/main.ts`). The forward target's origin is always the browser's saved origin, or the origin the viewer just typed and submitted. Nothing reads a `dashboard` query/fragment parameter, a `postMessage`, a referrer, or any network answer as a destination — `services/links/web/open-flow.ts`'s `planOpen` and `submitOrigin` are the only places a destination origin is produced, and both come from `normalizeDashboardOrigin`, never from the link.
- **NFR-2 — the entry point receives nothing.** The link parameters live only in the fragment, so the Worker's server-side code (`services/links/src/index.ts`, `src/pages.ts`) never reads `repo`, `path`, `line`, `column` or `ref` — those names appear only in client-side TypeScript. The pages make no network request of any kind (`connect-src 'none'`), set `Referrer-Policy: no-referrer`, and interpolate no request data into HTML.
- **NFR-3 — unknown parameters are dropped.** `parseCodeLinkQuery` (`packages/contracts/src/code-link.ts`) reads exactly `repo`, `path`, `line`, `column` and `ref`; anything else in the fragment, such as an attacker-supplied `dashboard=https://evil.test`, is ignored.
- **The desktop choice is set only by a click.** Only the two button handlers in `services/links/web/main.ts` call `chooseDesktop`; no link, query, fragment, `postMessage` or referrer sets it. The desktop app rebuilds its target from the validated parameters (`parseDesktopOpenUrl`) and its own dashboard address, so an `overdeck://` link cannot choose a destination either.
- **NFR-4 — page hardening.** Every HTML response carries `Content-Security-Policy` (`PAGE_CSP` for `/` and `/open`, `NOT_FOUND_CSP` for a 404), `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Cross-Origin-Opener-Policy: same-origin` and `Referrer-Policy: no-referrer`. The page script uses `textContent` and `href` assignment only, never `innerHTML`.

## Files

| File | Role |
| --- | --- |
| `services/links/src/index.ts` | Worker entry: `GET /` (home), `GET /open` (forward a link), `GET /links.js` (the bundled page script via the `ASSETS` binding), `GET /healthz`; HEAD as GET; 405 with `Allow` for other methods on a known path; 404 with no script for an unknown path |
| `services/links/src/pages.ts` | The three static HTML pages (open, home, not-found) and their headers; interpolates no request data |
| `services/links/web/open-flow.ts` | Pure decision logic: `readSavedOrigin`/`saveOrigin`/`forgetOrigin` over a `KeyValueStore`, `planOpen` (`invalid`/`choose`/`forward`), `submitOrigin`, `homeStatus` |
| `services/links/web/main.ts` | DOM wiring only: reads the page's elements, calls `open-flow.ts`, writes the result back |
| `packages/contracts/src/code-link.ts` | `CODE_LINK_ENTRY_ORIGIN`, `DEFAULT_DASHBOARD_ORIGIN`, `codeLinkQuery`, `codeLinkUrl` (the entry-link form), `dashboardOpenUrl` (the dashboard query form), `parseCodeLinkQuery`, `parseCodeLinkUrl`, `normalizeDashboardOrigin` |
| `tests/unit/services/links/routes.test.ts` | Worker routing and headers |
| `tests/unit/services/links/web/open-flow.test.ts` | Page logic: forwarding, the no-saved-origin prompt, the `dashboard=` drop, address validation, storage failure |
| `packages/contracts/src/__tests__/code-link.test.ts` | The contracts helpers, including the entry-link round trip |

## Local development

```bash
npm --prefix services/links run build:web
npx --prefix services/links wrangler dev --local
```

Then open `http://localhost:8787/open#<fragment>`, where `<fragment>` is everything after the `#` of a link printed by `pan open <a file>:<line> --link`. `npm --prefix services/links run build:dry` runs `wrangler deploy --dry-run`, which checks the bundle builds and the config is valid, with no credentials and no network call to Cloudflare.

Agents may run `wrangler dev --local` and `wrangler deploy --dry-run` for this service. Agents never run `wrangler login` or `wrangler deploy`.

## Deploy (operator only)

No agent runs these commands.

1. `cd services/links && npx wrangler login` — the Cloudflare account that owns the `overdeck.ai` zone.
2. `npx wrangler deploy` — runs `build:web` first; the custom-domain route creates the `links.overdeck.ai` DNS record on first deploy.
3. `curl -s https://links.overdeck.ai/healthz` — prints `{"ok":true}`.

Links made before the first deploy are not lost: the entry link's address never changes, so every link already shared starts working the moment the Worker is deployed. The hostname `links.overdeck.ai` must never change — it is baked into every portable link ever printed.
