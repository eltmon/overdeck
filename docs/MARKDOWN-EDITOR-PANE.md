# Internal Markdown Editor Pane (PAN-3260, PAN-4583)

Markdown file chips in chat (e.g. a PRD chip on
`.pan/drafts/<issue>.md`) open in an internal, editable Stage tab by
default instead of always launching an external editor. Right-click still
offers the external editors, plus the internal option, and the choice
persists. This doc covers the four pieces that implement it.

## The `editor` pane type

The file explorer's code pane (`paneType: 'code'`, PAN-5187) is a separate
pane with its own door: it addresses files by explorer root and root-relative
path and reads and writes them through the `pan.explorer*` RPC methods, with
Monaco, autosave and conflict handling (see "Code pane, saves and conflicts"
in `docs/DASHBOARD-ARCHITECTURE.md`). The `editor` pane and its file-at-path
door below are unchanged.

`src/dashboard/frontend/src/lib/panesStore.ts` adds `'editor'` to `PaneType`
and an `editorFilePath?: string` field to `WorkspacePane` — the absolute
path of the file being edited. `src/dashboard/frontend/src/components/Stage/index.tsx`
dispatches `paneType: 'editor'` panes to
`src/dashboard/frontend/src/components/Stage/panes/EditorPane.tsx` from its
`renderPane` switch, and registers `editor: 'Editor'` in `PANE_LABELS`
(`Record<PaneType, string>`) and `editor: Pencil` in `PaneBar.tsx`'s
`PANE_ICONS` (`Record<PaneType, typeof Home>`) — both are exhaustive
records, so any new `PaneType` member must be added to both.

**`editor` is deliberately excluded from Stage's `ISSUE_SCOPED` self-heal
set** (`Stage/index.tsx`, the `useEffect` that drops `files`/`commits`/
`plan`/`docs` panes created without an `issueId`). An editor pane's
identity is its `editorFilePath`, not an issue — the reported case (the
Flywheel brief chip) opens from a *conversation* with no workspace/issue
context at all. Adding `'editor'` to `ISSUE_SCOPED` would silently close
every editor tab opened from a workspace-less surface on the next deck
load. `EditorPane.test.tsx`'s "editor pane survives the Stage self-heal
effect" test guards this by mounting the full `Stage` with a pre-seeded,
issueId-less editor pane and asserting it survives.

`EditorPane` renders Edit/Preview sub-tabs styled like `DocsPane`'s
`subTabs`/`subTab`/`subTabActive`/`subBody` classes. Preview reuses the
existing `MarkdownTab` component (which wraps `ChatMarkdown`) rather than
introducing a second markdown renderer — there is exactly one markdown
renderer in the app. Edit is a plain monospace `<textarea>`; there is no
syntax-highlighted editing surface and no new npm dependency.

## The file-at-path RPC door

Two RPC methods, defined in `packages/contracts/src/rpc.ts` and implemented
in `src/dashboard/server/services/file-at-path.ts` (wired into
`src/dashboard/server/ws-rpc.ts` next to `readWorkspaceFile`):

- **`pan.readFileAtPath`** (`WS_METHODS.readFileAtPath`) — `{ path }` →
  `{ text, lang, mtimeMs, totalLines, writable }`.
- **`pan.writeFileAtPath`** (`WS_METHODS.writeFileAtPath`) — `{ path, content,
  expectedMtimeMs? }` → `{ mtimeMs }`.

Unlike `readWorkspaceFile`, neither takes an `issueId` — this is what lets
the editor pane serve a repo-root file opened from a workspace-less
conversation. Both share one validation function
(`validateAndResolve(path, door)` in `file-at-path.ts`), and the containment
check depends on `door`:

- The path must be absolute and ≤4096 characters.
- The extension must be `.md`, `.mdx`, or `.markdown` — anything else
  rejects with `PanRpcError` code `UNSUPPORTED_FILE_TYPE`. The one
  exception is an xBRIEF plan (PAN-7058, below).
- The path is `realpath`'d (so a symlink that resolves outside the
  allowlist is caught, not just a lexical prefix check). For a **write**,
  the realpath must land inside a write root — a registered project root
  (`listProjectsSync()`, each `config.path`) or `OVERDECK_HOME` — otherwise
  `PATH_NOT_ALLOWED` ("Path is outside the allowed project roots"). For a
  **read**, the realpath may also land inside the operator's home
  directory (`os.homedir()`, realpath'd); outside both rejects with
  `PATH_NOT_ALLOWED` ("Path is outside your home directory and the
  registered project roots"), unless a person allowed the file or its folder
  (PAN-7858, below). `writable` is `true` exactly when the file is
  inside a write root, so `writeFileAtPath` will accept it (PAN-4583).
- It must already exist as a regular file, or the call rejects with
  `FILE_NOT_FOUND`. **Creating a file is not built for this editor yet**: writing to a
  path that doesn't exist fails the same way reading it would.

`readFileAtPath` additionally rejects files over 1 MiB with `FILE_TOO_LARGE`
and returns no text in that case — the door errors instead of truncating,
so the editor can never load (and later save back) a partial buffer.

`writeFileAtPath` implements optimistic concurrency via `expectedMtimeMs`:
if provided and it no longer matches the file's on-disk `mtimeMs`, the
write is rejected with `WRITE_CONFLICT` and nothing is written. Omitting
`expectedMtimeMs` (the pane's "Overwrite" action) skips the check.
`EditorPane` shows an inline banner on `WRITE_CONFLICT` with two actions:
**Reload from disk** (discards the draft, re-reads via `readFileAtPath`)
and **Overwrite** (resends `writeFileAtPath` without `expectedMtimeMs`).

`EditorPane` opens a `writable: false` file read-only (PAN-4583): the
textarea gets the `readonly` attribute and ignores change events, the Save
button is disabled, Ctrl/Cmd+S sends no write, and a note
(`data-testid="editor-pane-readonly-note"`) reads "Read only, outside of your
projects."

### Files outside of the home folder and the projects (PAN-7858)

`services/outside-files.ts` keeps the permissions of a person: a **yes** for one
file, in the memory of the server, bound to its real path and its identity on
the disk (`dev:ino:birthtime`); and an **allowed folder**, a row of
`outside_folders` in `overdeck.db`. An **access file** (`src/lib/access-files.ts`:
keys, password stores, `.env`, sign-in files) is refused in both cases.

A read outside both roots goes through `openOutsideFile`, which opens the file,
checks the permission against the open handle, and returns that handle. The
door reads from the handle, so a file that is swapped after the check is never
read. The file type and size rules above still apply, `writable` is `false`, and
`writeFileAtPath` never asks for a permission: it still refuses the path.

On `PATH_NOT_ALLOWED`, `EditorPane` and `XBriefFile` render `OutsideFileNotice`
(`components/explorer/outside/`), which asks `GET /api/explorer/outside` for the
state, and read again after the click.

### xBRIEF plans (PAN-7058)

The door also answers a `.json` file that is an xBRIEF document, under the
same roots and size limit. `recognize` (`packages/xbrief/model.mjs`) decides
from the **real** path and the content: a file named `*.xbrief.json` or
`*.vbrief.json`, or one whose top level has an `xBRIEFInfo` or `vBRIEFInfo`
header. The item status files under `.pan/continues/` share the name and are not
plans. Every other `.json` file rejects with `UNSUPPORTED_FILE_TYPE`, so the
door never returns a settings or credentials file, also not through a link
named like a plan. An invalid file with a plan's name is answered, because the
viewer shows its JSON with the reason.

`writeFileAtPath` replaces a plan only with a valid plan of the same version
(`INVALID_PLAN` otherwise) and only with `expectedMtimeMs`: there is no
Overwrite for a plan. It writes a temporary file and renames it over the plan.

`XBriefFile.tsx` (opened through `lib/xbriefFileStore.ts`, mounted by
`XBriefFileHost` in `main.tsx`) shows these plans over the window. A plan in an
explorer root opens in a code pane instead, see "Plan viewer" in
`docs/DASHBOARD-ARCHITECTURE.md`.

## Who can call this door

Nobody gives the PAN-7858 permission over `/ws/rpc`; only the person-only HTTP
routes do (`docs/DASHBOARD-AUTH.md`, "Files outside of the projects").

Every `/ws/rpc` caller — including this one — already holds admin-equivalent
access, so the PAN-4583 read widening (home root, not just the write roots)
grants no caller anything it didn't already have:

1. **Every `/ws/rpc` caller holds the `admin` scope.**
   `rejectUnauthorizedRpcUpgrade` (`src/dashboard/server/ws-rpc.ts`) and the
   upgrade handler call `authorizeDashboardUpgrade(headers, method)`
   (`src/dashboard/server/ws-auth.ts`), whose default `requiredScope` is
   `'admin'`. It checks the origin, then requires a credential (session
   cookie, internal token, or an `odk_` registry credential), then requires
   the scope. `docs/DASHBOARD-AUTH.md` lists `/ws/rpc` under `admin`.
2. **`admin` already grants a shell as the dashboard user.** `scopeSatisfies`
   (`src/lib/access-tokens.ts`) returns true for any required scope when
   `admin` is granted, and `/ws/terminal` needs only `operate`. So every
   `/ws/rpc` caller can already open a terminal pane and `cat` any file the
   dashboard user can read, which includes everything under `$HOME`.
3. **Callers by surface.** The local operator's browser (session cookie for
   loopback peers), the domain/Traefik-exposed dashboard (same credential
   requirement — `remote-request-gate.ts` and `ws-auth.ts` apply to remote
   peers too), paired devices (pairing always grants `['admin']`), and the
   desktop app (runs the same server, authenticates the same way) all reach
   `/ws/rpc` only with `admin`. A token without `admin` gets 403 at the
   upgrade.
4. **Shared Sessions viewers cannot reach `/ws/rpc`.** The share service
   (`services/share`, `docs/SHARED-SESSIONS.md`) is a Cloudflare Worker that
   relays WebRTC signaling only; no host-side transport in this repo routes
   a viewer message to any RPC handler. If a later Shared Sessions phase
   proxies RPCs over the DataChannel, `readFileAtPath` and `writeFileAtPath`
   must be excluded from the proxied set — a hazard for that future work,
   not a change made here.

## StageDeckContext — how a chip reaches its deck

`src/dashboard/frontend/src/components/Stage/StageDeckContext.tsx` is a
plain React context (`{ deckKey, openOrFocusEditorPane, openOrFocusAgentPane }`
or `null`), provided by `Stage` around everything it renders. It exists
because the Stage's own `StageApi`/`StageContext` are handed to pane
wrappers as props, not via context — a `MarkdownFileLink` chip can be
nested arbitrarily deep inside a pane's content (`AgentPane` →
`ConversationPanel` → `ChatMarkdown` → `MarkdownFileLink`), too deep to
prop-thread cleanly. `useStageDeck()` returns `null` outside a `Stage`
(popout conversation windows, the Flywheel page, issue-drawer transcripts,
the phone page). Those surfaces have nowhere to open an internal tab, so the
file opens over the page (next section).
`openOrFocusEditorPane(filePath, label, citeConversationName)` mirrors the
existing `openIssue`/`openOrFocusAgentPane` find-or-focus dedupe pattern: a
second call with the same `filePath` focuses the existing tab instead of
opening a duplicate. The third argument is PAN-4658's cite target — D4: a
non-null `citeConversationName` becomes (or replaces) the found-or-created
pane's target; `null` never clears an existing one. `openOrFocusAgentPane`
(D10) opens or focuses the agent tab for a conversation id — used by the
Preview citation toast's "Open conversation" action below.

## The editor over the page (PAN-7869)

Without a deck, a file link calls `useFileOverlayStore.open({ path, label,
citeConversationName })` (`lib/fileOverlayStore.ts`). `FileOverlayHost`,
mounted beside `App` in `main.tsx`, shows it in `FileOverlay.tsx`
(`components/open/`): a `Modal` around the same `EditorPane`, with a made-up
pane whose id is `FILE_OVERLAY_PANE_ID`. The conversation stays mounted under
it, so its scroll position and composer text do not change, and closing gives
focus back to the link: a menu item focuses its link before it acts. The
overlay is outside every `StageDeckProvider`: a file link in its Preview opens
in the overlay too, and relative links stay
plain text.

- **Pane windows** (`/popout/pane`) show one pane, so their deck's
  `openOrFocusEditorPane` opens the overlay in that window instead of sending
  the file to the dashboard.
- **Unsaved text.** The overlay reads `isPaneDirty(FILE_OVERLAY_PANE_ID)`.
  Closing asks first, closing the window asks through `beforeunload`, and
  `open` refuses another file with a message that names the unsaved one.
- **A file Overdeck cannot show.** `FileOpenProblem.tsx` is the one message
  for `EditorPane`, the overlay and pictures: the reason, the full path,
  **Open in `<editor>`** and **Copy path**. No program starts before that
  button is clicked. `FILE_NOT_FOUND` has no editor button. A target with a
  `problem` shows the message without reading the file; a picture that the
  lightbox cannot show and that has no place in the Stage uses it. A file
  outside the home folder and the projects has `OutsideFileNotice` instead,
  which asks and has the same two buttons.
- **Toasts.** `PageToaster`, which `main.tsx` mounts, is the only `Toaster`, so
  a save shows its message in every window. Do not mount a second one: each
  toast would show twice. On the phone it stands at the top, so it does not
  cover the composer. On a narrow screen it also goes to the top while a dialog
  is open.
- **The phone** starts no program on the computer. `lib/phonePage.ts`
  `isPhonePage()` answers from the address (`/m`) and the native shell, not
  from a React context, because the overlay is outside `MobileApp`. There the
  menus hold only the inside items and the copy items, and open without a
  request, and `usePreferredEditor()` answers null.
- **Back on the phone** closes the file. `open` pushes a history entry with
  the same address and a token in its state; `close` goes back when the
  current entry has that token. `FileOverlayHost` closes the file when
  `popstate` arrives on an entry without the token. With unsaved text it puts
  the entry back and asks first.

## Citing from the Preview (PAN-4658)

`WorkspacePane.citeConversationName?: string` (`panesStore.ts`) records which
conversation's composer an editor pane's Preview cites into — the
conversation whose file chip opened the file. A markdown chip reads its
origin via `useCitationTarget()` and passes it as `openOrFocusEditorPane`'s
third argument (see above); `MessagesTimeline` provides it through
`CitationTargetContext` (`lib/composerCitations.ts`), gated on
`citationsEnabled`, so a chip rendered outside a live composer carries no
target. `closeConversationPanes` clears `citeConversationName` from any
editor pane targeting an archived conversation (D13) — the pane itself
stays open.

`EditorPane` wraps its Preview's `MarkdownTab` in a second
`CitationTargetContext.Provider` keyed on `pane.citeConversationName`, so a
chip rendered *inside* the Preview (a file linking another file) resolves
its own origin, not the editor pane's. The pane also mounts a local
`EditorPreviewCite` component — rendering `CiteSelectionLayer` (`chat/citations/CiteSelectionToolbar.tsx`)
over the Preview's root — only when `activeTab === 'preview' &&
pane.citeConversationName && !dirty` (D3: no target, no Cite; D8: hidden
while the draft has unsaved changes, since the agent reads the file from
disk).

`CiteSelectionLayer` takes an optional `resolve: SelectionCitationResolver`
(`resolveSelectionCitation.ts`); the Preview passes
`fileSelectionResolver(path)`, which accepts any non-collapsed selection
whose both ends land inside the layer's root and returns
`{ source: { kind: 'file', path }, quotedText }` — unlike the default
`resolveMessageSelection`, it needs no `[data-cite-message-id]` wrapper,
since a whole Preview is one citable surface. Saving calls the layer's
`onSaved(citation)` callback, which shows a `toast.success('Citation
added', …)` with an **Open conversation** action wired to
`deck.openOrFocusAgentPane(conversationName, 'Agent')`. Without a deck the
conversation is already under the file, so the toast has no action.

A pending file citation highlights in the Preview via
`useFileCitationHighlight(ref, conversationName, path, text)`
(`chat/citations/citationHighlight.ts`), the file-citation twin of
`useCitationHighlight`: it registers under the CSS Custom Highlight API key
`${conversationName}:file:${path}` instead of a per-message key.

On send, a file citation serializes into its own block, one per path, after
any reply-notes block (`lib/citationFormat.ts`'s `fileCitationHeader` and
`formatCitationBlock`) — see `features/conversations.mdx`'s "Citing a
markdown file" for the exact block shape.

## Links in the Preview (PAN-5337)

A document-relative link in a Preview (`fort3d.md`, `../a.md`, `levels/`) is
classified by `classifyDocHref` (`lib/markdownDocLinks.ts`) and resolved
against the file's own folder — `resolveDocPath(docDirOf(docLocation.path),
href)` — never by letting the browser resolve it against the dashboard's own
URL, which is the bug this issue fixed. `MarkdownTab` carries the file's
`docLocation: { rootId, path }` into `ChatMarkdown`; the editor pane computes
its `docLocation` from its absolute `filePath` via `explorerLocationForPath`
(`components/explorer/rootForConversation.ts`), the same rules 4–5 that map a
conversation's cwd to an explorer root. **A file outside every registered
project gets no `docLocation`, so its relative links render inert** — the
Docs pane and the cockpit dig tabs pass none for the same reason.

A resolved file link renders as `MarkdownDocLink`
(`components/chat/MarkdownDocLink.tsx`) with no `href`. Clicking or pressing
Enter first asks the host's link navigator (`useDocLinkNavigator`,
`components/chat/docLinkNavigation.tsx`, PAN-6389). A code pane's Preview
supplies one that retargets the same tab to a Markdown target with no line
and records Back/Forward history (`components/explorer/code/preview-navigation.ts`,
`lib/docHistory.ts`). When there is no navigator, or it answers false
(another root, a line number, a non-Markdown target, an unsaved draft, or
another tab already showing the target), the link calls
`deck.openBeside({ rootId, path, line?, preview: true, view?, fragment? })`;
`view: 'preview'` is set for a Markdown target with no line. It falls back
to `openCodePane` when `openBeside` is absent, and renders inert when there
is neither a navigator nor a deck. A resolved folder link instead calls
`deck.openDock({ tab: 'files', reveal: { rootId, path } })`, retargeting the
dock first when it is scoped to a different root. Existence is checked via
`useDocLinkTarget` (`components/chat/docLinkTargets.ts`), which caches one
`listDir` per (root, folder) for 10 seconds, so a preview with many links to
the same folder sends one request, not one per link.

A `#heading` link scrolls the Preview to the heading with that slug —
`remarkHeadingSlugs` (`lib/remarkHeadingSlugs.ts`) stamps a GitHub-style
`data-heading-slug` on every heading when `docLocation` is set, and the click
handler finds it inside the closest `[data-testid="markdown-tab"]` and calls
`scrollIntoView`, never touching `location.hash`. `other.md#heading` opens
`other.md` in Preview and scrolls to that heading: `classifyDocHref` keeps
the fragment, the pane spec carries it as `explorerRevealSlug` with a fresh
`explorerRevealNonce`, and the code pane scrolls once per nonce through
`findHeadingBySlug`.

A link whose target is missing, or whose normalized path leaves the root,
renders the **not-found state**: a `<span data-doc-link-state="missing"|
"outside">` with muted, dashed-underline text, `aria-disabled="true"` and a
title naming the unresolved path — no `href`, no click handler.

## Front matter in the Preview (PAN-5427)

Before handing the body to `ChatMarkdown`, `MarkdownTab` splits off a leading
YAML front matter block with `splitFrontMatter`
(`src/dashboard/frontend/src/lib/frontMatter.ts`), a pure, import-free
function, and renders it as a `<dl data-testid="markdown-front-matter">`
above the content: keys in muted mono, values as plain text, `title` and
`description` first, then every other key in source order.

A body is only split when line 0 is a `---` fence, a later line is a closing
`---` fence, and at least one top-level key line (`key: value`) appears
between them. A fenced block with no key line — including an empty block or
`---\nSome prose\n---` — renders unchanged: no list, and `ChatMarkdown`
receives the original body, so a `---` anywhere outside this exact shape
still renders as an `<hr>`.

Values are returned as plain text, not full YAML: quoted scalars are
unquoted, `|`/`>` block scalars and list/map continuation lines become
dedented text, and column-0 `#` comment lines are dropped. MDX `import`/
`export` lines and JSX components are untouched.

Every `MarkdownTab` caller inherits this with no change of its own: the code
pane Preview, the diff window and dock Changes Preview, the editor pane
Preview, the Docs pane and the cockpit dig tabs.

## HTML in the Preview (PAN-5430)

A located preview (`docLocation` set) passes
`rehypePlugins = [rehypeRaw, [rehypeSanitize, DOC_PREVIEW_SANITIZE_SCHEMA]]`
to `ReactMarkdown`, so the file's raw HTML is parsed and then sanitised
before it renders; chat markdown (no `docLocation`) passes none, so raw
HTML in a chat message still prints as literal text.

The schema, `DOC_PREVIEW_SANITIZE_SCHEMA`
(`src/dashboard/frontend/src/lib/markdownDocSanitize.ts`), is rehype-sanitize's
`defaultSchema` plus three changes: `dataHeadingSlug` is allowed on
`h1`–`h6`, so `remarkHeadingSlugs`' heading property (PAN-5337) survives;
`protocols.href` is set to `undefined`, because `defaultSchema` would read
`src/a.ts:12` as protocol `src/a.ts:` and drop the href — `javascript:`/
`data:`/`vbscript:` hrefs are still blocked downstream by
`transformMarkdownUrl` and the `a` component's own guard, not by this
schema; and the `strip` list is extended with `style`, `iframe`, `noscript`,
`noembed`, `noframes`, `template`, `textarea`, `title`, `xmp`, `svg` and
`math`, so none of their text content leaks when the tag itself is unsafe.

`img` and `source` elements render through `MarkdownDocImage` and
`MarkdownDocSource` (`src/dashboard/frontend/src/components/chat/MarkdownDocAssets.tsx`),
which classify each URL with `resolveDocAsset`/`rewriteSrcSet`
(`src/dashboard/frontend/src/lib/markdownDocAssets.ts`): a document-relative
path that resolves inside the previewed root loads from
`explorerDownloadUrl(rootId, path, { inline: true })`, an `http(s)` URL is
kept unchanged, and anything else (empty, root-absolute, `data:`,
`javascript:`, or a path that leaves the root) is dropped. The download
route already serves SVG as a passive, sandboxed attachment that `<img>`
still displays. Images get the `inline max-w-full` classes because Tailwind
preflight makes `img` a block element by default, and `<div align="center">`
needs an inline image to center. `media` on `<picture>`'s `<source>` passes
through unchanged, so it follows the browser's own color scheme, as on
GitHub, not the dashboard theme.

Every `MarkdownTab` caller with a `docLocation` inherits this: the code pane
Preview, the editor pane Preview, and the diff window and dock Preview. The
Docs pane and the cockpit dig tabs pass no `docLocation`, so HTML in them
still shows as text.

## Large documents (PAN-6382)

`ChatMarkdown` accepts `variant?: 'chat' | 'document'` (default `'chat'`).
`MarkdownTab` and `PrdBody` (the Plan tab's PRD view and the `PrdViewer`
dialog) pass `variant="document"`. Chat text over 50,000 characters
(`LARGE_MESSAGE_CHARS`, PAN-1866) renders as plain text behind a "Large
message (N KB)" note instead of running the markdown parser and Shiki — a
document instead renders as markdown up to 500,000 characters
(`LARGE_DOCUMENT_CHARS`), and only above that shows "Large document (N KB)"
plain text with a "Show full document" button. Both guard sites — the
render short-circuit in `ChatMarkdownBody` and the conversation-reference
skip in `ChatMarkdownWithConversationRefs` — read the effective limit
through the module-private `largeTextLimit(variant)` helper, so a document
never skips conversation-reference resolution below its own, higher limit.

Every `MarkdownTab` caller inherits the document limit: the cockpit PRD/STATE
dig tabs, the code pane Preview, the editor pane Preview, the Docs pane, and
the diff window and dock Preview.

## The open-target preference and the fallback matrix

`src/dashboard/frontend/src/editorPreferences.ts` adds:

- `getMarkdownOpenTarget(): 'internal' | EditorId` — reads localStorage key
  **`overdeck:markdown-open-target`**, defaulting to `'internal'`.
- `setMarkdownOpenTarget(target)` — persists it.

This is a separate key from `overdeck:last-editor` (the existing
general "preferred external editor" preference used by non-markdown chips) — markdown defaults to
internal while everything else defaults to external, so the two
preferences must vary independently.

`MarkdownFileLink.tsx` routes a left click through `handleMarkdownClick`
only for markdown paths (`isMarkdownPath`, checking the `.md`/`.mdx`/
`.markdown` extensions via the existing `extensionOfPath`); non-markdown
chips always call the original `handleOpen()`. The fallback matrix:

| Chip type | Deck context | `overdeck:markdown-open-target` | Left click opens |
| --- | --- | --- | --- |
| markdown | present (Stage) | `'internal'` (default) | the internal editor pane |
| markdown | present (Stage) | a specific `EditorId` | that external editor |
| markdown | **absent** (popout, drawer) | `'internal'` | the internal editor over the page |
| markdown | absent | a specific `EditorId` | that external editor (deck context doesn't matter for an external target) |
| non-markdown | any | n/a | the external flow; an outside file opens in Overdeck |
| markdown | phone (`isPhonePage()`) | any; not read and not changed | the internal editor over the page |
| non-markdown | phone | n/a | the same first try (plan viewer, lightbox, outside file), else the overlay with the reason |

The internal editor asks for an outside Markdown file itself
(`OutsideFileNotice`), in a pane and over the page. For another type,
`useOutsideFileOpen` (PAN-7858) asks the server where the file is before the
external flow. An outside file opens as a code pane on its `outside:` root, or
through `OutsideFileHost` in a dialog without a deck. Any other file, and a
request that fails, goes on to the external flow. Where `ForeignFilesContext` is
true (a shared session of a guest, a conversation of a linked machine) the path
belongs to another computer, so the click only shows a toast.

Right-click on a markdown chip lists **Open in internal editor**, one
**Open in `<EDITORS label>`** entry per editor the server reports available
(`pan.getAvailableEditors`, fetched once and cached module-wide, same
pattern as the chip's Quickview syntax-highlighter cache), then one
**Open in browser** / **Open in `<Browser>`** entry per browser the server
detected (PAN-4762, see below), then the **Open containing folder**, then
the existing **Copy relative path** / **Copy full path** items. Choosing
any editor open action calls `setMarkdownOpenTarget` before opening, so the
choice survives a reload. Right-click on a non-markdown chip lists **Open
in `<editor>`** for the preferred editor, the same browser items, **Open
containing folder**, **Copy relative path** and **Copy full path**.

Every label and message names the external program (PAN-7869), never only
"editor". `lib/openInEditor.ts` holds what that needs: `availableEditors()`
(the cached list), `preferredEditorOf(available)` (the stored
`overdeck:last-editor` when installed, else the first installed editor, and
never the file manager), its hook `usePreferredEditor()`, and
`openInEditor(path, editor)`. An item passes the id of the editor in its
label, so label and program cannot differ. Without an installed editor there
is no such item. The Explorer menu of a plan and the JSON view of a plan
(`XBriefFile.tsx`) follow the same rule.

**Open containing folder** sends `shellOpenInEditor` with
`editor: 'file-manager'` and `reveal: true` for `filePath` (never
`targetPath`, which can carry a `:line:column` suffix). The server opens the
parent folder with the file selected: `open -R` on macOS,
`explorer /select,` on Windows, and the freedesktop
`org.freedesktop.FileManager1.ShowItems` D-Bus call on Linux, which falls
back to `xdg-open` on the parent folder when no file manager implements it.
It does not change the persisted markdown open target.

Browser items (PAN-4762) appear only for `html`, `htm`, `xhtml`, `svg`,
`pdf`, `png`, `jpg`, `jpeg`, `gif`, `webp`, `avif`, `md` and `txt` chips;
`.mdx`/`.markdown` chips get none. **Open in browser** sends
`pan.shellOpenInBrowser` with `browser: 'default-browser'`, which hands the
`file://` URL to `xdg-open` / `open` / `explorer`; for non-HTML types the OS
may pick a non-browser app for that type. One **Open in `<Browser>`** item
appears for each browser the server detected at startup (Google Chrome,
Chromium, Firefox, Brave, Microsoft Edge, Vivaldi): on Linux by command on
`PATH`, on macOS by `/Applications/<App>.app`; Windows offers only **Open
in browser**. The request uses `filePath`, never `targetPath`, and the
browser opens on the machine that runs the dashboard server. Browser items
do not change the persisted markdown open target.
