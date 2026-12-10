# Strategy for PAN-6387, PAN-6388, PAN-6389, PAN-6390 and PAN-6400

**Issues:** [PAN-6387](https://github.com/eltmon/overdeck/issues/6387) (pop out a tab into its own window), [PAN-6388](https://github.com/eltmon/overdeck/issues/6388) (browse wikis and OKF bundles like a site), [PAN-6389](https://github.com/eltmon/overdeck/issues/6389) (a Preview link opens in Edit), [PAN-6390](https://github.com/eltmon/overdeck/issues/6390) (the `/wiki` skill with a reading path), [PAN-6400](https://github.com/eltmon/overdeck/issues/6400) (artifacts and their diagrams in a wiki).
**PRDs:** [pan-6387.md](pan-6387.md), [pan-6388.md](pan-6388.md), [pan-6389.md](pan-6389.md), [pan-6390.md](pan-6390.md), [pan-6400.md](pan-6400.md), and for the follow-ups: [pan-6403.md](pan-6403.md) (the standalone viewer), [pan-6404.md](pan-6404.md) (pop out the remaining tab kinds), [pan-6405.md](pan-6405.md) (the Extract button).
**Written:** 2026-12-10 at base `fbd2dd5d1ad`. Every claim about existing code was checked at that commit.

The operator filed the first four issues together and added PAN-6400 the same day. They are one feature seen from five sides: read a set of linked Markdown pages like a website (6389, 6388), on a second monitor if you like (6387), have a skill that builds such a set with a reading order (6390), and give it pictures with known sources (6400). A sixth request made during planning, a standalone viewer (`npx @overdeck/okf <path>`), is filed as [PAN-6403](https://github.com/eltmon/overdeck/issues/6403); its PRD is [pan-6403.md](pan-6403.md), and it starts when PAN-6388 has merged (see Order).

## Glossary

- **Code pane** — the Stage tab that shows one file (`paneType: 'code'`), with Edit and Preview views.
- **Pane spec** — the `WorkspacePane` object for a tab, persisted in `localStorage` under `pan-panes:<deckKey>` (`src/dashboard/frontend/src/lib/panesStore.ts`).
- **Explorer root** — a folder the file explorer serves: `project:<key>`, `issue:<ID>` or `workspace:<id>` (`src/dashboard/server/services/explorer/roots.ts`).
- **Karpathy wiki** — a folder with `index.md` (catalog) and `log.md` (append-only log) at its root, pages usually under `wiki/`, sources under `raw/`, and a schema in `CLAUDE.md` or `AGENTS.md`.
- **OKF bundle** — a knowledge folder in Open Knowledge Format, found through `knowledge_repo` in `projects.yaml` or `bundle:` in the project's `.okf.yml` (`resolveKnowledgeBundleRoot`, `src/lib/memory/injection.ts`). Its `index.md` has `<!-- OKF:INDEX:BEGIN -->` markers.
- **Wiki root** — the folder that holds a wiki's `index.md` and `log.md`. Both kinds above have one.
- **Reading path** — `toc.md`: every page once, in reading order, grouped into parts.
- **Pop-out window** — a separate OS window that shows one tab and no other dashboard chrome.
- **TENET-10** — the Flywheel rule (`sync-sources/skills/pan-flywheel/SKILL.md`, "Do not auto-start pipeline-machinery refactors") that changes to the deacon, the Flywheel loop, conversation live-control, the merge or review routes, or the agents runtime go through a supervised handoff.

## What exists today (verified)

| Area | Fact | Where |
| --- | --- | --- |
| Markdown links | PAN-5337 already resolves relative links in a Preview: a classifier, a path resolver, heading slugs, a link component, an existence cache. A link opens its target through `deck.openBeside` in the Edit view. | `lib/markdownDocLinks.ts`, `lib/remarkHeadingSlugs.ts`, `components/chat/MarkdownDocLink.tsx`, `components/chat/docLinkTargets.ts` |
| Preview mode | A code pane keeps Edit/Preview in component state that resets on every file change. The pane spec cannot carry a view. | `components/explorer/code/CodePane.tsx` line 78 |
| Duplicate issue | [PAN-5340](https://github.com/eltmon/overdeck/issues/5340) is open and asks for the core of 6389. | — |
| Front matter | A Preview already splits YAML front matter off and shows it as a key/value list. | `lib/frontMatter.ts`, `MarkdownTab.tsx` |
| Pop-out windows | Four standalone routes exist (`/terminal/<session>`, `/popout/conversation/<id>`, `/popout/diff`, `/popout/flywheel-conversation`). All open with `window.open`, except terminals on desktop, which use an Electron bridge call. The desktop app allows a same-origin `window.open` as a new window. | `App.tsx` lines 128–158, `App/StandaloneRoutes.tsx`, `apps/desktop/src/window-security.ts` lines 63–82 |
| Tab menu | A non-conversation tab's right-click menu has Split right, Split down, Close tab, Close all tabs. No pop-out. | `components/Stage/PaneTabMenu.tsx` |
| Cross-window state | The panes store never reads another window's `localStorage` writes; the last writer wins. Unsaved code drafts live in memory per window. | `lib/panesStore.ts` lines 199–231 |
| OKF viewer | `/knowledge` embeds the external `@inkeep/open-knowledge` viewer (needs Node 24 and an install). `pan knowledge open` starts it. | `components/knowledge/KnowledgePage.tsx`, `src/cli/commands/knowledge.ts` |
| Bundle location | A bundle can live outside the project folder (this repo's is `../overdeck-knowledge`). The explorer cannot read outside a root. | `.okf.yml`, `services/explorer/paths.ts` |
| Skills | 127 bundled skills under `sync-sources/skills/`. The `okf` skill is vendored from `eltmon/okf`; CI fails an in-place edit. No wiki skill exists. No `toc.md` or footer generator exists anywhere in the repo. | `sync-sources/skills/`, `.github/workflows/okf-vendor-pin.yml` |
| Redaction | A secret redactor exists, capped at 64 KiB per call. | `src/lib/secret-redaction.ts` |
| Images and diagrams | A Markdown preview that knows its file already loads a relative image through the explorer download route. A click does nothing. A fenced `mermaid` block is shown as code; a Mermaid renderer exists only for `.mmd` files. | `components/chat/MarkdownDocAssets.tsx`, `components/explorer/viewers/mermaid/MermaidViewer.tsx` |
| Artifacts | An agent's claude.ai artifact tools return content as a tool result, so content passes through the model. The listing and metadata tools return no content. Nothing downloads an artifact straight to disk. | — |
| Limits | A plan over 25 files or 6 subsystems needs `plan.metadata.sizeJustification`. A new file may not pass 1,000 lines; an agent cannot raise a ceiling. `Stage/index.tsx` is 898 lines and `App.tsx` is 972. | `src/lib/xbrief/quality-lint.ts` line 38, `docs/codebase-health/A3-file-size-guard.md` |

## The shared pieces

Each shared piece has one builder. Every other issue consumes it through the contract written in the builder's PRD ("Interfaces this issue builds").

| Id | Piece | Built by | Used by |
| --- | --- | --- | --- |
| S1 | **The view lives in the pane spec.** `WorkspacePane.explorerView`, `explorerRevealSlug`; `CodePaneTarget.view` / `fragment`; `retargetCodePane`. | 6389 | 6387 (a pop-out shows the tab's view), 6388 ("Edit this page") |
| S2 | **The link navigator.** A React context (`DocLinkNavigatorProvider`) that lets the host of a Preview decide what a relative link does. | 6389 | 6388 (the wiki tab navigates in place), 6387 (a pop-out forwards opens to the dashboard) |
| S3 | **Per-tab history.** `lib/docHistory.ts`: Back and Forward stacks keyed by pane id. | 6389 | 6388 |
| S4 | **The wiki core.** `src/lib/wiki/`: find wiki roots, scan pages and links, parse `toc.md`, write and strip the navigation footer, lint. Plus the `pan wiki` verbs. | 6390 | 6388 (the server's wiki index RPC calls `scanWiki` and `findWikiRoots`) |
| S5 | **Pane windows.** `components/Stage/paneWindows/`: which panes can pop out, opening the window, the cross-window link, the `/popout/pane` route. | 6387 | 6388 (adds `wiki` to the poppable list) |
| S6 | **The wiki file format.** The on-disk contract below. | this document | 6390 writes it; 6388 reads it; 6400 adds the assets folder and manifest to it |
| S7 | **Diagrams in a preview.** A fenced `mermaid` block renders; a click on an image enlarges it. | 6400 | 6388 (the wiki tab renders pages through the same preview, so it inherits both) |
| S8 | **The viewer's data source.** `WikiSource` in `components/wiki/wikiSource.ts`: the wiki view reads its index, pages and search results through one interface. | 6388 | PAN-6403 (the standalone viewer supplies an HTTP-backed source) |

Why S4 is TypeScript in `src/lib` and not a script inside the skill: the dashboard server (6388) and the skill (6390) both need the same `toc.md` parser, link graph and footer rules. Two implementations would drift. A skill-bundled script cannot be imported by the server; a `src/lib` module can be called by both the server and a `pan wiki` verb that the skill runs. Bundled skill scripts are also not run by any test in this repo; `src/lib` code is.

### S6 — the wiki file format

- **Wiki root:** a folder that contains both `index.md` and `log.md`.
- **Kind:** `okf` when `index.md` contains the text `<!-- OKF:INDEX:BEGIN -->` or the folder is the project's resolved OKF bundle; otherwise `karpathy`.
- **Pages:** every `*.md` file under the root except: `index.md` and `log.md` at the root; `CLAUDE.md`, `AGENTS.md` and `README.md` at the root; the reading path file; anything under `raw/`; anything under a folder whose name starts with `.`; anything under `node_modules/`.
- **Home page:** `index.md`.
- **Reading path file:** `wiki/toc.md` when it exists, else `toc.md` at the root, else none.
- **Reading path grammar:**
  - A line that starts with `## ` starts a **part**; the rest of the line is its title.
  - An **entry** is a line that matches `^\s*(\d+)\.\s+\[(.+?)\]\(([^)\s#]+)\)(.*)$`: number, title, href, rest. The href is relative to the reading path file's folder. The rest, with a leading ` — `, ` – ` or ` - ` removed, is the entry's one-line description.
  - Non-empty lines between a part heading and its first entry are the part's **intro**.
  - Entries before the first part heading belong to a part with an empty title.
  - Every page is listed exactly once. Numbers run 1, 2, 3 … across parts.
- **Navigation footer:** the last block of every page listed in the reading path:
  ```
  <!-- NAV:BEGIN -->
  ---
  Previous: [Title](rel/path.md) | [Contents](rel/toc.md) | Next: [Title](rel/path.md)
  <!-- NAV:END -->
  ```
  The first page has no `Previous: … | ` segment; the last has no ` | Next: …` segment. One blank line stands before `<!-- NAV:BEGIN -->`; the file ends with one newline after `<!-- NAV:END -->`. Paths are relative to the page's folder. `pan wiki nav` generates it and nothing else edits it.
- **Front matter keys** (all optional): `title`, `type`, `area`, `tags` (a list), `updated` (`YYYY-MM-DD`), `sources` (a list of paths or URLs), `description`.
- **Citations:** a note line cites its source as `(src: <file>, <YYYY-MM-DD>)`. A page cites with a Markdown link into `raw/`.
- **Artifacts and diagrams (PAN-6400):** an immutable snapshot per artifact version under `raw/artifacts/<slug>@<version>/`; diagram files under `<assets>/diagrams/<slug>/`, where `<assets>` is `wiki/assets/` when the root has a `wiki/` folder, else `assets/`; the manifest `<assets>/diagrams.yaml`; observed live versions in `raw/artifacts/live.yaml`; a generated gallery page `wiki/diagrams.md`. A diagram is embedded as a Markdown image followed by the line `*Figure: <caption>. Source: [<title>](<url>), version <v>.*`. The exact formats are in [pan-6400.md](pan-6400.md).

## What each issue owns

| Issue | Owns | Does not own |
| --- | --- | --- |
| **6389** | The fix: a Preview link opens in Preview; `page.md#section`; in-place navigation with Back/Forward in a code pane; S1, S2, S3. Closes PAN-5340. | Anything wiki-specific. |
| **6390** | The `wiki` skill (`sync-sources/skills/wiki/`), the `pan wiki` verbs (`scan`, `nav`, `lint`, `ingest-conversations`), S4, the redaction test. | Rendering. The OKF-side reading path (an `eltmon/okf` change; see Follow-ups). |
| **6387** | S5; **Open in new window** in the tab menu and split header; the detached-tab placeholder; live cross-window sync; the Preview scroll hand-off. Covers code, editor, browser (streamed), docs, plan and commits tabs, and conversation tabs through the existing `/popout/conversation/<id>` route. | Home, issue and session-agent tabs; native desktop browser tabs (see Follow-ups). The conversation and Flywheel pop-out code. |
| **6400** | Artifact snapshots, deterministic diagram extraction (inline SVG, bar charts, Mermaid text), the manifest, the gallery, the staleness lint rules, the `pan wiki artifact` verbs, `/wiki ingest --artifacts` and `/wiki refresh`; S7. | okf-side support (`/okf convert`, `validate.py`): an `eltmon/okf` change. A direct download API for private artifacts: none exists. |
| **6388** | The `wiki` pane type; the `knowledge:<projectKey>` explorer root; the wiki RPCs; the sidebar (reading path), page header (front matter), Previous/Next, backlinks, search; **Browse as wiki** / **Browse in OKF** in the Files menu; the Knowledge card on Project home; registering `wiki` as poppable; S8. | The **Extract** button and `pan knowledge open --native` (see Follow-ups). The inkeep viewer stays as is. |

## Order

```
6389 ─────> 6387 ──┐
                   ├──> 6388
6390 ──┬──> 6400 ──┘
       └───────────┘
```

1. **Start PAN-6389 and PAN-6390 together.** They share no file. 6389 is frontend only (`src/dashboard/frontend`). 6390 is `sync-sources/skills/wiki`, `src/lib/wiki`, `src/cli/commands/wiki.ts` and docs.
2. **Start PAN-6387 when PAN-6389 has merged.** It reads `explorerView` (S1) and supplies a link navigator (S2). It edits `Stage/index.tsx`, which 6389 also touches.
3. **Start PAN-6400 when PAN-6390 has merged.** It extends `src/lib/wiki/`, `src/cli/commands/wiki.ts` and the `wiki` skill that 6390 creates. Its frontend change is two small edits in `components/chat/`; it can run at the same time as 6387.
4. **Start PAN-6388 when PAN-6387, PAN-6390 and PAN-6400 have merged.** It needs S1–S3 (6389), S4 (6390), S5 (6387) and S7 (6400). It is the integration issue, which is why it is last: its own text requires pop-out support (§5 of the issue) and the reading-path sidebar that 6390 defines, and its acceptance test checks that diagrams render in the wiki tab.

Do not run 6387 and 6388 at the same time: both add a pane-rendering branch and a menu entry in `components/Stage/`.

5. **Start PAN-6403 when PAN-6388 has merged.** It mounts 6388's `WikiView` with an HTTP-backed `WikiSource` (S8) on a server built from `src/lib/wiki/` (S4), and it adds one optional prop to `WikiView`. It also adds a doc host seam to the Markdown renderer (`components/chat/docHost.tsx`) that 6389, 6400 and 6388 must have finished editing first.
6. **Start PAN-6405 when PAN-6388 has merged.** It adds the Extract button to 6388's wiki tab and the helper `postNewConversation`. It may run at the same time as PAN-6403; both add one prop to `WikiView.tsx`, in different places, so the second to merge resolves a small conflict in that file and its test.
7. **Start PAN-6404 when PAN-6387, PAN-6388 and PAN-6405 have merged.** It extends 6387's pane-window route, channel and inbox, edits `poppable.ts` (which 6388 also edits), and imports 6405's `postNewConversation`. It shares no file with PAN-6403 and may run at the same time.

## TENET-10

**None of the five issues is pipeline machinery.** Checked against the rule's list:

- Deacon, Flywheel loop, merge or review routes, agents runtime: no file touched.
- Conversation live-control: not touched. PAN-6387 opens a conversation tab through the existing `/popout/conversation/<id>` URL and changes one menu label in `ConversationActionMenu.tsx`. It must not edit `ConversationPanel.tsx`, `StandaloneConversationPopoutRoute`, `FlywheelConversationPane.tsx` or `ConversationHeaderMenu.tsx`. Its PRD lists them as forbidden files.
- PAN-6390 reads Claude Code transcripts (`~/.claude/projects/*/*.jsonl`) read-only. It never writes, truncates or deletes one.
- PAN-6400 adds library code, CLI verbs, skill text and two preview components. Its skill steps tell an agent to start subagents; that is skill text, not a change to the agents runtime.

All five can go through `pan start`.

**PAN-6404 and PAN-6405 are not pipeline machinery.** PAN-6404 renders `SessionPanel` and `ConversationPanel` in a new window without editing them (its PRD lists them as forbidden files) and changes the desktop app's window handling. PAN-6405 sends one message to a conversation through the existing send door.

**PAN-6403 is not pipeline machinery either.** It adds a library module, a package, a frontend seam and a CLI flag. It does change the release path (`src/cli/commands/release.ts` gets a fourth manifest and `.github/workflows/release.yml` a guarded publish step); both changes are additive. Its first publish needs a one-time npm sign-in by the operator after the merge; until then the release workflow warns and skips that package.

## Decisions taken here

- **D-S1 — One PRD per issue, no new sibling issues for scope.** PAN-6387, PAN-6388 and PAN-6400 each project more than 25 files. Each PRD gives the text for `plan.metadata.sizeJustification` and arranges its work items in waves with disjoint files, so a foreman can run them in parallel.
- **D-S2 — The skill is named `wiki`, not `pan-wiki`.** The issue names the command `/wiki`, and a Claude Code skill is invoked by its directory name. `okf` is the precedent for a bundled skill without the `pan-` prefix.
- **D-S3 — A detached tab stays in the tab bar as a placeholder.** Its position is kept, a crashed pop-out cannot lose the tab, and two windows never edit the same file at once.
- **D-S4 — "Detached" is derived, never stored.** The pop-out window holds a Web Lock for its lifetime; the dashboard treats a tab as detached while that lock is held. No flag is written to the pane spec.
- **D-S5 — A bundle outside the project gets a read-only explorer root** (`knowledge:<projectKey>`), so the existing read, list, search, watch and image routes work on it unchanged.
- **D-S7 — Artifact content reaches disk by the cheapest route that works.** A local file first, a plain HTTP download second, a small-model subagent last; only the last costs plan usage, and it sits behind a cost checkpoint. Extraction is scripts; a model is used only to place diagrams and write alt text and captions.
- **D-S8 — Mermaid stays text.** A wiki page embeds a Mermaid diagram as a fenced block and the preview renders it, so no server-side renderer or browser is needed to produce a wiki.
- **D-S9 — The wiki view is built for reuse.** PAN-6388's `WikiView` takes a data source object and imports nothing from the Stage, so the standalone viewer ([PAN-6403](https://github.com/eltmon/overdeck/issues/6403)) can mount it with its own source.
- **D-S6 — No private wiki content in these documents.** The repository is public. Fixtures in the PRDs are synthetic. The EdsResearch wiki named in the issues is not on the planning machine and was not read.

## Follow-ups (filed 2026-12-10)

| Issue | What | Why it is separate |
| --- | --- | --- |
| [PAN-6403](https://github.com/eltmon/overdeck/issues/6403) | A standalone viewer: `npx @overdeck/okf <path>` starts a local read-only server and shows only the wiki view. Also the home of `pan knowledge open --native`, which PAN-6388 asked for. | It needs a new published package, a second frontend entry and a search that works without git. It depends on PAN-6388 (S8) and PAN-6390 (S4). PRD: [pan-6403.md](pan-6403.md). |
| [PAN-6404](https://github.com/eltmon/overdeck/issues/6404) | Pop out Home, issue and pipeline agent tabs; Browser tabs in the desktop app (streamed in the pane window); desktop child windows follow a restart; the code editor's cursor and scroll travel. | Home and issue tabs render through props only the Command Deck page computes, and the desktop parts change the Electron main process. PRD: [pan-6404.md](pan-6404.md). |
| [PAN-6405](https://github.com/eltmon/overdeck/issues/6405) | An **Extract** button in the wiki tab that runs `/okf extract` for the current page, in the conversation beside the tab or a new one opened beside it. | It starts an agent run from a viewer. PRD: [pan-6405.md](pan-6405.md). |
| [eltmon/okf#13](https://github.com/eltmon/okf/issues/13) | The okf skill learns the reading path (`toc.md`) and the diagram asset convention. | The okf skill is vendored; it changes in `eltmon/okf` and is re-vendored by tag. PAN-6390 and PAN-6400 ship bridges that need no okf change. |
| [PAN-5340](https://github.com/eltmon/overdeck/issues/5340) | Close it when PAN-6389 merges. | Same request as the core of PAN-6389. |
