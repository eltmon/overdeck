# PAN-6300 browser UAT (2026-12-07)

Isolated Playwright profile (fresh `userDataDir` under this session's scratchpad,
`playwright-core` from this workspace's own `node_modules`, headless chromium)
against this workspace's own dev dashboard, `https://feature-pan-6300.overdeck.localhost`
(never the host's `overdeck.localhost` or port 3011). Script: `uat.mjs`, run with
`node .pan/uat/PAN-6300/uat.mjs` from the workspace root.

| AC | Result | Evidence |
| --- | --- | --- |
| ac1: an off row stays among its neighbors, muted, and the outcome line names the skill | pass: `code-review` (2nd of 6 native rows, between `acestep` and `elevenlabs`) renders muted name/description after its switch turns off; outcome line reads "Saved code-review as off on uat-pan6300. This conversation must restart to unload it; Restart and load resumes it with its history." | `01-skill-off-row.png` |
| ac2: README records the route, URL and isolated profile | this file | — |

**The skill set and the POST answer are fixtures.** `GET /api/conversations/uat-pan6300/skills`
and the POST were intercepted with `page.route`, so this screenshot does not exercise the
server's `resolveEffectiveSkills` sort — that is covered by
`src/lib/skill-overrides/__tests__/effective-skills.test.ts` (item `server-id-sort`). What it
does exercise live is the frontend: `SkillsPanel.tsx`'s `rowOff` class and the
`skillOutcomeSentence` wiring for this conversation target (`agentSkillSavedSentence` only
runs for an issue target, which this script does not exercise), against the real built-dev
bundle, not the component tests' jsdom stand-ins.

## Routes tried, in the plan's order

1. **The workspace stack with a real Claude Code conversation.** Rejected: this fresh
   workspace's dashboard container does not mount `${HOME}/.claude` (by design — see
   `.devcontainer/docker-compose.devcontainer.yml`'s comment on why `${HOME}/.overdeck` is never
   mounted into workspace containers), so it starts with no real conversations
   (`GET /api/conversations` answers `[]`) and no credentials to start one. Not worth wiring
   test credentials into a container for a screenshot.
2. **`startIsolatedDashboard`** (`tests/fixtures/isolated-dashboard.ts`) **with a conversation
   started in it.** Not attempted: starting a real Claude Code session needs working
   credentials and leaves a process to clean up, for the same payoff as option 3 below, which
   was already working.
3. **`page.route` on the workspace's own dashboard, used.** Below.

## What was used, and why it isn't quite the plan's literal option 3

This fresh workspace stack has zero real conversations, so there is no conversation row to
right-click for "Skills…" (`ConversationActionMenu.tsx`). Instead of inventing a fake row in
every list endpoint the Command Deck reads, the script opens the panel directly through its
Zustand store module:

```js
const mod = await import('/src/components/skills/sessionSkills.ts');
mod.useSkillsPanelStore.getState().open({ kind: 'conversation', name: 'uat-pan6300', label: 'uat-pan6300' });
```

This works because `SkillsPanelHost` is mounted once at the app root in `main.tsx` regardless
of route (`sessionSkills.ts`'s own module comment), and because this stack runs the dev Vite
server, which serves `/src/...` as real ES modules — so this imports the actual built-from-source
module, not a stand-in, and reuses the same store instance the mounted `SkillsPanelHost` reads
(Vite's module graph caches by resolved file, so there is exactly one `sessionSkills.ts` module
in the page). From there, `GET`/`POST /api/conversations/uat-pan6300/skills` were the only
mocked routes; everything else is the dashboard's real boot.

## Environment setup this workspace needed

The workspace's `frontend` container was failing to boot Vite (`Cannot find module
'@tailwindcss/typography'`) because its `src/dashboard/frontend/node_modules` symlinks had gone
dangling — a `bun install` on the **host** at the start of this session's work (to fix the same
symptom after the devcontainer's own init had run) flips the dangling direction: host-good /
container-broken, or container-good / host-broken, because only the root `node_modules` is a
named Docker volume; the frontend one sits on the bind-mounted source tree and is shared.

Fixed for this screenshot with, inside the container only:

```bash
docker exec overdeck-feature-pan-6300-frontend-1 sh -lc "cd /workspaces/overdeck && bun install"
docker compose -f .devcontainer/docker-compose.devcontainer.yml restart frontend
```

A host `bun install` after this (needed before this item's commit lands, to restore the host's
own `npm run typecheck`/`vitest` runs) will dangle the container's links again. Whoever next
needs this workspace's dev stack for a screenshot should re-run the container `bun install`
above first.
