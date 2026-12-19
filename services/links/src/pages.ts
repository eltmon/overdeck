/**
 * The Links Worker's three pages (PAN-6707 "Links Worker: routes and pages").
 *
 * None of the markup here interpolates request data: every string is static. The link
 * parameters a viewer's fragment carries are parsed and rendered client-side, in
 * `web/open-flow.ts` and `web/main.ts`, never echoed into server-rendered HTML — so there is
 * nothing here for an attacker-controlled `repo`/`path`/`ref` to inject into.
 *
 * `PAGE_CSP` forbids everything but the page's own script and inline styles, and in particular
 * `connect-src 'none'`: the page makes no network request of any kind (PAN-6707 D-5, NFR-2).
 * `form-action 'none'` is safe because the script in `web/main.ts` calls `event.preventDefault()`
 * on every form submit and navigates with `location.replace`, never a real form POST.
 */

export const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"
export const NOT_FOUND_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"

const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 34rem; margin: 3rem auto; padding: 0 1rem; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin-bottom: 0.3rem; }
  input, button { font: inherit; }
  input[type="text"] { width: 100%; box-sizing: border-box; padding: 0.4rem 0.5rem; margin-bottom: 0.5rem; }
  button { padding: 0.35rem 0.9rem; cursor: pointer; }
  .hint { font-size: 0.85rem; opacity: 0.75; }
  .warn { color: #b00; }
  [hidden] { display: none; }
`

function formHtml(buttonLabel: string): string {
  return (
    '<form id="origin-form" novalidate>' +
    '<label for="origin-input">Your Overdeck dashboard address</label> ' +
    '<input id="origin-input" name="origin" type="text" inputmode="url" autocomplete="url" spellcheck="false" required> ' +
    `<button type="submit" id="origin-submit">${buttonLabel}</button>` +
    '<p class="hint">The address you open Overdeck at in this browser, such as http://localhost:3011 or https://overdeck.localhost. This browser remembers it. Links never carry it.</p>' +
    '<p id="origin-error" class="warn" role="alert" hidden></p>' +
    '</form>'
  )
}

function doc(title: string, bodyAttributes: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body${bodyAttributes}>
${body}
</body>
</html>
`
}

export function htmlResponse(html: string, status: number, csp: string): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": csp,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "Cross-Origin-Opener-Policy": "same-origin",
    },
  })
}

/** GET /open: forwards a portable link to the viewer's saved dashboard, or asks for one first. */
export function openPage(): Response {
  const body =
    "<h1>Open in Overdeck</h1>" +
    '<p id="status" role="status">Opening the link…</p>' +
    "<noscript><p>This page needs JavaScript to open the link in your Overdeck.</p></noscript>" +
    '<section id="choose" hidden>' +
    '<p id="choose-target"></p>' +
    formHtml("Open") +
    '<p class="or">or</p><button type="button" id="choose-desktop">Open in the desktop app</button>' +
    '<p class="hint">Opens links in the Overdeck desktop app on this computer. Open the app once after installing it so it can receive links. Your browser may ask you to confirm.</p>' +
    "</section>" +
    '<section id="forward" hidden><p>If nothing happens, <a id="forward-link" rel="noreferrer">open it in your Overdeck</a>.</p></section>' +
    '<section id="desktop" hidden><p>If the desktop app didn\'t open, <a id="desktop-link">open it in the desktop app</a>, or <a href="/">use a dashboard address instead</a>.</p></section>' +
    '<p><a href="/">Change the dashboard address</a></p>' +
    '<script src="/links.js" defer></script>'
  return htmlResponse(doc("Open in Overdeck", ' data-page="open"', body), 200, PAGE_CSP)
}

/** GET /: shows, saves and forgets the dashboard address this browser remembers. */
export function homePage(): Response {
  const body =
    "<h1>Overdeck links</h1>" +
    "<p>Overdeck code links open in your own Overdeck dashboard. The link names a repository and a file; this page sends you to the dashboard address saved in this browser, and nothing about the link is sent to overdeck.ai.</p>" +
    '<p id="current" role="status"></p>' +
    formHtml("Save") +
    '<button type="button" id="use-desktop">Use the desktop app</button>' +
    '<button type="button" id="forget" hidden>Forget this address</button>' +
    '<p id="saved" role="status" hidden></p>' +
    "<noscript><p>This page needs JavaScript.</p></noscript>" +
    '<script src="/links.js" defer></script>'
  return htmlResponse(doc("Overdeck links", ' data-page="home"', body), 200, PAGE_CSP)
}

/** 404 for any path the Worker does not serve. No script: nothing on this page ever runs code. */
export function notFoundPage(): Response {
  const body = "<h1>Not found</h1>" + '<p>This address isn\'t part of Overdeck links. <a href="/">Go to Overdeck links</a>.</p>'
  return htmlResponse(doc("Not found", "", body), 404, NOT_FOUND_CSP)
}
