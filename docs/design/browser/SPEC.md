# Browser design spec (PAN-6036)

Status: approved by the operator on 2026-12-04. Tabs variant: inpane (tabs inside the browser pane).

This is the approved-design reference for the browser of epic
[#6035](https://github.com/eltmon/overdeck/issues/6035): the browser pane and
its chrome, Design Mode, the Send-to popover, profiles, cookie import, the
page prompts and error states, and Settings → Browser. It is a clickable HTML
mockup, not production code; nothing under `src/` was changed. The pillars
whose UI work this design gates (P2, P3, P4, P5, P8, P9, P10) implement the
states listed for them in the pillar map below. P1 and P6 are listed too,
because the pane shows their states and Settings → Browser holds their rows.

## How to open it

- **Preview copy:** open
  `/home/eltmon/Projects/overdeck/workspaces/feature-pan-6036/.tmp/design/browser/index.html`
  in a browser. It is a copy of the tracked tree (gitignored), refreshed with
  `rsync -a docs/design/browser/ .tmp/design/browser/`.
- **Durable copy:** `docs/design/browser/index.html` in any checkout of the
  branch or of `main` after merge. Both open from `file://` with no server and
  no network access.
- **Start state:** `entry.conversation`, a conversation with a "Browser" button
  in its header. Every state is reachable from there by clicking.
- **Mockup controls** (the dashed bar at the top, not part of the design):
  Theme (light / dark), Tabs (in the pane / Stage panes), Pane width (wide /
  narrow, 520 px), OS (Linux / macOS / Windows), Engine (ready / missing).
  "Jump to a state" lists all 50 states.
- **URLs:** the hash records the state and every control, for example
  `index.html#s=pane.page&theme=light&tabs=inpane&width=wide&os=linux&engine=ready`.
  Reloading such a URL shows the same state. Escape closes the open dialog or
  steps back.
- **Screenshots:** 19 curated PNGs in `docs/design/browser/screenshots/`; one
  per state in `.tmp/design/browser/screenshots/all/` after a shoot run.
- **Tools** (each launches its own headless browser with no persistent profile,
  falling back to the system Chrome when Playwright's Chromium is missing):
  - `node docs/design/browser/tools/smoke.mjs [--scene <scene>]` loads every
    state and fails on errors, missing fonts or (per scene) pending states.
  - `node docs/design/browser/tools/shoot.mjs` runs the click crawl, the
    per-state checks and the variant checks, and writes the screenshots.
  - `node docs/design/browser/tools/build-fonts.mjs` regenerates `fonts.css`.

## Files

| File | Holds |
|---|---|
| `index.html` | Mockup-controls bar, jump list, `#app` root, script tags |
| `tokens.css` | Broadsheet tokens (copied from `index.css` via the PAN-5857 mockup) plus the markup colors and the sample site's `--site-*` palette |
| `base.css` | Frame layout and shared primitives (rows, chips, menus, popovers, modal, toast, badges, notices) |
| `app.js` | `STATE_CATALOG`, the `Mock` API, hash routing, controls, the dashboard frame |
| `fixtures.js` | All sample data (`window.MOCK_FIXTURES`), including the three Design Mode notes |
| `page.js` | The sample "Acme Shop admin" page (`Mock.page.render`) |
| `scenes/*.js` | One file per scene: `entry`, `pane`, `pane-states`, `design-mode`, `send`, `profiles`, `cookie-import`, `settings` |
| `notes/critique.md` | The checklist critique and its dispositions |

## State catalog

Each row is one screen. "Click path" is the route the click crawl follows from
the previous listed state unless stated; every hop is a rendered link. Variant
is the mockup-control setting the state needs (default: `theme=light
tabs=inpane width=wide os=linux engine=ready`).

| # | Id | Scene | Pillar | What it shows | Click path (from the previous listed state unless stated) | Variant |
|---|---|---|---|---|---|---|
| 1 | `entry.conversation` | entry | P2 | Start state. Conversation "Fix checkout layout" in the Stage; header shows a "Browser" button; Stage More ▾ closed. | (start) | default |
| 2 | `entry.stage-more` | entry | P2 | Stage More ▾ menu open; item "Browser" (renamed from "Web page"). | 1 → More ▾ | default |
| 3 | `entry.project-home` | entry | P3 | Project Home for `acme-shop` with a "Browser" card: running dev servers (web :5173, storybook :6006, laptop web :3000) and 3 recent pages. | 1 → left column "acme-shop" Home | default |
| 4 | `entry.palette` | entry | P3 | Command palette with "Open browser", "Open web (:5173)", "Open storybook (:6006)", "Import cookies…". | 1 → header "Search ⌘K" button | default |
| 5 | `pane.newtab` | pane | P3 | Browser pane beside the conversation, new-tab page: "This workspace" dev servers (with linked-machine row and "stopped" api row), recent pages, cookie-import hint row "Sign in faster: import cookies from Chrome", engine status line. | 1 → header "Browser" | default |
| 6 | `pane.page` | pane | P3 | Orders page loaded. Tab strip (Orders active, Checkout with agent badge, Sign in loading), toolbar: back, forward, reload, omnibox (host chip, profile chip "Default"), Design Mode button, ⋯; control strip "You have control" with stream status ("Streamed · 42 ms"). | 5 → dev server card "web :5173" | default; also `tabs=stage`, `width=narrow` |
| 7 | `pane.omnibox` | pane | P3 | Omnibox focused, 8 suggestions: history, "Switch to tab", dev servers, a search row ("Search DuckDuckGo for …"). | 6 → omnibox | default |
| 8 | `pane.menu` | pane | P3 | Toolbar ⋯ menu: Find on page, History, Zoom (− 100% + reset), Appearance (System/Light/Dark), Viewport size…, Downloads, Hard reload, Open in system browser, Open DevTools (disabled, "Coming with P13"), Browser settings…. | 6 → ⋯ | default |
| 9 | `pane.device` | pane | P3 | Device toolbar above the page: preset menu (Fill, iPhone SE 375×667, iPhone 14 Pro Max 430×932, Pixel 7 412×915, iPad Air 820×1180, Laptop 1440×900, Desktop 1920×1080, Freeform), W×H fields, rotate; page framed at 375×667. | 8 → "Viewport size…" (opens with iPhone SE selected) | default |
| 10 | `pane.find` | pane | P3 | Find bar: "checkout", "2 of 5", previous, next, close; matches highlighted on the page. | 8 → Find on page | default |
| 11 | `pane.history` | pane | P3 | History dialog: search box, rows grouped Today/Yesterday, per-row remove, "Clear history". | 8 → History | default |
| 12 | `pane.downloads` | pane | P3 | Downloads shelf at the bottom of the pane: 2 files with Open / Show in folder. | 8 → Downloads | default |
| 13 | `pane.agent-control` | pane-states | P2 | Checkout tab: blue strip "Work agent ACME-42 is using this tab" with "Take control"; agent cursor on the page; input to the page disabled. "Take control" returns to `pane.page`. | 6 → tab "Checkout" | default |
| 14 | `pane.prompt-dialog` | pane-states | P2 | Page dialog "Delete order 1042?" with Cancel / OK, drawn by Overdeck over the stream. | 6 → page "Delete order" | default |
| 15 | `pane.prompt-auth` | pane-states | P2 | HTTP sign-in form "staging.acme.test asks you to sign in" (username, password, Cancel, Sign in). | 6 → page link "Admin" | default |
| 16 | `pane.prompt-select` | pane-states | P2 | Overdeck-drawn menu for the page's "Status" `<select>` (All, Pending, Paid, Shipped, Refunded). | 6 → page "Status" select | default |
| 17 | `pane.engine-missing` | pane-states | P1 | Pane body: "The browser engine is not installed on this machine." plus the command `pan browser setup` with a Copy button and "Check again". | 1 → header "Browser" | `engine=missing` |
| 18 | `pane.load-failed` | pane-states | P1 | "Can't reach localhost:8080" with the reason "Nothing is listening on port 8080", buttons "Retry" and "Start the workspace stack". | 5 → dev server card "api :8080 (stopped)" | default |
| 19 | `pane.cert-error` | pane-states | P8 | "staging.acme.test uses a certificate this browser does not trust": issuer, subject, valid dates; "Go back" and "Trust for this profile". | 5 → recent page "staging.acme.test" | default |
| 20 | `pane.permission` | pane-states | P8 | Prompt under the omnibox: "feature-acme-42.acme.localhost wants to use your camera" — Allow / Block, "Remember for this profile". | 6 → page "Scan barcode" | default |
| 21 | `pane.password-save` | pane-states | P10 | Prompt: "Save password for feature-acme-42.acme.localhost?" username, masked password, Save / Never / Not now. | 50 → page "Sign in" | default |
| 22 | `pane.passkey-banner` | pane-states | P10 | Amber banner: "feature-acme-42.acme.localhost is waiting for a passkey. Passkeys on this machine work with USB security keys only." Cancel / "Open in system browser". | 50 → page "Sign in with a passkey" | default |
| 23 | `design.palette` | design-mode | P4 | Design Mode on: floating palette (Select V, Grab G, Region R, Draw D, Erase E, Style, notes count "Notes (0)", Done Esc); hover outline and label `button.checkout-btn` on the Checkout button. | 6 → Design Mode button | default; also `width=narrow` |
| 24 | `design.selected` | design-mode | P4 | Two elements selected (labels `button.checkout-btn`, `div.cart-summary`), note editor beside them: comment box "Describe the change…", intent (Fix / Change / Question / Approve, default Change), priority (Blocking / Important / Suggestion), "Add note" and "Send now" with their §8 key hints, "Style ▸". Each outlined target is covered by a transparent `data-go` hit box. | 23 → the Checkout button's hit box | default |
| 25 | `design.style` | design-mode | P4 | Style-tweak panel expanded: font family, size, weight, line height, text and background color, opacity, radius, border color/width, width/height with aspect lock, padding, margin, gap; one change shown live ("margin-top: 0 → 12px"). | 24 → "Style ▸" | default |
| 26 | `design.region` | design-mode | P4 | Region tool: marquee rectangle over the orders toolbar above the table (Status, Scan barcode, Delete order), "3 elements" label, "Add a note" and "Clear". | 23 → Region | default |
| 27 | `design.draw` | design-mode | P4 | Draw: frozen frame, an arrow and a rectangle stroke in `--markup-red`; tool row (Pen, Highlighter, Arrow, Rectangle, Ellipse, Text, Eraser), 7 color swatches, undo/redo, "Copy markup", "Add as note". | 23 → Draw | default |
| 28 | `design.tray` | design-mode | P4 | Notes tray (3 notes with intent, target and first line), numbered pins on the page, "Include page details" toggle, "Copy all", "Clear", "Send all (3)". | 24 → "Add note ↵" | default |
| 29 | `design.grab-copied` | design-mode | P4 | Grab tool active: the Checkout button is the held pick, toast "Copied element context", and a held pick with "Copy" / "Screenshot" buttons in the palette. | 23 → Grab (opens with the Checkout button already held) | default |
| 30 | `send.popover` | send | P5 | Over `design.tray`: popover "Send 3 notes to": conversations "Fix checkout layout" (running, blue dot), "Orders page polish" (idle); issue agent "ACME-42 · work" (running); "New conversation"; footer link "Attach to the composer instead". | 28 → "Send all (3)" | default |
| 31 | `send.composer-chip` | send | P5 | Conversation composer with a note chip "3 notes · feature-acme-42.acme.localhost/orders" (styled like citation chips) and a screenshot thumbnail in the attachment strip; the chip opens a preview of the envelope text. | 30 → "Attach to the composer instead" | default |
| 32 | `send.sent` | send | P5 | Conversation timeline shows the user turn with "3 notes from the browser" collapsed block and the screenshot; toast "Sent to Fix checkout layout". | 30 → "Fix checkout layout" | default |
| 33 | `profiles.menu` | profiles | P8 | Profile chip menu: Default ✓, Incognito, ACME staging, feature-acme-42 (managed), separator, "New profile…", "Import cookies…", "Clear this profile's data…", "Profile settings…". | 6 → profile chip "Default" | default |
| 34 | `profiles.new` | profiles | P8 | New-profile dialog: name, "Start from: Empty / Import cookies from a browser", "Use for: this tab only / new tabs in acme-shop / new tabs in feature-acme-42". | 33 → "New profile…" | default |
| 35 | `import.source` | cookie-import | P9 | Wizard step 1: detected browsers and profiles for the OS control with cookie counts; unselectable rows say why; "Import from a JSON file…"; notice "Google sign-ins are never imported. Sign in to Google in this browser." | 5 → hint row "import cookies" | default; also `os=mac`, `os=win` |
| 36 | `import.quit` | cookie-import | P9 | Amber step: "Close Chrome to import its cookies" with "Check again". | 35 → source row "Chrome · Default" (a row click selects and continues) | default |
| 37 | `import.keychain` | cookie-import | P9 | Amber step: "Unlock your keyring to read Chrome's cookies" (Linux: Secret Service), "Try again". | 36 → "Check again" | default |
| 38 | `import.fda` | cookie-import | P9 | Amber step (macOS, Safari): "Allow Full Disk Access so Overdeck can read Safari cookies", "Open System Settings", "Check again". | 35 → source row "Safari" | `os=mac` |
| 39 | `import.configure` | cookie-import | P9 | Target: "New profile" (name field) or existing profile select; machine line "Chrome is on this machine (workstation). Tabs on laptop keep their own cookies."; domain preview (12 domains, "+40 more"); "Import". | 37 → "Try again" | default |
| 40 | `import.progress` | cookie-import | P9 | "Importing 1,204 cookies…" progress bar; Close disabled. "Continue" (mockup-only advance) is a `data-go`. | 39 → "Import" | default |
| 41 | `import.done` | cookie-import | P9 | Emerald summary: "Imported 1,187 cookies into ACME staging. Skipped 17: 12 Google, 5 invalid." 20 skipped domains max; "Open a tab with this profile", "Done". | 40 → "Continue" | default |
| 42 | `import.blocked` | cookie-import | P9 | Blocked: "Chrome's cookies can't be read on Windows: Chrome 127 and later lock them with an app-bound key. Import from Firefox or a JSON file instead." | 35 → disabled-row "Why?" link | `os=win` |
| 43 | `settings.browser` | settings | P3 | Settings page with "Browser" nav item selected; sections Engine and General (§7). | 8 → "Browser settings…" | default |
| 44 | `settings.profiles` | settings | P8 | Profiles section (§7). | 43 → section nav "Profiles" | default |
| 45 | `settings.cookies` | settings | P9 | Session & cookies section (§7). | 43 → section nav "Session & cookies" | default |
| 46 | `settings.sites` | settings | P8 | Site settings and Identity sections (§7). | 43 → section nav "Site settings" | default |
| 47 | `settings.passwords` | settings | P10 | Passwords & passkeys section (§7). | 43 → section nav "Passwords & passkeys" | default |
| 48 | `settings.agents` | settings | P6 | Agent browser use and Memory & captures sections (§7). | 43 → section nav "Agents & memory" | default |
| 49 | `settings.clear-confirm` | settings | P8 | Confirmation modal "Clear all cookies in Default?" with impact list and "Clear cookies" / Cancel. | 45 → "Clear cookies…" | default |
| 50 | `pane.signin` | pane | P3 | The "Sign in" tab active, showing the sample `signin` page (email, password, "Sign in", "Sign in with a passkey"). | 6 → tab "Sign in" | default |

## Pillar map

Each pillar implements the states below (catalog row numbers in parentheses).

### P1: Engine install and load failures

`pane.engine-missing` (17), `pane.load-failed` (18)

Also implements the Engine rows of `settings.browser` (status, executable override, open-tab limits).

### P2: Streamed pane, agent control and page prompts

`entry.conversation` (1), `entry.stage-more` (2), `pane.agent-control` (13), `pane.prompt-dialog` (14), `pane.prompt-auth` (15), `pane.prompt-select` (16)

### P3: Browser chrome: tabs, toolbar, omnibox, menus, Settings → Browser

`entry.project-home` (3), `entry.palette` (4), `pane.newtab` (5), `pane.page` (6), `pane.omnibox` (7), `pane.menu` (8), `pane.device` (9), `pane.find` (10), `pane.history` (11), `pane.downloads` (12), `settings.browser` (43), `pane.signin` (50)

Also implements the General rows of `settings.browser` and the Settings nav item.

### P4: Design Mode

`design.palette` (23), `design.selected` (24), `design.style` (25), `design.region` (26), `design.draw` (27), `design.tray` (28), `design.grab-copied` (29)

### P5: Delivery (Send to)

`send.popover` (30), `send.composer-chip` (31), `send.sent` (32)

### P6: Agent browser use

`settings.agents` (48)

Also owns the "Let agents use the browser" rows; the Captures rows of the same section belong to P16 and the free-tab timeout to P1.

### P8: Profiles, site settings and certificates

`pane.cert-error` (19), `pane.permission` (20), `profiles.menu` (33), `profiles.new` (34), `settings.profiles` (44), `settings.sites` (46), `settings.clear-confirm` (49)

Also implements the clear-cookies rows of `settings.cookies` and the profile table of `settings.profiles`.

### P9: Cookie import

`import.source` (35), `import.quit` (36), `import.keychain` (37), `import.fda` (38), `import.configure` (39), `import.progress` (40), `import.done` (41), `import.blocked` (42), `settings.cookies` (45)

Also implements the Import rows of `settings.cookies`.

### P10: Passwords and passkeys

`pane.password-save` (21), `pane.passkey-banner` (22), `settings.passwords` (47)

## Entry points (where the browser opens from)

Every new capability needs an entry point from where the user already is. The
browser has four, and each opens it in one click:

1. **Conversation tab:** a "Browser" button in the conversation header opens
   the conversation's browser pane beside the conversation (`entry.conversation`
   → `pane.newtab`, or `pane.engine-missing` when the engine is missing).
2. **Project Home:** a "Browser" card lists the project's dev servers (running
   ones open `pane.page`; a stopped one opens `pane.load-failed`) and recent
   pages (`entry.project-home`). The Home actions row also has a "Browser"
   button.
3. **Stage More ▾:** the existing "Web page" item is renamed "Browser"
   (`entry.stage-more`).
4. **Command palette:** "Open browser", one "Open <server> (:<port>)" row per
   running dev server, and "Import cookies…" (`entry.palette`).

Notes come back into the conversation either sent at once from the Send-to
popover (`send.sent`) or attached to the composer as a chip
(`send.composer-chip`).

## Tabs variant: tabs inside the pane (decided)

**Decision (operator, 2026-12-04): `inpane`.** The mockup still renders both
layouts (Tabs control) for reference; `inpane` is the default.

- **`inpane` (recommended):** one Stage pane titled "Browser" per owner scope
  ("Tabs for feature-acme-42") holds its own tab strip: favicon, title, loading
  spinner, agent badge, close, and "+". Right-clicking a tab offers "Move to
  its own pane", "Mute tab", "Duplicate tab" and "Close tab".
- **`stage`:** every browser tab is a Stage pane tab with a globe icon, and the
  pane has no inner strip.

The recommendation is `inpane`. The browser host owns tabs per owner scope
(epic D1), and both reference products keep a tab strip inside the browser
surface, while Stage tabs already mix conversations, editors and terminals;
adding every web page there would crowd the Stage. "Move to its own pane"
keeps the `stage` layout one click away for a tab that deserves it.

## Color rules

- Design Mode hover and selection outlines, their `tag.class` labels and the
  note pins use `--ring`: a selection affordance, not a status.
- Agent presence (the "Work agent ACME-42 is using this tab" strip, the agent
  cursor, the agent tab badge, running dots) uses `--info` / `--state-live`
  blue: a machine is working. Running is never green.
- "You have control" is neutral.
- Failures (`pane.load-failed`, `pane.cert-error`) mark exactly one line with
  `--destructive`.
- Steps that wait for a person (close the browser, unlock the keyring, grant
  Full Disk Access, the passkey banner) are amber (`--warning`).
- Import done is emerald (`--success`).
- Nothing else is colored. At most one colored signal per row. The sample page
  inside the pane keeps its own `--site-*` palette, as any web page would.

## Settings → Browser content

The Settings nav gains "Browser" (Globe icon) between "Terminal" and "TTS". The section page has an in-page section nav (Engine · General · Profiles · Session & cookies · Site settings · Passwords & passkeys · Agents & memory).

| Section | Rows (control → default) | Pillar | Source rows |
|---|---|---|---|
| Engine | Status "Chromium 1243 · headless · ready" (or the missing message and `pan browser setup`); Executable override (path field, empty); Open tabs "3 of 32 (agents: 1 of 8)" | P1 | ORCA-58, T3-34, NFR-4 |
| General | Search engine (DuckDuckGo, Google, Bing, Brave, Kagi, Ecosia, Custom with `%s`) → DuckDuckGo; Open links from conversations and terminals in (Overdeck browser / System browser) → Overdeck browser, with "Shift-click opens the other one"; Home page (new-tab page / URL) → new-tab page; Default zoom → 100%; Default appearance (System/Light/Dark) → System; Default viewport → Fill | P3 | ORCA-42, 44, 46, 49; T3-2, 7, 8 |
| Profiles | Table: name, kind (persistent / ephemeral / imported / managed), cookies, source, actions (Rename, Clear data, Delete; built-ins cannot be deleted); "Add profile"; Default profile select; "New tabs use" (Shared Default / One per project / One per workspace) → Shared Default; note "Tabs on a linked machine keep a separate cookie jar for that machine." | P8 | ORCA-13, 14, 16; T3-42 |
| Session & cookies | "Import cookies…" (opens `import.source`); last import line; "Clear cookies…" (opens `settings.clear-confirm`) and "Clear Google cookies…"; "Keep sign-ins that end when the browser closes" toggle → on; disclosure "Cookies are copied once into the profile you choose. Google sign-ins are never imported." | P9 / P8 | ORCA-9, 10, 11, 12; T3-43 |
| Site settings | Permissions table (site × camera, microphone, location, notifications, clipboard → Ask/Allow/Block); per-site zoom and appearance list; Trusted certificates list with "Forget"; Browser identity (Standard / Chrome-compatible user agent, "takes effect for new tabs") | P8 | ORCA-17, 18, 19, 34; T3-45, 46 |
| Passwords & passkeys | "Offer to save passwords" → on; saved logins table (site, username, last used, Reveal — "asks for your system password", Delete); "Import from Chrome" and "Import a CSV file"; passkey support line per OS control (Linux: "USB security keys work. Platform passkeys open in your system browser."; macOS: "Touch ID passkeys open in your system browser unless you use the desktop app."; Windows: "Windows Hello works through Chromium.") | P10 | ORCA-32, 33; T3-44 |
| Agents & memory | "Let agents use the browser" → on, per-project overrides list; "Agents can read notes you have not sent yet" note; "Free tabs hidden for more than" → 4 hours (1–168); Captures: keep screenshots and recordings for → 30 days, recording frame rate 30/60 → 30, show key presses / clicks in recordings → on | P6 / P1 / P16 | ORCA-55, 56; T3-29, 36, 47 |

## Shortcut table

Chrome never delivers Ctrl+N/T/W (and their Shift variants) to a page, nor Ctrl/Alt+1..9 on Linux; Chrome on macOS likewise keeps ⌘T, ⌘W and ⌘N. GNOME also reserves Ctrl+Alt+T for opening a terminal, so the shipped Linux/Windows new-tab binding is Ctrl+Alt+N. The dashboard in a browser tab otherwise uses Ctrl+Alt forms, shown as ⌃⌥ on macOS. The mockup renders the Linux/Windows column when `os` is `linux` or `win` and the macOS browser-tab column when `os` is `mac`. The desktop-app column appears only in SPEC.md, never in rendered text.

| Action | Browser tab: Linux, Windows | Browser tab: macOS | Desktop app: macOS (SPEC.md only) |
|---|---|---|---|
| New browser tab | Ctrl+Alt+N | ⌃⌥T | ⌘T |
| Close browser tab (pane focused; closing the last tab closes the pane) | Ctrl+Alt+W | ⌃⌥W | ⌘W |
| Reopen closed tab | Ctrl+Alt+Shift+T | ⌃⌥⇧T | ⌘⇧T |
| Focus the address bar | Ctrl+Alt+L | ⌃⌥L | ⌘L |
| Reload / hard reload | Ctrl+Alt+R / Ctrl+Alt+Shift+R | ⌃⌥R / ⌃⌥⇧R | ⌘R / ⌘⇧R |
| Back / forward | Alt+← / Alt+→ | ⌘[ / ⌘] | ⌘[ / ⌘] |
| Find in page (the page keeps it if it handles it) | Ctrl+F | ⌘F | ⌘F |
| Zoom in / out / reset | Ctrl+= / Ctrl+− / Ctrl+0 | ⌘= / ⌘− / ⌘0 | ⌘= / ⌘− / ⌘0 |
| Design Mode on/off | Ctrl+Alt+D | ⌃⌥D | ⌘⇧D |
| Command palette (existing) | Ctrl+K | ⌘K | ⌘K |
| In Design Mode: Select, Grab, Region, Draw, Erase | V, G, R, D, E | V, G, R, D, E | V, G, R, D, E |
| In the note editor: add note / send now / new line | Enter / Ctrl+Enter / Shift+Enter | ↵ / ⌘↵ / ⇧↵ | ↵ / ⌘↵ / ⇧↵ |
| Leave Design Mode | Esc | Esc | Esc |

These hints are proposals. P3 verifies every binding with real key events in
a browser tab, on each OS, before shipping it; a binding the page or the
browser swallows is replaced, and this table is updated. The mockup renders
the Linux/Windows column, or the macOS browser-tab column when the OS control
is macOS; `tools/shoot.mjs` fails if any rendered text, title or label
contains a Chrome-reserved binding (Ctrl+T/W/N, Ctrl/Alt+1..9, ⌘T/W/N).

## P3 implementation deviations

- The shipped **⋯** menu includes the approved actions plus Mute tab, Picture in picture, Float
  over the Stage and Dictate into page. These actions were required by the P3 scope but were not
  shown in the original `pane.menu` state.
- Page popups become ordinary tabs and activate in the same strip. The proposed **Return to
  opener** control was removed because the opener remains directly selectable as a tab.

## Terminology

One term per concept, everywhere in the UI:

- **note**: one comment with its intent, priority, target elements, selector,
  source line and screenshot. The epic PRD calls it an "annotation"; the UI
  never does.
- **Design Mode**: the mode in which a click selects an element instead of
  using the page. Its tools are Select, Grab, Region, Draw, Erase and Style.
- **Send to**: the one popover that delivers notes to a running conversation,
  an issue agent or a new conversation.
- **profile**: a cookie jar, history and site settings. A tab's profile is
  fixed when the tab opens; switching profile changes new tabs only.
- **Import cookies**: copying cookies once from a desktop browser into a
  profile. Google sign-ins are never imported.
- **Take control**: taking a tab back from an agent that is driving it.
- **browser engine**: the server-side Chromium that `pan browser setup`
  installs.

## Interactions inside one state

A few controls change local UI instead of moving to another catalog state:

- Right-clicking a browser tab opens its tab menu (`pane.page` and the other
  pane states).
- Clicking the note chip in the composer previews the text the agent receives
  (`send.composer-chip`).
- In `profiles.new`, choosing "Import cookies from a browser" turns "Create"
  into "Create and import…", which continues to `import.source`.
- In Design Mode at narrow width, the palette's ⋯ opens Region, Draw and
  Erase.

## Deviations from the PRD

- `settings.passwords` (PAN-6046 D-17a): the section adds search, Edit, Add,
  Copy, Delete all, the never-save list and the "Ask for your system password
  before filling" toggle, which the catalog requires and the state omits; they
  use the approved table and row styles.
- `settings.passwords` (PAN-6046 D-17b): "Import from Chrome" reads "Import
  from a browser…" and opens a menu of detected Chromium-family browsers and
  profiles, because Edge, Brave, Vivaldi, Opera, Arc, Helium and Comet share
  the format.
- The fill dropdown and the system-password dialog (PAN-6046 D-17c) have no
  approved state; they follow `pane.prompt-auth`'s card and field styles.
- `pane.password-save` (PAN-6046 D-17d): the Username field is editable, as
  Orca's answer carries an edited username.
- `design.region`: the marquee covers the orders toolbar (Status, Scan
  barcode, Delete order), which is what makes the "3 elements" label true;
  the PRD placed it over the table header, which is one element.
- `pane.prompt-dialog`: the dialog reads "Delete order 1042?". Order ids
  carry no "#" anywhere so the hex-color check cannot mistake them for colors.
- `profiles.new` and `pane.history` are popovers or sheets inside the pane,
  not page-wide modals: the style guide keeps modals for confirmations and the
  import wizard.
- `pane.engine-missing` shows the pane header and the message only (no tabs or
  toolbar): with no engine there is no browser to show.
- The sample bug is "the Checkout button touches the summary card and sits
  12px left of its edge", so the style panel's `margin-top: 0 → 12px` change
  matches it.
- `import.fda` (PAN-6045 D-18): under the three steps the wizard adds one muted
  line, "If you started Overdeck from a terminal with pan up, turn on that
  terminal app instead.", because a server started with `pan up` runs under the
  terminal, which is the app macOS must allow.
- `import.progress` (PAN-6045): the progress line reads "{written} of {total} ·
  importing {domain}", not "reading": the step writes into the profile.
- The cookie wizard returns to the state that opened it, through `ctx.opener`
  (the last state of another scene), which stays fixed while the user moves
  between `import.*` steps.

- `entry.project-home`: the recent page on `staging.acme.test` opens
  `pane.cert-error`, as it does from the new-tab page; the PRD sent every
  Home recent page to `pane.page`.
- `design.grab-copied`: the held pick ("Copy" / "Screenshot") hangs as a
  second row under the palette instead of inside it, so the palette fits the
  pane at both widths.
- `pane.passkey-banner`: the banner text follows the OS control (Linux: USB
  security keys only; macOS: Touch ID passkeys open in the system browser;
  Windows: Windows Hello or a security key), matching the passkey line in
  Settings → Browser.
- The note editor (`design.selected`, `design.style`) shows the note that
  becomes note 1 in the tray: intent Change (the PRD's default) and priority
  Blocking.
- `design.draw` (PAN-6040): "Add as note" opens the note editor with the
  composed PNG instead of adding a comment-less note straight to the tray.
- `design.selected`, `design.tray` (PAN-6041): "Send all (n)" opens the
  Send-to popover for the notes not in flight and not attached; "Send now" (and
  Ctrl/Cmd+Enter) adds the note the way Enter does, then opens the popover for
  that one note.
- `send.composer-chip`, `send.sent` (PAN-6041): the envelope body is the Copy
  all markdown (`formatBrowserNotesAsMarkdown`) after a sentence marking page
  text as data, not the mockup's short form.
- `send.sent` (PAN-6041): the sent block has no "Open the browser" link.

## Conformance deltas from pan-style-guide

- The failure line on `pane.load-failed` and `pane.cert-error` is marked by a
  `--destructive` rule and set in `--destructive-foreground`, because plain
  `--destructive` text does not reach 4.5:1 on the light background.
- The sample page uses its own serif font and `--site-*` colors on purpose, so
  it never reads as Overdeck. It is web content, not dashboard UI.
- Otherwise none: Geist / Geist Mono only, weights 400–600, no pill badges,
  shadows only on floating elements, at most one colored signal per row. See
  `notes/critique.md`.

## Approval record

Exchange 1, 2026-12-04. Two questions were asked in the Overdeck dashboard
after the shoot run passed (REACH 50/50, every check PASS) and the preview
copy was refreshed.

1. **Design.** "Do you approve the browser design (pane, tabs, toolbar,
   Design Mode, Send to, profiles, cookie import, page prompts and error
   states, Settings → Browser)?" Options: Approve as is (recommended);
   Approve with changes; Rework needed.
   **Answer: Approve as is.**
2. **Tabs.** "Browser tabs: one Browser pane per workspace with its own tab
   strip, or every web page as its own Stage pane?" Options: Tabs inside the
   pane (recommended); Each tab is a Stage pane.
   **Answer: Tabs inside the pane.**

Changes made after the exchange: none to the design. The status line now
records the approval, and the tabs section records the decision.
`Mock.state.tabs` already defaults to `inpane` in `app.js`.

Follow-up the same day, after the approval (no design change): `tools/shoot.mjs`
now takes screenshots with animations disabled, so a re-run reproduces the
curated PNGs (the Sign in tab's loading spinner changed them on every run);
the editor and the tray now show the same intent and priority for note 1; and
the four smaller deviations above were added to this spec.
