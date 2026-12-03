# Resources page — approved layout spec (PAN-5857)

Status: approved by the operator on 2026-12-02

Linked-machines decision: local page plus the "Other linked machines" strip (no machine switcher).

This is the layout the Resources page (`/resources`, `MachineRoom.tsx`) moves to. It is written for the four feature issues that change the page: [#5840](https://github.com/eltmon/overdeck/issues/5840), [#5845](https://github.com/eltmon/overdeck/issues/5845), [#5846](https://github.com/eltmon/overdeck/issues/5846) and [#5847](https://github.com/eltmon/overdeck/issues/5847), under the epic [#5848](https://github.com/eltmon/overdeck/issues/5848). Each issue builds its own section against this spec and the clickable mockup, so the page stays one design. Nothing here is production code.

## How to open the mockup

- **Preview used for the approval:** `/home/eltmon/Projects/overdeck/workspaces/feature-pan-5857/.tmp/design/resources-page/index.html` (a copy of this folder; it goes away with the workspace).
- **Durable copy:** `docs/design/resources-page/index.html` in this repo. It opens from `file://` with no server and no network.
- **State in the URL hash:** `#fixture=many-panes|disk-full|empty&theme=light|dark&prov=1|0&machines=strip|switcher`. The dashed "Mockup controls" bar at the top sets the same values; it is not part of the proposed page.
- **Screenshots:** `docs/design/resources-page/screenshots/`. They are regenerated, with every check, by `node docs/design/resources-page/tools/shoot.mjs`. `node docs/design/resources-page/tools/smoke.mjs [--section <slot>]` is the quick check.
- **Sample markers:** a value with a dotted underline is sample data, not measured on this host. "Sample markers: Off" hides the underline.

### Fixtures

| Fixture | What it is |
|---|---|
| `many-panes` | The live `GET /api/resources` payload of 2026-12-02 22:55 UTC: 111 agent rows, 57 of them Herdr panes with no Overdeck metadata. It adds the overlay below: 2 Fly Machines and 1 Sprite, PAN-5834 mid-merge, a failed Docker collector, and 2 linked machines. |
| `disk-full` | The same capture without the 57 unmanaged panes (54 rows), disk 98% full, no paid resources. |
| `empty` | A fresh install. Every value is sample. |

**111 rows vs 97 panes.** The operator saw 97 panes on 2026-12-02. This capture, taken the same day, has 111 rows. It is the same failure ([#5842](https://github.com/eltmon/overdeck/issues/5842): restored Herdr panes counted as agents), so the mockup keeps the 111-row capture as the "many panes" case.

## Section order

The page reads top to bottom in the order the operator acts. The page title "Resources" is the only `.display-xl`. Under it, a dot-metadata line names the machine, the update time and the 3-second refresh.

1. **Needs attention**
2. **What you're paying for**
3. **Capacity** (vitals, spawn gate, history chart)
4. **Held by issue** (issue rows, then Conversations, Finished, Terminal panes with no agent)
5. **Disk breakdown and reclaim**
6. **System**
7. **Other linked machines**

Each section head is an eyebrow kicker, a 15 px weight-600 title, and an optional one-line summary in muted text.

### 1. Needs attention

- Lists only what is wrong, most severe first. Each entry is one row: a 2 px rail (red or amber), one sentence, one detail line and one button.
- The entry kinds are:
  - disk at 85% or more (amber) or 95% or more (red);
  - a collector that cannot read (red);
  - a runaway host process, peak CPU 90% or more with no agent owner (red);
  - memory under the 10 GiB reserve (amber);
  - spawn gate not open (amber);
  - an idle paid machine, a running Fly Machine whose owner issue has no live agent (amber);
  - terminal panes with no agent (amber).
- When nothing is wrong the section is one line: an emerald dot and "Nothing needs attention".
- Each button runs the target action: it opens the same confirmation as the matching button in its own section. While the Docker collector fails, the disk entry does not offer a Docker prune; its numbers are a stale last read.

### 2. What you're paying for

- One row per Fly Machine and Sprite this host started: provider, name and id, state, size, region, started, owner (issue or conversation), $/h and month to date. A total line follows.
- A running machine whose owner has no live agent reads "Running · no live agent".
- Money is the only cyan in the band, in tabular numerals. Owner links are neutral.
- Fly prices: shared-cpu-2x with 2 GB at $13.39/month (from #5840), $/h = monthly ÷ 730.
- **The whole section is absent** (no heading, no empty band) when the host has no paid resources.

### 3. Capacity

- **Five vitals in one hairline-ruled strip:**
  - **CPU:** percent and 1-minute load.
  - **Memory:** used of total, available against the reserve, swap.
  - **Disk:** percent used, colored by the D-8 thresholds; free of total, with the root reserve named; the largest single item in a tooltip.
  - **Docker:** running of total containers, stacks and images.
  - **Spawn gate:** leads with "N more agents", then the gate state and "This host can start N more agents …".
- A collector that cannot read shows **unavailable**, never 0.
- **Forecast line** under the strip: "Disk full in about X days at the current rate (Y a day)". Beyond 90 days it reads "Disk is filling slowly: more than 3 months left".
- **History chart.** Inline SVG with two stacked panels sharing one UTC time axis: a percent panel (CPU %, memory used, swap, disk used) and a counts panel (running agents, Docker containers) that appears only when a count series is on.
  - The legend buttons toggle series; CPU and memory are on by default.
  - 1h / 24h / 7d set the time domain.
  - Hover draws a vertical rule and a readout of every visible series.
  - A shaded band labels any gap ("No data: the dashboard restarted at 19:20").
  - Annotation markers are numbered in their own lane above the plot. Markers that fall in a gap draw dashed and say "from the process log; no samples then".
  - Clicking a marker or its list entry scrolls to and flashes the row it names in Held by issue or System. The list shows 3 entries, then "Show all N".
  - A "Show as a table" view lists the last 12 points.

### 4. Held by issue

- **One row per issue that holds anything:** live agents, terminal panes in its workspace, a Docker stack, a workspace on disk, a Fly Machine.
  - Columns: select checkbox; issue id (opens the issue) and title; agents by role ("plan · working", "work, review finished", never a Herdr pane id); panes; stack (running of total); workspace size; Fly Machine; RAM; $/h.
  - Sorted by RAM; 10 rows show, then "Show all N". A merging issue carries a quiet "merging" badge.
- **Row RAM counts live agents and panes only.** Finished sessions are counted once, in the Finished group, and the issue row says how much they hold ("781 MB under Finished"). Every agent is counted once on the page.
- **Actions.** "Release everything" is on every row. The chevron opens a detail row with live agents (Stop, Open issue), the Docker stack (Stop stack, Tear down stack) and the workspace path.
- **Three groups** follow the issue rows, each with a `.list-group-bar` header, a count and a one-line summary:
  - **Conversations** (open by default): live agents with no issue. Rows lead with the conversation name, then cwd, state, model, RAM and last activity.
  - **Finished** (collapsed): every finished session; header action "Release all finished".
  - **Terminal panes with no agent** (collapsed): labeled by cwd, with the pane id secondary. The header action "Close all panes with no agent" leaves out, and names, the panes still running a command.
  - A group with no rows is left out.
- **Long groups** show 10 rows, then "Show all N".
- **Bulk bar.** Checking any row raises a bar fixed to the bottom of the viewport, with the count, Clear, and one bulk action that lists every selected target.

### 5. Disk breakdown and reclaim

- **Summary line on top:** "Reclaimable now: X of Y used", plus how much the measured entries cover.
- **A ranked list:** label, path, a neutral size bar, bytes, newest change, and the entry's reclaim button.
  - "Everything else on /" is ranked too: the space the breakdown does not cover (607 GB in `many-panes`).
  - Workspaces of open issues have no reclaim action, so they fold into one ranked row that expands.
  - Workspaces of closed issues carry a "closed issue" tag; the merging issue's workspace carries "merging".
  - While the Docker collector fails, Docker rows carry "last read hh:mm".
- **Protected entries** (harness transcripts, the restic cache, `.pan/`) show a lock and "Protected", with the reason in a tooltip. They never get a button, even when they are the largest entry.
- **Other entries** with no reclaim action say "no reclaim action".

### 6. System

- **Core services:** dashboard (status, CPU, memory, event-loop p99, marked slow above 200 ms, uptime, Node version), Deacon (last patrol tick age, pid, last error), support fleet (members).
- **Host processes with no agent owner:** CPU, memory, peak, process count, started, Kill and Kill tree. A runaway (peak CPU 90% or more) shows its CPU in red. Processes an agent owns are counted with that agent, and the summary says how many.

### 7. Other linked machines

- One compact row per linked machine: name with an online/offline dot, OS, last seen, and "Open its Resources page" (disabled while offline).
- A note says each machine acts only on itself.
- The section is absent when there are no linked machines. See "Linked machines" below for the decision.

## Action catalog

Every action is a button with `data-action="<id>"`. It opens a confirmation step:

- a modal with the title, the exact targets, and "What happens";
- Cancel, which takes focus;
- the named action.

A refusal state replaces the action with its reason. Two ids navigate instead, with no confirmation. Targets and impact are always filled from the data, never placeholder text. Dialog targets lead with what the operator recognizes ("PAN-5857 plan agent", a conversation name, a path) and put the Herdr pane id last, in parentheses.

| id | Section | Label | Confirmation content |
|---|---|---|---|
| `agent-stop` | Held by issue (detail row), Conversations | Stop | the agent or conversation, its state, model and workspace; "Workspace and branch are kept (same as pan kill)"; RAM freed |
| `agent-release` | Finished row | Release session | the session (issue and role, or conversation name), when it finished; RAM freed; "The transcript is kept" |
| `agent-open-conversation` | Conversations and Finished rows | Open conversation | navigation, no confirmation: toast "Navigates to /conv/<id>" |
| `agent-open-issue` | issue id link, detail row, Finished rows | Open issue | navigation, no confirmation: toast "Navigates to /issues/<id>" |
| `finished-release-all` | Finished group header | Release all finished | every finished session listed; total RAM freed |
| `pane-close` | Terminal pane row | Close pane | the cwd and pane id; "The shell has no child processes" (or, for a busy pane, the number of processes the close ends); RAM freed |
| `panes-close-all-idle` | Terminal panes group header | Close all panes with no agent | every idle pane listed (scrolls); panes still running a command are left out and named |
| `process-kill` | System, host process row | Kill | pid, command and cwd; "SIGTERM now, SIGKILL offered after 10 s"; how many child processes may keep running |
| `process-kill-tree` | System, host process row | Kill tree | every pid in the tree, root first; total CPU and RAM freed; "SIGTERM now, SIGKILL offered after 10 s" |
| `issue-release-all` | Held by issue row | Release everything | the live agents, finished sessions, stack, panes and Fly Machine; RAM freed (and how much from finished sessions); disk freed (0 B: the workspace stays, remove it from Disk); $/h freed. **Refusal** for a merging issue: "Refused: a merge run is in progress for PAN-5834 (#5834)" |
| `bulk-action` | bulk bar | Stop, release or close selected | every selected target with its verb; a count per verb |
| `fly-stop` | Paying | Stop | machine id, size, region and owner; $/h saved; "The machine and its volume are kept" |
| `fly-destroy` | Paying | Destroy | machine id, size, region and owner; "The machine and its volume are deleted"; $/h saved; "This cannot be undone" |
| `sprite-stop` | Paying | Stop | sprite id, size, region and owner; $/h saved. **Refusal** when already stopped: "Already stopped. Nothing to stop." |
| `sprite-destroy` | Paying | Destroy | sprite id; "The sprite and its disk are deleted"; $/h and storage saved |
| `stack-stop` | Held by issue (detail row) | Stop stack | every running container; "volumes and images are kept". Refusal for a merging issue |
| `stack-teardown` | Held by issue (detail row) | Tear down stack | every container and the stack's volume; as in today's `TeardownModal`, the operator types the compose project name. Refusal for a merging issue |
| `reclaim-docker-volumes` | Disk | Prune anonymous volumes | `docker volume prune` (anonymous only); count and bytes freed |
| `reclaim-docker-images` | Disk | Prune unused images | `docker image prune -a` (unused only); count and bytes freed |
| `reclaim-docker-build-cache` | Disk | Prune build cache | `docker builder prune -a` (all unused build cache: the dangling-only form frees almost nothing); entries and bytes freed |
| `reclaim-workspace` | Disk, workspace row | Remove workspace (moved to [#5921](https://github.com/eltmon/overdeck/issues/5921), split out of #5846) | path; bytes freed; "This is normal workspace removal, not deep-wipe: the branch, the PR and the issue are kept"; whether the issue is closed. **Refusal** for the merging issue: "Refused: a merge run is in progress for PAN-5834 (#5834)" |
| `reclaim-venv` | Disk, `.venv` row | Delete .venv | Offered for merged or closed issues only (#5846 D9). path; bytes freed; "The next run that needs it recreates the .venv" |
| `reclaim-cache-npm` | Disk | Clean npm cache | `npm cache clean --force` and the path; bytes freed |
| `reclaim-cache-bun` | Disk | Clean bun cache | `bun pm cache rm` and the path; bytes freed |
| `reclaim-cache-uv` | Disk | Clean uv cache | `uv cache clean` and the path; bytes freed |
| `attention-disk` | Needs attention | Free <bytes> | the largest reclaimable entry's own confirmation (the matching Disk button) |
| `attention-collector` | Needs attention | Open collector logs | toast "Opens collector logs" |
| `attention-runaway` | Needs attention | Kill process tree | the `process-kill-tree` confirmation for that process |
| `attention-memory` | Needs attention | Release finished sessions | the `finished-release-all` confirmation |
| `attention-spawn` | Needs attention | Show why | toast "Opens the spawn gate details" |
| `attention-idle-machine` | Needs attention | Stop machine | the `fly-stop` confirmation for that machine |
| `attention-panes` | Needs attention | Close N idle panes | the `panes-close-all-idle` confirmation |

No element on the page mentions deep-wipe except that one sentence in the `reclaim-workspace` confirmation. The page has no deep-wipe entry point.

## Proposed payload additions

The mockup renders the live payload (`GET /api/resources`, and `GET /api/resources/history/24h` as `payload.history`) plus an overlay. The overlay is the contract the feature issues implement. In the fixtures each overlay value is `{ value, source: "measured" | "sample", note? }`; production carries the plain values.

| Overlay key | Shape | Delivered by |
|---|---|---|
| `disk` | `usedBytes`, `freeBytes`, `totalBytes`, `usedPercent` (df's `Use%`), `growthBytesPerDay` | [#5839](https://github.com/eltmon/overdeck/issues/5839) (disk is never wired today) |
| `docker` | `images` {total, active, sizeBytes, reclaimableBytes, danglingCount}, `containers` {total, running}, `volumes` {total, sizeBytes, reclaimableBytes, anonymousUnused, namedUnused}, `buildCache` {sizeBytes, reclaimableBytes, entries}, `containersByStack[]`, `lastKnown` | [#5839](https://github.com/eltmon/overdeck/issues/5839) (the Docker collector is never started) |
| `collectors` | per collector (`disk`, `docker`, `processes`, `fly`): `ok`, `error?` | [#5839](https://github.com/eltmon/overdeck/issues/5839) |
| `paid` | `machines[]` and `sprites[]`: provider, id, name, state, size, memoryMb, region, createdAt, owner {kind, id}, usdPerHour, usdMonthToDate; `priceSource` | [#5840](https://github.com/eltmon/overdeck/issues/5840) (display), [#5841](https://github.com/eltmon/overdeck/issues/5841) (Fly cost tracking), [#5838](https://github.com/eltmon/overdeck/issues/5838) (Sprites) |
| `issues` | `issueId`, `title`, `state`, `mergeRunning`, `workspacePath`, `workspaceBytes`, `venvBytes`, `stack` {project, running, total, containers[]}, `flyMachineId` | [#5840](https://github.com/eltmon/overdeck/issues/5840) (per-issue rows), [#5846](https://github.com/eltmon/overdeck/issues/5846) (workspace and .venv sizes), [#5845](https://github.com/eltmon/overdeck/issues/5845) (`mergeRunning` for the refusal) |
| `diskBreakdown` | `kind`, `label`, `path`, `bytes`, `newestChange`, `closedIssue`, `protected`, `actionId`, `issueId?`, `count?` | [#5846](https://github.com/eltmon/overdeck/issues/5846) |
| `linkedMachines` | `id`, `name`, `os`, `online`, `lastSeen`, `dashboardUrl` (from `GET /api/fleet/machines`) | [#5848](https://github.com/eltmon/overdeck/issues/5848) |
| `history7d` | hourly `cpu`, `memUsedPercent`, `swapUsedPercent`, `diskUsedBytes`, `runningAgents`, `dockerContainers`, `annotations` | [#5847](https://github.com/eltmon/overdeck/issues/5847) |
| `history24h` | the same extra series at 5-minute resolution, and annotations whose target is a row on the page | [#5847](https://github.com/eltmon/overdeck/issues/5847) |
| `agentStats` | per agent id: `memoryBytes`, `cpuPercent`, `processCount` (0 for every agent today), plus a conversation name | [#5843](https://github.com/eltmon/overdeck/issues/5843) |
| `unownedProcesses` | host process groups with no agent owner: id, label, cwd, pids, cpu, memory, peaks, startedAt | [#5843](https://github.com/eltmon/overdeck/issues/5843) (collection), [#5845](https://github.com/eltmon/overdeck/issues/5845) (kill actions) |

The last three keys go beyond the WI-1 list. The capture has no per-agent stats, no conversation names and no unowned processes, and the history and System sections need them. All their values are sample.

## Thresholds and assumptions

- **Disk:** amber at 85% used, red at 95% ([#5922](https://github.com/eltmon/overdeck/issues/5922), split out of #5846). Percent is df's `Use%`: used ÷ (used + available), with root-reserved blocks left out.
- **Memory:** amber when available memory is below 10 GiB (`resources.governor_soft_reserve_gb: 10`).
- **Spawn estimate:** N = floor((available memory − 10 GiB) ÷ 1.5 GiB). The 1.5 GiB per agent is a mockup assumption; #5843's real per-agent numbers should replace it.
- **Leftover pane:** a Herdr pane with no Overdeck metadata (`harness: "unknown"`).
- **Idle paid machine:** a running Fly Machine whose owner issue has no live agent (working, idle or blocked).
- **Runaway process:** a host process group with no agent owner and peak CPU of 90% or more.
- **Slow dashboard:** event-loop p99 above 200 ms.
- **Units:** decimal (kB, MB, GB, TB), as docker and `df -H` print them. Times are UTC. "Ago" is relative to the capture time.

## Linked machines

**Recommendation: keep this page local, with an "Other linked machines" strip** (section 7 as drawn). Each row links to that machine's own Resources page. There is no machine switcher.

- Overdeck Anywhere forwards only conversation routes to a linked machine (`/api/conversations/@<machine>/<name>`, docs/ANYWHERE-ARCHITECTURE.md). There is no proxied `/api/resources`.
- A switcher would need a new remote read of another machine's resources. To be useful it would also need machine-level actions forwarded over the link (kill process trees, prune Docker, stop Fly Machines): a new remote-control surface for the most destructive actions Overdeck has.
- The strip needs neither, because each machine's own page acts only on that machine.

**Alternative (Mockup controls → Linked machines: Switcher):** section 7 hides and a read-only machine switcher sits in the page header, with the banner "Viewing <machine> — read-only; actions run only on the machine you are on". Every action button is disabled while another machine is selected. In the mockup the data under the banner stays this machine's; it only shows the control.

**Decided 2026-12-02: local page plus strip.** The switcher stays in the mockup only as the compared alternative; no remote resources read or forwarded actions are built.

## Conformance with pan-style-guide (Broadsheet)

The mockup uses the real tokens, copied verbatim from `src/dashboard/frontend/src/index.css` into `tokens.css`, and Geist and Geist Mono embedded from `src/dashboard/frontend/public/fonts/`. Deltas and decisions the implementing issues should carry over:

- **No corner wash.** The page background is flat `--background`. Over the dashboard's `--wash` gradient, muted text measured 3.85–3.9:1 (light), under 4.5:1. The same problem exists in the dashboard today.
- **No `--faint-foreground` for text.** It measured 2.4:1 (light) and 3.8:1 (dark). Data-bearing quiet values ("none", "$0", "unavailable", "not measured") use `--muted-foreground`.
- **One colored signal per row:**
  - Money is cyan only.
  - Issue rows show agent state as text, because $/h may be cyan.
  - Links on colored rows are neutral.
  - The red outline is reserved for irreversible deletion (Destroy, Tear down stack). Stop, Kill, Release and Close are neutral; their confirmations carry the red.
- **Two chart panels instead of a right-hand axis:** a dual-axis chart makes two scales read as one.
- **CPU is `--info`** (machine activity). The other series are neutral inks told apart by dash pattern and direct end labels.
- **Eyebrow kickers above section titles** follow the PRD, although impeccable's craft floor discourages them.
- **"Prune dangling images" is labeled "Prune unused images".** The host had 0 dangling images and 5.8 GB of unused ones.
- **The confirmation modal is plain JS modeled on `components/shared/Modal.tsx`:** `--surface-overlay` panel, `--overlay-scrim`, focus trap, Escape, focus returned to the opener. Production uses `Modal` itself.
- **Touch targets at 480 px and below:** 36 px buttons, 20 px checkboxes.

The design critique, every finding and its disposition, is in `notes/critique.md`. The shape brief is in `notes/shape-brief.md`.

## Which issue owns which section

| Section | Owner | Notes |
|---|---|---|
| 1. Needs attention | [#5845](https://github.com/eltmon/overdeck/issues/5845) | Entries derive from data #5839, #5840, #5843 and #5846 deliver |
| 2. What you're paying for | [#5840](https://github.com/eltmon/overdeck/issues/5840) | Costs from #5841; Sprites from #5838 |
| 3. Capacity: vitals and spawn gate | [#5840](https://github.com/eltmon/overdeck/issues/5840) | Numbers from #5839 (disk, Docker) and #5843 (per-agent stats, load) |
| 3. Capacity: history chart | [#5847](https://github.com/eltmon/overdeck/issues/5847) | |
| 4. Held by issue and the three groups | [#5840](https://github.com/eltmon/overdeck/issues/5840) | Rows and groups; the actions and bulk bar are #5845's |
| 5. Disk breakdown and reclaim | [#5846](https://github.com/eltmon/overdeck/issues/5846) | `reclaim-workspace` moved to [#5921](https://github.com/eltmon/overdeck/issues/5921); the disk vital colors and Needs-you alert thresholds moved to [#5922](https://github.com/eltmon/overdeck/issues/5922) |
| 6. System | [#5845](https://github.com/eltmon/overdeck/issues/5845) | Kill actions; core-service numbers from #5843 |
| 7. Other linked machines | [#5848](https://github.com/eltmon/overdeck/issues/5848) | The epic carries the linked-machines decision |
| Every confirmation step and refusal | [#5845](https://github.com/eltmon/overdeck/issues/5845) | Except the Disk reclaim confirmations, which are #5846's |

## Questions raised by the critique (answered at approval)

The operator approved the layout as is, so all three stay as drawn:

1. **Select-all and sorting:** no select-all; Held by issue sorts by RAM.
2. **Folding finished-only issues:** not folded; each issue keeps its row.
3. **Section jump:** no section index.

## Approval record

### Round 1 — 2026-12-02 (approved)

Asked through AskUserQuestion. The dashboard surfaced the question to the operator, who answered both parts.

**Q1.** "Do you approve this layout as the one #5840, #5845, #5846 and #5847 build against?" The question named the `.tmp/` preview path, the screenshots folder, the seven sections in order, and the three open questions above.
- Options: Approve as is (Recommended) · Approve with the changes I describe · Rework needed.
- **Answer: Approve as is.**

**Q2.** "Linked machines: should the Resources page stay local with an 'Other linked machines' strip, or get a read-only machine switcher in the page header?" The question gave the reasoning of D-11 and the direct URL of the switcher variant.
- Options: Local page plus strip (Recommended) · Read-only machine switcher.
- **Answer: Local page plus strip.**

**Changes after the answers:** none to the mockup. This file now records the approval, the linked-machines decision and the resolved open questions.
