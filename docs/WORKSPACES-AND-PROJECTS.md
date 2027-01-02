# Workspaces and Projects (PAN-1990)

Overdeck manages multiple projects and, per project, multiple git worktrees —
the workspaces where planning, work, review, and scratch sessions actually
run. Before PAN-1990 this state was scattered across `projects.yaml`,
directory scraping, and issue-keyed memory paths, with no single table
answering "what workspaces exist for this project, and which one is this
conversation running in?" The `projects`/`workspaces`/`project_targets`/
`pinned_docs` tables are that single source of truth, reached through exactly
two doors.

## The two doors

Every read of these four tables goes through `src/lib/workspaces/resolver.ts`;
every write goes through `src/lib/workspaces/writer.ts`. No other module,
route, or script may touch them directly —
`scripts/guard-workspace-doors.sh` (wired into `npm run lint`) greps `src/**`
and `scripts/**` for a `FROM|INTO|UPDATE|DELETE FROM` immediately followed by
one of the four table names outside those two files (or their own tests) and
fails the build on a match: one canonical resolver, one canonical writer, no
parallel path.

Representative exports:

- **Reads** (`resolver.ts`): `getWorkspaceById`, `getWorkspaceByName`,
  `getWorkspaceForIssue`, `getMainWorkspace`, `listWorkspaces`,
  `getProjectByKey`, `getProjectByPath`, `listProjects`, `listProjectTargets`,
  `listPinnedDocs`, `resolveWorkspaceForCwd`.
- **Writes** (`writer.ts`): `upsertProjectFromConfig`, `addProjectTarget`,
  `removeProjectTarget`, `createWorkspace`, `touchWorkspaceAccessed`,
  `updateWorkspaceLayout`, `setWorkspaceFavorite`, `archiveWorkspace`,
  `unarchiveWorkspace`, `deleteWorkspace`, `pinDoc`, `unpinDoc`.

## Tables

| Table | Row type | Purpose |
|---|---|---|
| `projects` | `ProjectRow` (`id`, `name`, `primaryPath`, `createdAt`, `lastAccessedAt`, `isSystem`) | One row per registered `projects.yaml` entry, keyed by its YAML key. |
| `workspaces` | `WorkspaceRow` (`id`, `projectId`, `kind`, `name`, `path`, `branchName`, `parentBranch`, `parentBranchGuessed`, `isGitRepository`, `issueId`, `layoutConfig`, `isFavorite`, `isArchived`, `title`, `createdAt`, `lastAccessedAt`) | One row per git worktree Overdeck knows about. |
| `project_targets` | `ProjectTargetRow` (`projectId`, `path`, `isPrimary`, `createdAt`, `lastUsedAt`) | Secondary target paths for a project (e.g. a mirror or secondary checkout) — at most one `isPrimary` at a time; `pan project remove-target` deletes a row (PAN-6697). |
| `pinned_docs` | `PinnedDocRow` (`id`, `scope`, `scopeId`, `docPath`, `createdAt`) | Docs injected under the knowledge budget at prompt time, pinned at `project` or `workspace` scope. |

## Kinds and cardinalities

`WorkspaceRow.kind` is `'main' | 'issue' | 'scratch'`:

- **`main`** — the project's primary checkout. Exactly one per project;
  `createWorkspace()` enforces the singleton (throws if a `main` row already
  exists — including an archived one, since `getMainWorkspace()` does not
  filter by archived state) and `deleteWorkspace()` refuses `kind === 'main'`.
  `archiveWorkspace()` does **not** refuse it. Resolved or lazily created via
  `getMainWorkspace()` / `pan workspace main`, project creation, or the
  **Main checkout** button on a project's Home (`ProjectHome`'s `ActionDock`, via
  `useOpenMainCheckout`)
  (`ensureMainWorkspace()` in `frontend/src/components/workspace/openMainWorkspace.ts`,
  which reads the list with `includeArchived=true` and unarchives an archived
  main row rather than tripping the singleton).
- **`issue`** — one worktree per tracked issue, at most one non-archived row
  per `(projectId, issueId)` (`getWorkspaceForIssue()` queries
  `kind='issue' AND issue_id=? AND is_archived=0`). This is the workspace a
  planning/work/review agent runs in.
- **`scratch`** — any number per project, not tied to an issue. Created
  shared-directory by default (same worktree as `main`, no new branch),
  `--isolated` for a dedicated git worktree, or `--target-path <dir>` to point
  at any existing directory (`pan workspace new`; see "Targeting a directory"
  below).

`WorkspaceRow.origin` (PAN-5233) is `'operator' | 'pipeline' | 'vault' | 'agent'`
— who caused the row to exist, not what it is. `createWorkspace()`'s D-1 rule
resolves it from `kind` first: `kind === 'issue'` is always `'pipeline'`,
`kind === 'main'` is always `'operator'`, whatever the caller passes. A
`scratch` row takes the caller's value, defaulting to `'operator'`. The only
non-default stampers are Session Vault "Continue here" (`'vault'`),
`pan workspace new` inside a managed agent or conversation (`'agent'`, unless
`--origin operator` overrides it), and `POST /api/workspace-registry`, which
derives `'operator'` or `'agent'` from the request credential rather than
trusting the body: `root-session`/`device`/`phone`/a plain `token`/a `machine`
acting for the operator resolve to `'operator'`; an agent-scoped `token`, a
`machine` relaying an agent, `internal-token`, and `connector` resolve to
`'agent'`.

`workspaces.created_by` (PAN-7582) is the session that ran `pan workspace create`
for an issue. Only that command sets it, from its `OVERDECK_AGENT_ID`, and only on
a new row; nothing updates it. It is null for every other row, also for one that
the dashboard server or `pan start` made: a command that runs `pan workspace create`
itself uses `buildWorkspaceCreateEnv` (`src/lib/child-env.ts`), which leaves the
caller's session out, because a conversation that starts an issue does not build it. `listWorkspaceCreators()` in
`src/lib/workspaces/resolver.ts` reads it, so that the conversation is named on the
issue before its first commit (`workedIssues`, see
[DASHBOARD-ARCHITECTURE.md](DASHBOARD-ARCHITECTURE.md)).

## Targeting a directory (PAN-3286)

A workspace is a long-lived lens that *targets* a repo directory — several
workspaces may target the same one, and a workspace may be re-pointed later.

**`pan workspace new <name> --target-path <dir>`** targets an existing
directory instead of the project's primary path. The directory must already
exist. `--target-path` **rejects `--isolated`** (D-3): an isolated worktree
defines its own path by construction, so accepting both would leave two
conflicting sources for one field.

**`pan workspace new <name> --dry-run`** prints the resolved creation intent as
JSON and creates nothing — the Subspace `workspaces plan` affordance, folded
into a flag rather than a separate verb (D-4).

**`pan workspace relocate <ref> --path <dir>`** re-points an existing workspace
(Subspace `workspaces update --relocate`). The rules (D-5):

- `kind='issue'` is **refused** — a pipeline worktree's path is owned by the
  worktree, not the row.
- `kind='main'` requires `--force`, because relocating it diverges the row from
  `projects.yaml` and that divergence should be deliberate.
- `kind='scratch'` relocates freely.

Memory homes are keyed by workspace UUID, so relocating never moves or renames
memory on disk (D-1/D-2) — that rename-safety is exactly why the UUID keying
exists.

**Target-scoped recall.** `pan memory search --target [path]` searches every
non-archived workspace whose path targets a directory (bare flag = the current
directory), merging hits by rank across however many projects those workspaces
span. It is mutually exclusive with `--workspace`/`--issue`/`--global`.

A pin (`pinned_docs`) is scoped independently: `scope='project'` pins survive
every workspace under that project; `scope='workspace'` pins are deleted when
their workspace is (`deleteWorkspace()` cascades workspace-scoped pins and
nulls `conversations.workspace_id` for that workspace, but never touches
project-scoped pins for the same project).

**Explorer access (PAN-6653).** A `--target-path` scratch workspace whose
directory is outside the project's own folder is refused as a writable
`workspace:` root (D-A4: the project's `workspaces/` dir, not the primary
checkout, is the only writable scratch location) — and the same applies to a
project's secondary target (`pan project add-target <key> --path <dir>`,
backed by `project_targets`). Both still open, read-only, under a
`target:<projectKey>:<encodeURIComponent(realPath)>` explorer root: `pan open`
and the `/open` link resolve a path under either one to that root instead of
answering `outside-projects`. See [Roots and path safety](DASHBOARD-ARCHITECTURE.md#roots-and-path-safety).

## Creating and managing a workspace from the dashboard (PAN-3330)

PAN-3286 made creation-by-intent a CLI affordance and taught the dashboard to
*present* workspaces; PAN-3330 lets an operator express that intent where they
already work. PAN-3411 moves that flow to the dedicated `/workspaces/new` page,
where the project chip row, hero title, target controls, resolved status, and
workspace ideas stay visible together.

**Resolve-before-create.** Every settled field change POSTs the intent to
`/api/workspace-registry/resolve`, which runs
`resolveWorkspaceCreateIntent()` — literally the same resolution the real
create runs — and the status strip renders its answer: the final path, the
branch that will be created or the one observed, the parent branch (tagged
`inferred` when guessed), whether the target is a git repository, and whether a
worktree gets made. Because both paths execute one function, the preview cannot
drift from the outcome.

**Validation lives in one place.** There is no client-side name regex. The
resolver returns `findings` — `{field, code, message, detail}` — and the page
renders each one against the field that produced it. `Start workspace` stays
disabled while any finding is present or the resolved intent is stale. A 422
from the create call folds back into those same inline findings.

**The shared core.** `src/lib/workspaces/create.ts` holds both halves:

- `resolveWorkspaceCreateIntent(input)` — resolution and validation only. It
  reads `projects.yaml`, the registry (through the resolver door) and the
  filesystem; it writes nothing and spawns no mutating git command, so it is
  safe to call on every keystroke. It never reads an ambient working directory:
  a browser request has none, so the caller passes `projectKey` or an explicit
  `cwd`, and leftover ambiguity comes back as a `project-ambiguous` finding
  rather than a guess.
- `performWorkspaceCreate(intent)` — the writes: the optional
  `git worktree add`, project seeding, and the row through the writer door.

`pan workspace new` and `pan workspace main` are thin wrappers over these; the
CLI keeps only flag parsing and console output, and maps each finding code back
to its long-standing flag-flavored wording.

**Routes** (all registry access still through the resolver/writer/create doors;
the three POSTs behind `rejectUnsafeDashboardMutationRequest`, the GET
unguarded like its siblings):

| Route | Purpose |
| --- | --- |
| `POST /api/workspace-registry/resolve` | Dry-run the intent; returns the resolved shape plus `findings`. Write-free. |
| `POST /api/workspace-registry` | Resolve server-side, then create. 422 with `findings`, else 201 `{id}`. |
| `POST /api/workspace-registry/:id/relocate` | `{path, force?}`. 404 unknown id, 409 carrying the writer's refusal message, 200 `{ok:true}`. |
| `GET /api/workspace-registry/project-targets?project=<key>` | `{primaryPath, targets}` for the target-directory dropdown. |

The create route deliberately does **not** accept a client-supplied resolved
intent — it resolves from the raw fields, so a doctored body cannot name an
arbitrary path on the host. `project-targets` is registered ahead of the
`/:id` detail route, which would otherwise capture the literal as an id.

**Entry points.** The project switcher's `New workspace in <project>…` item,
the `+` beside the open Workspaces line of the left column's Issues list, the
`New workspace…` command-palette action, and the `New workspace` button on a
project overview all navigate to `/workspaces/new`; project-scoped entry points
add `?project=<key>` so the matching chip starts selected. The project
Home's `Main checkout` button, beside Terminal and Web, opens (or first
creates) the project's `main` workspace at `/workspace/<id>`. The palette action
answers to both the Actions and Workspaces scope chips through
`PaletteAction.alsoScopes`, so it is not listed twice under All.

**Management actions.** `WorkspaceView`'s header carries Favorite, Relocate and
Archive for `main` and `scratch` only — `issue` workspaces are pipeline-owned
and the writer refuses to relocate them anyway. Relocating `main` diverges the
row from `projects.yaml`, so the UI requires a typed confirmation and only then
passes `force: true`; `relocateWorkspace()` normalizes the path and rejects
anything that is not an existing directory, since the stored path is canonical
state. Archive keeps its pre-existing route contract for every kind — this
feature adds the button, it does not narrow what the route allows. Writer refusals surface as the 409 message rather than a
click that appears to do nothing. Successful mutations invalidate both
`['workspace-registry']` and `['workspace-registry', workspaceId]` rather than
waiting out the Workspaces section's 10s poll.

**Out of scope.** The page creates `scratch` (and bootstraps `main`); `issue`
workspaces stay pipeline-owned. Deleting a workspace and purging memory remain
CLI-only, behind their typed confirmations.

## Creating a project (PAN-3836)

**One core, split along the write boundary.** Both halves live under
`src/lib/projects/`, and the CLI and the dashboard go through the same code, so
the preview can never disagree with what confirming actually does.

| Module | Owns |
| --- | --- |
| `create.ts` | `resolveProjectCreateIntent` — reads, validates, previews. Writes nothing and spawns no mutating git command, so it is safe to call on every settled keystroke. |
| `create-perform.ts` | `performProjectCreate` (clone or init → register → finish setup) and `finishProjectSetup` (the idempotent tail, on its own so repair and the happy path are the same code). |
| `create-errors.ts` | `ProjectCreateFailure`, its classifier, and the single sanitizer every diagnostic passes through. |
| `create-recovery.ts` | `resolveProjectCreateRecovery` — read-only reconciliation of an operation whose outcome is unknown. |

**Transport URLs are preserved byte-for-byte.** An explicit source the operator
typed (`git@github.com:acme/private.git`, `ssh://git@host:2222/t/r.git`) is
handed to git unchanged: its protocol, username, port and path all decide how
authentication happens. Only bare `owner/repo` shorthand synthesizes a URL.
Provider, slug and folder name are derived separately as best-effort metadata,
so an unknown host still clones and still yields a usable folder name.

**Detected configuration.** Registration writes `tracker`,
`github_repo`/`gitlab_repo`, `workspace.default_branch`, and a proposed
`issue_prefix` (the key's letters only, max 10), then creates the main
workspace row. When the operator chooses Jira (`--tracker jira`, or Issue
tracker → Jira in the dialog), registration keeps the detected code repo and
writes `tracker: jira` plus `jira.site`. A detached or unborn HEAD yields *no* default branch rather
than a guessed `main`.

**Notices.** Resolve returns blocking `findings` and non-blocking `notices`; a
create with notices but no findings proceeds. In `existing` mode a folder inside
a Git checkout snaps to the checkout root (PAN-4281): `path` becomes the root,
the auto name and key come from the root's folder name unless a name was typed,
and the notice `using-repository-root` ("Using the repository root <root>.")
says so. The already-registered checks run against the root. The old
`repository-root-elsewhere` finding that refused the subfolder is retired. A home
directory that is itself a repository (a dotfiles-managed `~`) never snaps, so
`~/Projects` stays a plain folder. `pan project add <subfolder>` prints the
notice as a dim `ℹ` line.

**Folders of repositories.** When an `existing` folder is not a repository,
resolve lists `nestedRepositories`: its immediate children that hold a `.git`
(directory or linked-worktree file), dot-folders skipped, sorted by name, at most
50, read with one `readdir` and no child processes (`create-scan.ts`). The
dialog then offers two things. It can add each checked repository as its own
project, or add the folder as **one multi-repo project** by sending
`repos: [<child folder names>]`. Resolve validates each name (one path segment,
holds a `.git`, unique slug) into `workspaceRepos` or a `repos-invalid` finding,
and registration writes the shape the live polyrepo projects use:

```yaml
workspace:
  type: polyrepo
  workspaces_dir: workspaces
  repos:
    - { name: frontend, path: frontend, branch_prefix: feature/, default_branch: main, forge: github }
pan_records: { repo: frontend }   # the first repo, so .pan/ lands inside a git checkout
```

`default_branch` and `forge` appear per repo only when detected. No `tracker` or
`github_repo` is written, because one tracker cannot be inferred from several
remotes. `finishProjectSetup` installs the branch-protection git hooks in each
member repository.

**Safe public DTOs.** The core holds the raw transport URL; routes and the CLI
serialize `toPublicProjectIntent`, which redacts URL userinfo. Diagnostics are
sanitized once (ANSI stripped, credentials and auth headers removed) and bounded
to a 4 KiB tail before they reach a response, a log, or a job record.

### Comments in projects.yaml

Every write through `src/lib/projects.ts` edits the text of the file
(`src/lib/projects/registry-text.ts`) and touches only the lines of the values that changed.

- **What stays.** All comments outside the changed value stay, also the note at the end of a changed
  line. The example comments that `pan project init` writes stay below the first project. An empty
  `projects:` key counts as an empty list.
- **What goes with a removed project.** The comments inside its entry go, and so do comment lines
  directly below it that are indented deeper than its key. The comment directly above its key stays,
  because it can be a heading for several projects.
- **What goes with a changed value.** A list, or a block whose keys are all replaced, is written again
  as a whole, so the comments inside it are lost.
- **The fallback.** The written text must parse to exactly the intended values. If a text edit cannot
  reach them, for example because it removed an anchor (`&name`) that another project uses, the file
  is written from its values. All comments are lost then, and the write prints one warning.

### Routes

| Route | Auth | Behavior |
| --- | --- | --- |
| `POST /api/projects/resolve` | mutation guard (auth + origin + CSRF) despite read-only semantics | 200 with the safe intent and its `findings`. Forces `homeBoundary: true` and does **not** refresh the remote probe — it runs once per settled keystroke and must read the 60 s memo. |
| `GET /api/projects/suggestions` | read guard | `{ root, homeDir, repositories: [{ path, name }] }`: at most 20 Git repositories directly under `getDefaultCwd()` (`~/Projects`, else `~`) that are not registered, compared by canonical path. Never writes. `root` is also where the dialog's folder picker starts. |
| `POST /api/projects` | mutation guard | 422 on findings; 202 `{jobId, operationId}` for clone; 200 `{key, name, path, operationId}` for existing/new; 409 for a real conflict — `conflict` when the body's `operationId` was already used for different input, `target-busy` when another operation owns the destination; 500 for an unexpected failure. Reserves the operation and its destination **after** resolving, because the fingerprint and target path are only known once the intent is resolved; every exit past the reservation settles it, so a failure releases the destination instead of pinning it. Refreshes the probe, because this one is about to write. |
| `GET /api/projects/create-jobs/:jobId` | read guard | Safe job status. **404 means unknown to this runtime, not confirmed failure.** |
| `POST /api/projects/create-jobs/:jobId/cancel` | mutation guard | 202 `cancelling` while the child is stopping; 409 `cannot-cancel-setup` once registration began; the terminal result if it already finished; 404 for an unknown job. Idempotent. |
| `POST /api/projects/create-jobs/reconcile` | mutation guard | Read-only. Returns `job` when this runtime still owns the clone — found by the client's `jobId`, or by its `operationId` when the POST response that carried the job id was lost — and otherwise `completed`, `needs-setup`, `conflict`, or `unknown`. Never registers, clones, or repairs. |
| `POST /api/projects/:projectKey/finish-setup` | mutation guard | Idempotent repair through the shared helper. 409 on identity mismatch, 500 on an unexpected failure. Never clones. |

### Operations, jobs, and their limits

`src/dashboard/server/routes/project-create-jobs.ts` is the only owner of this
runtime state; routes never keep their own maps.

- **Operations.** The client generates one `operationId` per submission and
  sends it on `POST /api/projects`; a request without one still gets target
  exclusion under a server-generated id, it simply has nothing to correlate a
  retry with. The same id with the same input *joins* the first attempt, which
  is what makes a retry after a lost POST response safe. The same id with
  different input is a 409. Two different ids aimed at the same directory cannot
  run together.
- **Cancellation.** The job owns the `AbortController`. "Cancel requested" and
  "cancelled" stay distinct: the job is cancelled only once the child has closed
  and cleanup has settled, so the UI never offers a retry into a directory
  something is still writing to. Abort escalates SIGTERM → SIGKILL after 5 s.
- **Timeout vs. retention.** A clone has a 30-minute deadline, *cleared* when
  the job enters `registering` — a deadline firing during a write would label a
  still-writing registration cancelled and retry-safe, and it is neither. A
  settled job's result is readable for 10 minutes, then pruned. A running job is
  never pruned; eviction is not a substitute for cancellation.
- **Restart limitation.** Jobs live in memory. After a dashboard restart nothing
  can prove whether an in-flight clone died or finished. Reconciliation answers
  from canonical state instead, and `unknown` is a legitimate answer: the UI
  keeps Create disabled, shows the target, and offers *Check again* rather than
  retrying automatically.

### What counts as success

A matching project key is **not** proof. Reconciliation reports `completed` only
when the registered path matches canonically, the directory is on disk, a
clone's `origin` points at the repository that was actually requested, and the
main workspace exists at that path. Anything short of that is `conflict` or
`unknown`.

If creation stops after registration, the project is registered and the
repository is on disk. The repair is `pan project finish-setup <key>` or
`POST /api/projects/:key/finish-setup` — never a second clone, which would
either duplicate the repository or hit the duplicate guard forever.

**Linked worktrees (PAN-6652).** A project root may be a linked worktree, whose `.git` is a
`gitdir:` file. `finishProjectSetup` reads the layout with `readGitDirs`
(`src/lib/git/git-dir-fs.ts`, no child process). It installs no hooks there, because the
worktree shares the main checkout's hooks dir and the `post-checkout` guard exits early in
a linked worktree; installing would only change the main checkout. The result carries
`sharedHooksDir`, which the CLI prints. core.hooksPath is not followed: Overdeck installs
into `<gitDir>/hooks`, never into a directory a hook manager such as husky owns. The
`workspaces/` exclude line goes into the common dir's `info/exclude`.

### Cleanup ownership

A clone target is claimed with a non-recursive `mkdir`, and its identity is
recorded as dev + inode + birthtime. On failure the target is removed **only**
if this operation created it and that identity still matches — inode numbers get
reused, so inode alone would let a recreated directory be mistaken for ours.
A pre-existing directory is never removed, and neither is a successful clone
that failed later during setup.

### Entry points

The project switcher's **Add a project** item, the command palette, the workspace-page chips ("clone repo",
"add existing", "new project") and the first-project card of an empty Home all open
the **Add-project dialog** as a modal (`AddProjectDialog`, mounted once in the
app chrome and opened through the `useAddProjectDialog` store). `/projects/new`
renders the same dialog as a full page, and `?mode=clone|existing|new` skips its
start step. A chip passes `returnTo=/workspaces/new` through the store, so the
created project lands back on `/workspaces/new?project=<key>` with the project
selected; otherwise the app opens the project's deck and focuses its Launcher.

**Browse an organization (PAN-7686).** The switcher's **Browse an organization** and a row of the
dialog's start step open `/projects/browse?org=<login>` (`pages/BrowseOrganizationPage.tsx`), a page and not a
step, so the list stays behind the form. **Work on it here** opens the dialog in clone mode with `initialUrl`;
it creates nothing itself. See "Browsing an organization" in [GITHUB-STATE.md](GITHUB-STATE.md).

The dialog's steps: the start step ("Open a folder", "Clone from URL", "Create
new project", plus "Repositories in ~/Projects" suggestions); clone and create
forms, where a plain Enter submits once resolve has no findings; and the folder
step, which reviews a chosen folder as a repository (with the snap notice), a
plain folder (explained, then **Add as folder**; see "A folder without Git" below), or a folder of repositories
(the nested step). A suggestion's **Add** and the nested step's adds have no form
of their own, so they use `resolveThenCreateProject`, which posts to the same two
routes: `POST /api/projects/resolve`, then `POST /api/projects`. There is still
one create core.

**Tickets repository (PAN-8091).** The clone, folder and create forms have the field under **Options**, except for
Jira. Its text reaches `resolve` on blur or Enter, not per key: each finished value is a GitHub read. `resolve` and
`POST /api/projects` ask `proposeIssuesRepo`, and the intent carries `issuesRepo`, null when the value is the name of
the code repository.

**No-CI warning (PAN-6689).** `finishProjectSetup` checks each GitHub repo of
the project — the project root for a single-repo project, each eligible
`workspace.repos[]` member for a polyrepo project — against the forge:
`detectGitHubRepoCi` (`src/lib/projects/ci-presence.ts`) reads the repo's
workflow list (every page, until it finds an active workflow), falling back to
the default branch's check runs and commit statuses, and
`collectProjectCiWarnings` (`src/lib/projects/ci-warning.ts`) turns an `'absent'` result into a warning. A repo with no repo-defined active
workflow under `.github/workflows` and no check run or status on its default
branch produces: "Project \<name\> (\<owner/repo\>) has no CI: GitHub lists no
workflow under .github/workflows and its default branch reports no checks.
PRs in this project report no checks, so the merge gate will not merge them
automatically until a CI workflow runs on pull requests." `pan project add`,
`pan project clone` and `pan project finish-setup` print each warning as a
yellow `⚠ <warning>` line, and the activity feed shows it once per project and
repo (source `dashboard`, no frontend change; repo names compare without case).
A polyrepo member declaring `ci: 'none'`, a non-GitHub repo, and a repo with no
`origin` remote are skipped. A project registered before this change gets the same check when the
operator runs `pan project finish-setup <key>` (or the dashboard repair),
because that door runs `finishProjectSetup` too.

### Maintainers' tests

`tests/unit/lib/projects/{repo-url,create-intent,create-perform,create-recovery,create-errors,ci-presence,ci-warning}.test.ts`,
`tests/unit/dashboard/routes/{project-create-jobs,project-create-routes}.test.ts`,
`tests/unit/lib/projects/create-scan.test.ts`,
`tests/unit/cli/project-commands.test.ts`, and the frontend page/hook suites
plus `components/project/new/__tests__/AddProject*.test.tsx` (the dialog, its
steps, and the route audit that every dialog path posts only to the create core).

**Project vs. workspace.** A project is a repository. A workspace is a checkout
of that repository on a specific branch. Register a project once, then create
workspaces from it.

## Tickets and code in two GitHub repositories (PAN-8020)

`projects.<key>.issues_repo: owner/repo` names the repository of the tickets, and `github_repo` that of the code. Without it, or with the same value in both, there is one repository, as before. The setting for users is in [`configuration/issue-trackers.mdx`](../configuration/issue-trackers.mdx), "Issues and Code in Two GitHub Repositories".

**One door sets it** (PAN-8091): `src/lib/projects/issues-repo-setup.ts`. `pan project issues-repo`, the project's settings (`GET` and `POST /api/projects/:key/issues-repo`) and the Add-project dialog call it, so they refuse the same values with the same texts. `issuesRepoRefusal` has each rule that needs no GitHub, `checkRepositories` reads both repositories (a good answer is kept for a minute, a refusal for 5 seconds), and `setIssuesRepo` writes. "Not found" and "no answer" both refuse. A public tickets repository is a warning. While `openWorkspacesOf` names a ticket, the setting is locked.

**Two resolvers, and never a third** (`src/lib/tracker-utils.ts`):

| You have an issue ID and want | Ask |
| --- | --- |
| The ticket: state, labels, comments, close, its link | `resolveGitHubIssue(id)` |
| The code: branches, pull requests, checks, runs, merges | `resolveGitHubPullRequestRepo(id)` |

With a project and no ID, ask `src/lib/projects/issues-repo.ts`: `ticketsRepositoryOf`, `codeRepositoryOf`, `isSplitProject`. New code never reads `github_repo` for an issue.

- **`LifecycleContext.github` is the ticket.** A lifecycle step that needs a pull request, a check or a merge asks `codeRepositoryFor(ctx)` (`src/lib/lifecycle/code-repository.ts`). The context has no second field, because one of the places that build it would forget it, and the fallback would be the wrong repository.
- **A wrong value fails closed.** `issues_repo` that is not `owner/repo`, or projects that share a prefix without the same tickets repository, resolve to no issue. `requireIssueHome` refuses the ticket and `issueResponsibility` answers "not ours". Nothing falls back to `github_repo` or to Linear.
- **An old workspace stops its ticket.** Overdeck writes `.overdeck/tickets-repository` into each new workspace of a private ticket (`src/lib/projects/tickets-mark.ts`). A workspace without that mark, or with another repository in it, is older than the setting and its number meant another issue (`issuesRepoStop`). Remove that workspace, then start the ticket again.
- **The plan stays on this computer** (PAN-8090). `planStaysOutOfGit` (`src/lib/projects/plan-place.ts`) puts the plan and its status into the local plan store ([XBRIEF.md](XBRIEF.md)), as for an operator-push project. Ways of working that need the plan in git (remote agents, `pan swarm`, inline plans, workspace migration) refuse (`splitWorkflowRefusal`).
- **Every push of a ticket's branch is checked.** `ticketTextRefusal(issueId, dir, env)` (`src/lib/work/ticket-text-check.ts`) compares the commits that origin does not have with the ticket (`src/lib/projects/ticket-text.ts`): `pan task push`, `pan done`, `pan sync-main`, and the pushes of the review, the approve route, the feature branch and the merge. An unreadable ticket refuses. A new door that pushes such a branch calls it too, and its push sets `OVERDECK_PAN_GIT_OP=1` when it can run in the shell of an agent. The agents' `git push`, and their `gh` writes into the code repository, are refused in the shim (`src/lib/launcher-git-guard-private-tickets.ts`).
- **One function per text.** Title and text of a pull request come from `buildPullRequestText` (`src/lib/pull-request-text.ts`), and a review on it from `publicReviewText` and `publicNotes` (`src/lib/cloister/public-review-text.ts`). A new text for a pull request goes through one of them.
- **`pan task push` opens the pull request of a strike,** and of an issue on Deft's pipeline, because the agent may not write its text.
- **No text for the code repository names the ticket's number or repository.** `#12` there is issue 12 of the code, and the name of a private repository is private. The reference line is `**Issue:** <ID>` (`src/lib/issue-pr-reference.ts`).
- **`gh issue` without `--repo` is refused** in checkouts of split projects, for agents and conversations (`src/lib/launcher-git-guard-issues-repo.ts`). The launcher reads the projects once, so a session that runs already keeps what it had.

## A folder without Git (PAN-8091)

A **plain folder** is a registered project whose folder exists, has no `.git` entry, lists no `workspace.repos` and has no `workspace_command`. `src/lib/projects/plain-folder.ts` is the one rule; it never asks `git rev-parse`, which would find a repository around the folder. Users read about it in [`configuration/projects.mdx`](../configuration/projects.mdx), "A Folder Without Git".

- **Planning works.** `spawn-planning-session.ts` makes `workspaces/feature-<id>` as a normal directory, and the prompt tells the planner where the project's files are and to run no git. `planning-promotion.ts` commits and pushes nothing. The plan stays in the `.pan/drafts` and `.pan/specs` of that directory, whatever `push_policy` says, and never goes to the local plan store.
- **Building is refused** with the text of `plainFolderBuildRefusal`, before anything is written: `pan start`, `pan workspace create`, start-planning with `autoStart` or for a remote machine (409), `projectForStart` (the start in the dashboard), and `assertSpawnAdmitted` for the roles `work` and `strike`. A new door that starts a build asks it too. It is not in `assertTicketStartable`, because planning and messages pass through that.
- **Later, with Git.** `workspaceNeedsSetup` is true for a directory that holds only `.pan` and `.overdeck`, so planning and `pan start` make the worktree around it. The plan files are then uncommitted, and planning again commits them.

## Renaming a project key (PAN-6230)

A project's registration key is the YAML map key of its entry in
`~/.overdeck/projects.yaml`. `pan project rename` changes only the display
name; `pan project rename-key` changes the key and moves every store keyed
by it.

```bash
pan project rename-key <oldKey> <newKey> --dry-run   # one "would move <step>: <count>" line per step, plus an indented "stale lock: …" line per stale record lock; writes nothing
pan down                                             # a real run refuses while the dashboard answers GET /api/health
pan project rename-key <oldKey> <newKey>
pan up
```

The dashboard must be stopped because the server caches memory search
database handles per project id and re-seeds `projects` rows from the
registry at boot. A dry run may run while it is up.

**Validation.** The new key matches `^[a-z0-9][a-z0-9_-]{0,63}$` (Fly VM
names, the strictest store, allow no dots or upper case). It may not equal,
ignoring case, another project's key or display name; it may equal the
project's own display name. Any step's preflight refusal stops the rename
before a write.

**Stores, in apply order** (code: `src/lib/projects/rename-key/`):

1. **`overdeck.db` and `projects.yaml`** (`src/lib/overdeck/project-key-rename.ts`):
   one `BEGIN IMMEDIATE` transaction with deferred foreign keys updates
   `projects.id`, `workspaces.project_id`, `project_targets.project_id`,
   project-scope `pinned_docs.scope_id`, `conversations`, `merge_queue`,
   `merge_sets`, `release_sets` and `pending_auto_merges.project_key`,
   `transcript_checkpoints.project_id`, `project_personal.project_key` (the
   operator's stars, last use and sleep, PAN-7679), `project_tags.project_key`
   (their tags, PAN-7684), `project_seen.project_key` (each person's last look,
   PAN-7685), `browser_history.project_key` and the
   project-scope browser profile owner and binding refs. The YAML rewrite runs
   inside the open transaction: it renames the entry's key in place (comments
   and order kept), appends the old key to `former_keys`, and, when the entry
   had no `issue_prefix` or `issue_prefixes`, pins `issue_prefix` to the
   prefix the old key derived (upper case, hyphens removed). A failed `COMMIT`
   restores the previous YAML text. Preflight refuses when a uniquely keyed
   table already holds rows under the new key.
2. **The memory home** (`src/lib/memory/project-key-rename.ts`):
   `memory/<old>/` is renamed to `memory/<new>/`, or merged into it when it
   exists (agents key their home by checkout folder, so it often does).
   Search rows, project-scope reset markers, observation index paths,
   workspace `metadata.json` and `reset-markers.json` move to the new key.
   A merge moves workspace directories with rename(2), copies the old search
   database's rows, unions reset markers, and renames what is left to
   `memory/.renamed-<old>-<UTC yyyymmddHHMMss>/`. Nothing is deleted.
   Preflight refuses when both homes hold the same workspace directory.
3. **Other Overdeck-home stores** (`overdeck-files.ts`): project triggers in
   `triggers.json`, `fly-machines.json`, `sprite-machines.json`,
   `agents/*/remote-state.json`, `remote-lanes/*/lane.json`, the `projects`
   map of `specialists/registry.json`, and the directories
   `specialists/<key>`, `packs/sageox/bindings/<key>`, `locks/records/<key>`,
   `state/<key>` and `customer-feedback/<key>` (PAN-6522; its `state.json`
   then names the new key). Preflight refuses when a target already exists, and
   when `locks/records/<old>` holds a **live** record lock: its `owner.json`
   pid is running, its `owner.json` exists but cannot be read (for example
   `EACCES` or `EIO`), or it has no usable `owner.json` and is younger than the
   record lock's acquire retry budget (the sum of
   `RECORD_LOCK_RETRY_DELAYS_MS`, about 1 s). The refusal says a pipeline
   write is in progress and names each live lock's issue and pid. A **stale**
   lock (its pid is not running, or it has no usable `owner.json` and is
   older than that budget) does not refuse: the dry run prints it as
   `stale lock: <ISSUE>.lock (pid <n> not running, acquired <date>)`, and the
   real run removes it just before the directory moves. Entries not named
   `*.lock` move with the directory. `inspectRecordLock` in
   `src/lib/pan-dir/fs-lock.ts` decides live or stale (PAN-6290).

**Resume mode.** Every step matches only the old key, so it is idempotent. When
a step after the first fails, the command names the steps still to run;
re-running the same command detects resume mode (the old key is gone and the
new key lists it in `former_keys`) and finishes them.

**`former_keys` and redirects.** `former_keys` is read structurally
(`src/lib/projects/former-keys.ts`) and is not a `ProjectConfig` field. A page
load of `/command-deck/<former>[/<issue>]` or `/workspaces/new?project=<former>`
gets a 302 to the current key (`src/dashboard/server/former-project-key-redirect.ts`,
before the SPA fallback).

**Not migrated:**

- `events.payload.projectKey` rows: append-only history; the CI read model
  they feed starts empty and is restored from the kept file or read from
  GitHub, both under the current key.
- Observation JSONL lines keep their old `projectId`: they are append-only and
  `observation_index.byte_offset` points into them. No reader chooses a memory
  home or a search row's project from a line's `projectId`, so the old value
  is inert.
- Frontend localStorage keyed by the real key (explorer project, talk project,
  merge-train filter, mobile expansion): a stale value resets that filter or
  expansion state once.
- Remote machines: a Fly VM's own `/workspace/<key>` copy and peers' cached
  project lists are not reachable from the local command.

## Memory homes

This section is **observation memory**: the automatically extracted session log substrate below.
It is distinct from **curated facts** (PAN-3957, `configuration/memory.mdx`) — short,
human-reviewable, repo-committed truths under `<planHome>/.overdeck/memory/` (project),
`~/.overdeck/context/memory/` (operator; it can be a git clone that `pan memory sync` keeps in step
across machines, PAN-4578) and `~/.overdeck/context/machine-memory/` (machine; this machine only,
never synced). `.overdeck/memory/` is the one `.overdeck/` subdirectory
the pipeline treats as committed work product rather than runtime state (D17):
`isOverdeckWorkspaceRuntimePath`, the pre-sync auto-commit, and close-out's merge detection all
carve it out of their usual blanket `.overdeck/` exclusion.

Memory storage is keyed by **workspace UUID**, not issue id:
`~/.overdeck/memory/{projectId}/{workspaceId}/{observations,pending,status.json,summaries,archive}`.
A conversation with no spawned agent (a main/scratch workspace turn) still
gets a `MemoryIdentity` — `issueId` is `Schema.NullOr(IssueId)` and
`agentRole` includes the `'conversation'` literal (`MemoryAgentRole` in
`packages/contracts/src/memory.ts`) precisely so a non-issue turn has
somewhere to attribute its observations. `writeWorkspaceIdentity()` /
`readWorkspaceIdentity()` (`src/lib/memory/identity-record.ts`) mirror a
`metadata.json` recovery hint into each workspace's memory root on
create/archive — this is **not** canonical state (the `workspaces` row is),
only a rebuild aid; see `rebuildMainAndScratchWorkspaces()` below.

Durable memory artifacts (daily summaries, pin descriptors — never rolling
observations, `pending/`, or `status.json`) are the workspace's own on-disk
archive under its memory home; nothing mirrors onto `overdeck-state` — that
branch is archived and no longer read or written.

## Rebuild

`pan admin db rebuild-workspaces` (`src/cli/commands/db.ts`, handler
`rebuildWorkspacesCommand`) reconstructs the four tables from git truth — the
same "disposable cache, rebuilt from sources of truth" pattern the agent-state
rebuild follows. In order:

1. `seedProjectsFromYaml()` — upserts every `projects.yaml` entry as a
   `projects` row.
2. `backfillIssueWorkspaces()` — scans each project's workspace directory for
   existing `feature-*` worktrees and creates a `kind='issue'` row for any
   that don't already have one.
3. `rebuildMainAndScratchWorkspaces()` — scans each project's memory home
   (`~/.overdeck/memory/{projectId}/{workspaceId}/metadata.json`, the
   identity mirror from `writer.createWorkspace`/`archiveWorkspace`) and
   recreates any missing `main`/`scratch` row, preserving the original id.
4. `migrateMemoryHomesToWorkspaces()` — moves legacy issue-keyed memory homes
   (`memory/{projectId}/{issueId}/`, from before PAN-1990) onto their
   workspace UUID and re-points `memory_fts.workspace_id` by issue id.

5. `archiveDeadIssueWorkspaces()` (PAN-5233) — **archives, never deletes**
   every non-archived `kind='issue'` row whose worktree directory no longer
   exists. Rows created less than 10 minutes before the scan are skipped —
   `workspace-manager/create.ts` writes the row *before* `git worktree add`
   runs, so a young row mid-creation is not yet "dead". PAN-7130: a row is
   also skipped when its folder's *parent* directory is missing too — an
   unmounted disk must not read as every workspace's folder being gone. The
   rows stay because they own their memory homes; they remain readable
   through `listWorkspaces({ includeArchived: true })` and
   `unarchiveWorkspace()` reverses it (and `backfillIssueWorkspaces()`
   enrolls a fresh row if the directory comes back).

**Every teardown path archives its row (PAN-7130).** `retireIssueWorkspaceRow()`
(`src/lib/workspaces/retire-issue-row.ts`) is the one leaf: it archives an
issue's row once `existsSync(row.path)` is false, or does nothing. `teardownWorkspace()`
calls it unconditionally, after worktree removal, so every one of its
callers (close-out, `pan close`, bulk close-out, the dashboard's reap-workspace
route) archives the row through it — `closeOutIssue` no longer archives it
separately. `removeWorkspace()` (the workspace-manager's own removal door)
calls it too, right before computing its result. `reapIssueResidue()`
(`src/lib/cloister/reap-issue-residue.ts`) calls it both when the merge is
not proven (the folder can still be gone) and after a proven merge's disk
reap, so the closed-issue reaper archives a dead row whether or not it can
prove the merge. Step 5 above is now the backstop for whatever none of
these paths caught — a manual directory deletion, a crash, an install
predating this item — not the primary archival path, and it runs
automatically at every dashboard start (`reconcileWorkspacesAtBoot()` in
`src/lib/workspaces/rebuild.ts`, wired into `main.ts`'s boot sequence right
after the backfill and memory-home migration it depends on), not only
through the manual CLI command.

`--dry-run` previews step 3 (the memory-home scan) and step 5 (the archival
pass, which writes nothing under it) — steps 1, 2, and 4 are idempotent upserts
with no dry-run mode of their own. `--verbose` logs each processed workspace.

## Memory-synthesized phase surfacing (PAN-3286)

`status.json` carries a `phase` (`exploring | planning | building | verifying |
cleaning | shipping`) synthesized by the memory rollup. It is distinct from the
*pipeline* phase an issue moves through.

`GET /api/workspace-registry` rows carry `memoryPhase: string | null`, read
server-side per row so the Workspaces section needs no extra fetch. It is **always `null`
for `kind='issue'` rows** — those badge the pipeline phase instead, and the
route skips the status read for them entirely (D-12). The Workspaces section renders the
memory phase as plain muted text with no status dot, deliberately unlike the
pipeline badge's colored dot; `WorkspaceView`'s Memory panel header shows the
phase and its confidence.

## Quick-action band (PAN-3331)

`WorkspaceView` renders `WorkspaceActionBand` between its header and its panels
for a main or scratch workspace; for an issue's workspace the tab **Folder** of the
issue renders it (PAN-8030, [ISSUE-VIEW.md](ISSUE-VIEW.md#folder-tab)). Three cards over five routes — git state, pull, run-command,
run, and open:

**Authentication.** Every mutating route below carries
`rejectUnsafeDashboardMutationRequest`. Two *reads* additionally carry
`rejectUnauthorizedDashboardRequest`: the detail route, because it is the only
read that returns executable command text (the stored run command plus every
configured `start_command`, which may embed a token), and the git route, because
`fetch=1` reaches the network and rewrites remote-tracking refs. The list route
stays unauthenticated and its DTO **omits `runCommand`** — `toListRow`
destructures it out so a future field cannot leak through a forgotten delete.

**Git card — `GET /api/workspace-registry/:id/git?fetch=0|refresh`.** Returns
`WorkspaceGitState` from `src/lib/workspaces/git-state.ts`, or `{git: null}` for
an `isGitRepository=false` row. Ahead/behind is computed against the checked-out
branch's **own upstream** (`@{u}`), falling back to `origin/HEAD` with
`hasUpstream: false` when the branch tracks nothing — the older
`getRepoGitStatusAsync` in `routes/workspaces/workspace-data.ts` compares
`HEAD...origin/HEAD` unconditionally and reports the wrong "behind" for a
feature branch.

**The target branch (PAN-8030).** For an issue's workspace the answer also has
`target: { branch, behind }`: the branch that the issue merges into
(`src/lib/workspaces/issue-target.ts`) and how many of its commits `HEAD` lacks.
The card shows it as `3 commits behind main`. `behind` is null when git cannot
count, and `target` is null for every other workspace. The count comes from the
local refs. The target alone never starts a fetch, but each fetch that happens
anyway takes it along: Refresh, and the one after GitHub named a new head of the
branch. So for an issue `fetchedAt` is the last real fetch, never GitHub's
confirmation, which is about the feature branch alone.

A refresh normally sends one request: the target joins the fetch of the branch,
always with its tracking ref, so a checkout that fetches only some branches
updates `origin/<target>` too (PAN-8079). It sends more than one in three cases.
The upstream is on a remote other than `origin`: one fetch for each. The branch
has no upstream and `remote.origin.fetch` does not map every branch of origin:
`git fetch origin`, then the target. The joined fetch fails because one of the
two branches is not on the remote, for example a deleted feature branch: each is
then fetched alone, so the other count still updates. A refresh counts
(`fetchedAt`) only when every part of it succeeded.

**When it fetches (PAN-7440).** Opening a page does not run `git fetch`. The
route reads the local refs and asks `knownRemoteHead`
(`src/lib/workspaces/remote-head.ts`) which head GitHub confirmed for the branch
since the start: the default branch, or the head of an open pull request that is
not from a fork. It fetches only when that head differs from the tracking ref,
and once per head, because right after a push the ref here is newer than
GitHub's last answer. A fetch that failed is tried again for the same head. It does not fetch in low-data mode. When nobody knows the
head (no pull request, GitLab, a peer dashboard, only saved state), nothing is
fetched. `fetch=refresh` is the Refresh button: it fetches at once, also in
low-data mode. `fetch=1` from an older page reads like `fetch=0`. All fetches
share one window of 30 s per path.

`fetchedAt` is the last successful fetch, or GitHub's later confirmation that
the refs are current. The card shows it as `Remote read 4 min ago`, and
`Remote not read since Overdeck started. Refresh reads it.` when it is null.

**Unknown is a first-class state, never rendered as good news.** Three fields
carry it:

- `dirtyFiles: number | null` — null when git could not read the working tree
  (an unreadable index, output overflowing the buffer). The card says "status
  unknown", not "clean", and Pull refuses on the same null, so the card and the
  action always agree.
- `ahead`/`behind: number | null` — null when the `rev-list` probe failed, and
  also when there is no ref to compare against at all. A checkout with no
  remote is not "up to date" with anything, and 0/0 is exactly how the card
  would render that claim. It shows "sync state unknown" instead.
- `fetchFailed: boolean` — a fetch was asked for and did not succeed, so the
  counts are whatever the local refs already said. **The route makes this
  sticky per path**: the module's flag describes one call and is false on every
  non-fetching read, so the band's 30-second poll would otherwise erase the
  warning while the remote was still unreachable. `fetchFailedByPath` clears
  only on a successful fetch or pull.

The throttle keeps two clocks and coalesces. `lastFetchAttemptByPath` is claimed
*before* the fetch is awaited, so two requests arriving in the same tick cannot
each start a `git fetch`; concurrent callers share one in-flight promise per
path. `lastFetchSuccessByPath` is what `fetchedAt` reports, so a failed fetch
holds the window (don't hammer a broken remote) without claiming the data is
fresh.

**Pull — `POST /api/workspace-registry/:id/pull`.** `pullWorkspaceFastForward`
runs `git pull --ff-only` and **returns** typed refusals rather than throwing:
`dirty`, `operation-in-progress` (via `ensureSyncGitQuiescent` with
`abortMerge: false` — an in-flight merge is refused, never cleaned up),
`not-fast-forward`, `no-upstream`, `detached`, and `error`. The route answers
409 for a refusal and 500 for `error`. **`kind='issue'` workspaces are refused
with 409 and their sync-main URL** — their merge semantics are unchanged and
the band routes their button to `POST /api/issues/:issueId/sync-main`.

**Run — `run_command` column, `PUT /:id/run-command`, `POST /:id/run`.** The
command is its own nullable column on `workspaces` (a key inside
`layout_config` would be clobbered: `react-resizable-panels` rewrites that blob
wholesale on every panel drag). Reads come through the resolver's `runCommand`
field, writes through `setWorkspaceRunCommand`. When null, the effective command
falls back to the project's first `workspace.services[].start_command`; the
detail route exposes `runCommandDefault` and `runCommandOptions` for the
placeholder and the service picker. `POST /:id/run` spawns
`createSession('ws-run-<sha256(id) prefix>', workspace.path, command)`; the name
is derived from the workspace id so a second Run finds the live session and
answers 409 instead of stacking a second dev server on the same port. The
derivation is a hash rather than a sanitized prefix of the id because stripping
characters is not injective and truncating collides — two ids sharing their
first eight alphanumerics would otherwise share one session and stop or restart
each other's process. Both routes refuse
a command containing a newline or backtick, or longer than 500 characters — the
async `createSession` performs no validation of its own, unlike the deprecated
sync variant.

**Open — `POST /:id/open` with `{target: 'file-manager' | 'editor'}`.**
`openPath` reveals the path with the platform opener. The route's editor target is
`ui.open_in_editor_command` in `~/.overdeck/config.yaml` (e.g.
`cursor {path}`; a project `.pan.yaml` cannot set it): unset means the route answers 409 and the detail route reports
`openInEditorConfigured: false`. The band's **Editor** button then gives way to one that
names the editor found on this computer (the last one picked, else the first one found, as in
the file explorer) and opens the folder through the `shell.openInEditor` call (PAN-8473).
Without an editor, and on the phone, there is no button. `openInEditor` splits the template into an
argument vector **before** substituting `{path}`, so a path with spaces or shell
metacharacters stays a single argument and no shell is involved. Splitting is
whitespace-only, so a template containing quotes is rejected with an
explanatory error rather than silently producing argv with stray quotes. On
Windows the file manager is `explorer.exe` directly rather than `cmd /c start`,
because `cmd` re-parses metacharacters in what arrived as a plain argv element;
explorer's nonzero exit is deliberately not treated as failure.

The editor template is read through `getOpenInEditorCommand()`, an **async**
Effect over `loadConfigWithoutMigration`. The sync loader stats and parses
config files on the event loop, which server-reachable request code must never
do — a slow filesystem would stall HTTP and terminal traffic.

**Band state is workspace-scoped, so the band is keyed by workspace id.**
`WorkspaceView` is not remounted when the route changes workspace, and with both
workspaces' detail data cached there is no loading gap either — so `key={workspaceId}`
on `WorkspaceActionBand` is what resets the first-fetch ref, the expander, error
text, and above all the run-command edit draft. Without it a draft typed in
workspace A stays on screen in B and Save writes A's text into B's `run_command`.

**Stopping a run is idempotent.** `DELETE /api/terminals/:name` returns
`{ok: true, alreadyStopped: true}` when the session is already gone rather than
failing, because tmux `kill-session` errors on a missing session. The band
remembers a session name for the browser session, and the process can exit on
its own; without idempotency a crashed dev server left Stop *and* Restart
permanently failing at their stop step. A genuine failure (tmux unreachable)
still surfaces.

The open route awaits the opener's exit — for either target — rather than
returning at spawn, so
"editor not found" reaches the operator instead of a silent 200. `Effect.timeout`
is the wrong tool for bounding that: it interrupts the effect and would kill the
child the operator just asked for. If a template ever names a foreground
process, the fix is a spawn-and-detach primitive in `src/lib/browser.ts`.

## Which branch a pull request needs (PAN-7222)

Overdeck finds the issue of a pull request through its branch:

| Branch | What Overdeck does |
| --- | --- |
| `feature/<issue>` | The issue's own pull request: verified, reviewed and merged. |
| `feature/<issue>-<anything>` | A follow-up of the open issue, also after its first pull request was merged. Reviewed in the worktree that holds the branch, and merged on the forge. |
| Any other branch, from a worktree of this machine | Not reviewed. Overdeck says so at once, with the commands that fix it. |
| Any other branch, from elsewhere | A person's pull request, left alone. |

`-slot-<n>` and `-worker-<n>` after the issue are Overdeck's own names, not
follow-ups. `pan handoff` tells every new conversation this rule. How it works:
[A follow-up pull request](PIPELINE-GATES.md#a-follow-up-pull-request-pan-7222).

## An unfinished issue-worktree setup (PAN-4171)

`createWorkspace` (`src/lib/workspace-manager/create.ts`) writes
`<workspace>/.overdeck/setup-incomplete` as soon as the git worktree exists and
removes it after the last setup step has run. When the dependency install, the
pre-rebase hook install or a workspace package build fails, the create returns
`success: false` and the worktree keeps the marker. The next `createWorkspace`
for that issue sees the marker, keeps the worktree and whatever it holds, and
runs the setup steps again instead of refusing with "already exists". It either
completes the workspace or fails with the same error.

For a polyrepo workspace, `createWorkspace` writes the marker as soon as it
creates the wrapper directory, before any member worktree or symlink exists
— not only once the whole member loop finishes (PAN-6135). A retry
(`createPolyrepoMembers`, `src/lib/workspace-manager/polyrepo-members.ts`)
creates each member still missing, keeps each member already present, and
then runs the setup steps below as usual. A worktree member whose directory
exists but holds no `.git` entry fails the retry with an error naming it,
rather than silently reusing or deleting it.

Every caller that skips creation for an existing directory asks
`workspaceNeedsSetup(path)` (or `isWorkspaceSetupIncomplete(path)`) from
`src/lib/workspace-manager/setup-marker.ts` instead of `existsSync`, so no
agent starts in a half-built worktree: `pan start`, the dashboard agent spawn
route, `WorkspaceService.create`, the planning session, `pan swarm` and remote
completion. `pan start` never rolls back a worktree whose setup it resumed.
A worktree with no marker is a finished workspace, including every workspace
created before the marker existed. Soft setup failures (port assignment,
devcontainer render, tunnel, Docker) are reported but do not keep the marker,
so a retry does not repeat them. A failed Hume step keeps the marker, so a
retry repeats the Hume step and writes `.hume-config` (PAN-5489).

## Issues that span registered projects (PAN-6944)

An issue can change repositories that belong to other registered projects.
The project that owns the issue by its tracker prefix is the **home**. It owns
planning, the conversation, tracker updates and the task state. Every other
attached project is a **member**. The home is always the first member.

There is nothing to turn on: every host can attach member projects.

**Attach a member.** Any of these attach `deploy` to `SVC-42`:

```bash
pan workspace create SVC-42 --local --member-project deploy
pan workspace add-repo SVC-42 --project deploy
```

or **Add repository** in the issue's workspace section, or a book item with
`memberProjects` (see `configuration/order-books.mdx`). All of them go through
`POST /api/issues/:id/members` and `attachIssueMembers`
(`src/lib/workspace-manager/member-attach.ts`). Repeating an attach is safe: a
finished member is reused, and an unfinished one is resumed.

**`--project` has two meanings in `add-repo`.** With repo names, `--group` or
`--new`, or with the home's own key, `--project` overrides the home project of
a polyrepo workspace, as before. With only a project key that is not the home,
it attaches that registered project as a member.

**Layout.** Workspace roots carry `layout: 'single' | 'wrapper' | 'members'`
(`src/lib/project-repos.ts`). A members issue keeps the home checkout at its
workspace path and puts each member worktree beside it:

```
<home>/workspaces/feature-svc-42                    # home, unchanged
<home>/workspaces/.members/deploy/feature-svc-42    # member deploy
```

`.members` is never an issue workspace. Deacon listings skip it and the disk
breakdown counts its bytes once, under the home issue. `isPolyrepo` stays true
only for an umbrella project's nested sub-repos.

**The membership record.** `<OVERDECK_HOME>/issue-members/<issue>.json`
(`src/lib/workspace-manager/issue-members.ts`) is the one authority. It lists
the home first, then each member in request order, with its forge repository,
default branch, fetched base commit, PR target and a `preparing` or `ready`
state. An adopted member (PAN-6983, below) also records its own source branch
(`branch`) and the PR it came from (`adopted`); every reader takes a member's
branch from `memberSourceBranch`, which falls back to `feature/<issue>`. The home
entry of a one-project issue may instead hold `reviewWorktree` (PAN-7003): a
worktree Overdeck does not own, which only reviews read (see PIPELINE-GATES.md, "A
worktree `pan start` did not create"). Such an issue cannot span projects. The
record lives outside every checkout, so an agent cannot widen its own
access. A plan's `memberProjects` and a merge set confirm it but never
override it. A corrupt record, an unsafe key, an alias, a changed origin or a
plan that names members without a record fails closed with
`IncompleteMembershipError`; an operator repairs the record.

**The home of a ticket whose prefix several projects share (PAN-7807).** The same
record stores it. An issue without member projects has a home-only record:

```json
{ "version": 1, "issue": "ACME-3", "home": "monolith", "members": [] }
```

`projects.ts` reads only the `home` field, through the leaf
`src/lib/issue-home-record.ts`. `issue-home.ts` is the only writer of a home
without members. `resolveProjectFromIssueSync` answers in this order when two or
more projects name the prefix in `issue_prefix` or `issue_prefixes`:

1. the stored `home`, when that project still shares the prefix;
2. when nothing is stored, the one sharer that has `workspaces/feature-<issue>`;
3. null. It never falls back to the first project of the registry.

A stored home that no longer shares the prefix, and a record that cannot be read,
also answer null. A prefix of one project resolves to that project, as before.

- **Reads** ask `issueProjectPath(id)` or `issueProjectConfig(id)`
  (`src/lib/issue-project-path.ts`) and skip the ticket on null.
- **Doors** (start, plan, create, close, wipe, merge, review) call
  `requireIssueHome(id)` or `requireIssueProjectPath(id)` (`src/lib/issue-home.ts`)
  before their first write. Both throw `IssueHomeMissingError`, which `httpHandler`
  answers as 409. `requireIssueProjectPath` also throws it when no project claims
  the prefix. `requireIssueProjectRoot` gives the registered folder, where the
  workspaces are, for a project whose `issue_routing` has a default entry.
- **Facts of the whole prefix** (its tracker, its Jira site, its status owner) come
  from `prefixFacts` (`src/lib/project-tracker-type.ts`), because a ticket without a
  home has them too.
- `npm run lint:ticket-home` fails on a lookup with a made-up ticket (`<prefix>-1`)
  and on an own scan of `issue_prefixes`.

*Choosing and moving.* `setIssueHome` stores the choice. It serves
`POST /api/issue-homes`, which `pan project home` and the order book's **Choose
homes** dialog call, and the project question of a delegation in Linear. **Start an
issue** has no home choice: it shows the refusal, which names the command. Creating
a workspace stores its project as the home, so the home outlives the workspace.
A home moves only while no work exists. `setIssueHome` refuses when another sharer,
or the old home, has the ticket's workspace or its branch, when the ticket has
attached members, and when the old home has an open pull request on that branch. A
read that fails refuses too. It asks the forge only when a different home is stored.
`pan project share-prefix` first stores the present project as the home of every
ticket that already has work, so nothing moves when a second project joins.

**Each member's worktree.** A member branches `feature/<issue>` from its own
`workspace.default_branch`, else the remote HEAD, after a strict fetch (no
offline fallback). Its PR target is `workspace.pr_target`, else that default.
Before a member is `ready`, it gets its own `.env` from its own
`workspace.env.template` and its own install step (`<package manager> install`
when it has a `package.json`, else `quality_gates.install`). Disk is reserved
for every new worktree before the first one is added.

**What attach refuses.** Before any worktree exists, attach refuses a remote
or Docker workspace, a `workspace.docker.compose_template` or Traefik
container runtime, `workspace_command`, a polyrepo member, a project that
merges through the merge train (the refusal names the fix: set
`merge_train: disabled` under the project in `~/.overdeck/projects.yaml`;
with the merge train on globally, every project joins it until it opts out)
or holds merges for UAT batch promotion, a
caller without permission for either project, and insufficient disk. The set
freezes on the first claimed task or the first member PR. Attaching after the
plan finished marks it `draft`, so `pan plan finalize` must run again.

**Remove a mistaken member.** `pan workspace remove-repo SVC-42 --project
deploy` is operator-only. It works only for a non-home member that is clean,
has no commits since it was created, no active claim, no PR and no landed
merge. It removes only that worktree through its own clone, drops it from the
record and the book item, and marks the plan `draft`.

**An abandoned spanning issue.** The teardown doors keep every worktree until every member PR is proven merged, and `remove-repo --project` refuses once a member has a PR. To abandon such an issue, close its open member PRs on their forges, then remove each worktree by hand from its own registered clone (`git -C <member clone> worktree remove <member worktree>`, home last) after checking it holds nothing you need. The membership record stays as history.

### Adopting existing PRs (PAN-6983)

An operator who already opened PRs for one ticket in several repositories, on
any branch names, attaches those PRs instead of starting over. The door is
`adoptIssueMemberPrs(issueId, picks)`
(`src/lib/workspace-manager/member-adopt.ts`), reached through
`POST /api/issues/:id/members` with
`{ intent: 'adopt', picks: [{ project, pr }], dryRun?: boolean }`. Only the
operator, or a project-bound conversation of the issue's home, may adopt. The
Flywheel and every isolated agent token get 403.

**What the door checks, before anything changes.**

- One PR per project. A second pick for a project is refused with "Pick one PR
  per project: <key> has #a and #b."
- The home. The home is still the project that owns the key's prefix. When its
  workspace does not exist yet, one pick must be the home's PR, or the door
  refuses with "<KEY>'s home project <home> has no PR picked. Overdeck needs
  the home to deliver a PR: pick the home's PR, or open one in <home> first."
  When the home workspace exists, the door adds members only. The result must
  span at least two projects.
- No work agent for the issue is running, and the same project policies as
  attach pass (no merge train, no UAT hold, no container runtime, no polyrepo).
- Each PR, read from its project's own forge, is in the project's registered
  repository, is not from a fork, is not closed unmerged, and has a branch name
  plain enough for git and the forge CLIs.
- Its head ref (`refs/pull/<n>/head` on GitHub, `refs/merge-requests/<n>/head`
  on GitLab, which still holds a merged PR whose branch was deleted) is
  fetched and must equal the head the forge reports.
- The branch is not checked out in another worktree (the operator's own clone,
  say), and a local branch of that name is absent, at the head, or an ancestor
  of it. A local branch with other commits is refused and left unchanged.

**What it writes.** The local branch is created or fast-forwarded with the
same rules as single-repo PR workspace adoption (`preparePrLocalBranch`,
`src/lib/git/pr-branch-prepare.ts`). `git worktree add <path> <branch>` puts
the home at its canonical workspace path and a member at
`.members/<key>/feature-<issue>`. The record entry gets `targetBranch` (the PR
base), `state: ready`, `branch`, `adopted` and the merge base as `baseSha`.
Last, each PR link goes into the merge set (`recordMemberArtifact`). A finished
plan is marked `draft`, as attach does. Adoption may add to a set that a PR or a
claimed task froze, but it never changes an existing member. Repeating a
request that already adopted a member links that member again and adopts the
rest, so a request that failed part way finishes. A dry run (`dryRun: true`)
checks the picks and the forge facts only; the git checks (diverged branch,
branch checked out elsewhere, moved head) run on the real request.

**What Overdeck never does to an adopted PR.** It never pushes, force-pushes,
rebases or deletes an adopted branch. `pan done`'s update reports the member
`blocked` ("adopted PR: Overdeck does not rebase it"), the merge door refuses a
member it would have to push, and teardown and workspace removal keep the
branch locally and on origin. `pan start`, the work-agent spawn and every
resume or restart of a work or strike agent refuse an issue with an adopted
member on a branch other than `feature/<issue>`: "<ID> tracks adopted PRs on
their own branches; Overdeck agents do not work on them."

**Review and merge.** Adoption runs no review and no verification. An
automatic merge of the set still needs a review run (`pan review request`).
Merging the PRs on their forges by hand is proven by the existing merge path:
each member's merged PR is looked up from its adopted branch, and after the
last merge the post-merge lifecycle runs once and moves the issue to *merged,
verifying on main*. Close-out then closes it (PAN-7123): when every member was
adopted, and Overdeck recorded no review or verification verdict against it,
DoD rows 1-3 settle on every member PR being merged on its forge.
They read `skip` with "merged by your team; Overdeck ran no review or tests",
never a pass. A member that is open, closed unmerged or unreadable misses all
three. One member that Overdeck built keeps the ordinary rows for the whole
issue. On GitHub the automatic close-out closes the ticket, counting its delay
from the last member's merge; close a GitLab ticket with `pan close <id>`. See
[MERGE-WORKFLOW.md](MERGE-WORKFLOW.md) for the rows. On Jira,
Linear and Rally Overdeck writes no status for such a ticket (PAN-6979, "One
ticket, many repos" below).

**Open question kept at its default.** Whether a home may deliver no PR is
undecided; adoption keeps today's rule that every member, the home included,
needs its own merged PR.

**Supported modes.** The first version supports registered single-repository
projects on the same machine, with the `claude-code` and `codex` (with
`codex.transport: tui`) harnesses, and agent isolation off. `kimi-code` is
wired but refused until its `--add-dir` passes a live write probe.
Nested polyrepos, remote or container workspaces, swarm slots, strike
reviews, merge trains and UAT batch promotion refuse a spanning issue with
"Issues with attached member projects cannot use <path>". See
[MERGE-WORKFLOW.md](MERGE-WORKFLOW.md) for the merge path and
[PIPELINE-GATES.md](PIPELINE-GATES.md) for per-member verification.

## Finding a ticket's work (PAN-6984)

`GET /api/tickets/:key/work` (scope `read:state`) answers, from a ticket key
alone, every PR and branch across every registered project's forge that
names it — without a tracker connection. The gather panel of the issue view
(PAN-6979) builds on this result.

**The key grammar.** A ticket key is `<PREFIX>-<digits>`: Jira `ABC-123`,
Linear `MIN-7`, GitHub `PAN-12`. The matcher finds it inside free text with
word-like boundaries: no ASCII letter or digit immediately before it, and no
digit immediately after. So `ABC-123` matches `feature/abc-123-login`,
`ABC-123: fix` and `[ABC-123]`, but not `ABC-12` (a shorter number) or
`XABC-123` (a letter right before it).

**What is searched.** Every registered project that sets `github_repo` or
`gitlab_repo`, one source per listing repo: a single-repo project reads its
one checkout; a polyrepo project reads each of its writable member repos
(never its wrapper root), through the same `projectListingRepos` reader the
ready set uses. Two sources naming the same forge repository are read once,
as the first project in registry order. Read-only polyrepo members are never
searched.

**What each forge reads.** GitHub: one `gh api graphql` search for the
quoted key (at most 50 PRs, each with up to 100 commit messages), then one
aliased GraphQL query per 20 remote branches that match the key with no PR
already found. GitLab: one merge-request search (`search=<key>`, at most 50
rows), one merge-request read per matching branch with no PR already found,
and a commits read for search rows that name the key nowhere else (at most
10 per search, to stay inside GitLab.com's per-user burst limit). Remote
branches come from `git ls-remote --heads origin` in the registered
checkout; nothing is ever fetched or cloned.

**Pacing.** At most 4 sources are read at once, each with a 20-second
budget. A source that throws or runs out of time answers with an empty
result and a one-line `error`; every other source still answers.

**The result.** One row per source: `projectKey`, `repoKey`, `forge`,
`repository`, `prs` (each PR's number, URL, title, state, branches,
`isCrossRepository` and `matchedBy` — the fields, among `branch`, `title`,
`body` and `commit`, that matched), `branchesWithoutPr` (matching branches
with no PR), `truncated` (the forge had more matches than it returned) and,
on failure, `error`. `home` is the one registered project whose prefix
matches the key, or an error naming no owner or several. `commitMessageScope:
'candidate-prs'` means commit messages are matched only on PRs the forge
search or a matching branch already returned — on GitLab, only on search
rows that name the key nowhere else (D-15) — never by reading a repository's
full commit history.

**Known limit.** A merged PR whose branch was deleted, and whose title, body
and comments do not name the key, is not found: neither the forge search nor
`ls-remote` can see it. Reading every repository's full PR history to catch
this case is out of scope.

**It writes nothing.** No fetch, no file, no database row, no tracker or
membership change, and nothing is attached. The gather panel of the
issue view (PAN-6979) is built on top of this read.

## Reading an epic (PAN-7137)

`GET /api/epics/:key` (scope `read:state`) answers what is in an epic and
where each ticket stands: every child ticket with its state, Overdeck's own
pull requests for it, and other pull requests that name it. Any ticket key is
accepted as the epic. The response types are in
`packages/contracts/src/epics.ts`; the reader is
`src/dashboard/server/services/epic-read.ts`. An isolated agent gets 403,
whether or not isolation is switched on, because the answer spans every
registered project. "Pull request" includes a GitLab merge request.

**Children.** Only the tickets directly under the epic, open and closed:

| Tracker | Where the children come from |
| --- | --- |
| Jira | The epic's children and an issue's subtasks. |
| Linear | The issue's sub-issues, archived ones included, because Linear archives old finished issues by itself. |
| GitHub | Native sub-issues, also from other repositories. When the issue body lists more issues than there are native ones (`- [ ] #12`), the body's list is used, so the list agrees with the epic counts. |
| Rally | The stories and defects of a feature. A failed child query looks like an epic without children. |
| GitLab | Not read: `children` is `"unsupported"`. |

At most 100 children are answered. `childrenTruncated` says that there are
more, or, for Jira at exactly 100, that there may be more. A GitHub child in a
repository that no project registers keeps the key `owner/repo#12`.

**Four lists.** A pull request is in exactly one list of a ticket:

- `pullRequests`: on a repository and branch where Overdeck keeps the ticket's
  work, adopted for the ticket, confirmed by the operator, or attached to the
  epic and naming the ticket. Only these decide its state. `itemId` is the
  stored row that made one count.
- `found`: names the ticket's key in its branch or title, and has no answer
  yet. **A found pull request changes no state and no count.**
- `mentions`: names the key only in its body or in a commit message.
- `leftOut`: the operator said that it does not belong to the ticket.

`found`, `mentions` and `leftOut` carry the pull request's `author`, null when
the forge gave none.

An answer moves a pull request from `found` or `mentions` to `pullRequests` or
`leftOut`. The row decides, not the search: a confirmed one counts right after
a restart, and also when its title no longer names the key. Its checks and
review come from its repository's listing, else from one read, held for 60
seconds. When neither answers, its stored state is shown with `stale: true` and
unknown checks. See [What an epic stores](#what-an-epic-stores-pan-7138).

A pull request that only the search finds still counts when it is on the
ticket's own repository, its head branch is exactly the ticket's own branch,
and it is not from a fork. The cached listing holds only the newest closed
pull requests, so an older merged one would otherwise look like a stranger.
`spike/ABC-123-try` never counts.

**The state.** `epicTicketState` (`src/lib/epics/epic-state.ts`) decides; the
first row that matches wins. "Open" and "merged" mean counting pull requests.
The texts are `ISSUE_WORDS`. For a ticket that Overdeck has a state for, the page
shows the word of `issueStateWords` instead (`useEpicWordOf`, PAN-8028); a
replaced ticket keeps its text, and the group still comes from this table.

| # | State | When | Text |
| --- | --- | --- | --- |
| 1 | `finished` | The operator marked it as replaced by another ticket. | `Replaced by <key>` |
| 2 | `unknown` | The tracker did not give the ticket's status. | `Status unknown: <tracker> did not answer` |
| 3 | `finished` | The tracker says it is done, and no pull request is open. | `Closed` |
| 4 | `blocked` | An open pull request waits for another one, and that wait is not done. | `Blocked` |
| 5 | `needs-you` | An agent asks something. | `Needs you` |
| 6 | `needs-you` | An open pull request's checks fail. | `In review, a test failed` |
| 7 | `needs-you` | An open pull request has changes requested. | `Changes requested` |
| 8 | `needs-you` | An open pull request is not a draft, is mergeable, has passing checks, and is approved on the forge or by Overdeck's merge gate. | `Approved, waits for the merge` |
| 9 | `needs-you` | Overdeck waits for your push, or could not start the work. | `Ready, waiting for your push`, `Planned, not started` |
| 10 | `in-progress` | A live agent works on the ticket. | `Building` |
| 11 | `in-progress` | A pull request is open. | `In review` |
| 12 | `merged-not-finished` | A pull request merged, and the tracker does not say done. | `Merged, <status>` |
| 13 | `in-progress` | The tracker says the work started. | `<status> in <tracker>` |
| 14 | `not-started` | None of these. | `Not started` |

Row 8 is one rule, `isReadyToMerge`. Each listed pull request that meets it
also has `ready: true`, a loose one too, so the page can offer Merge per pull
request. A wait does not change `ready`: the ticket is `blocked` (row 4) and its
pull request can still be ready.

A closed pull request, and one that could not be read, match no row.
What could not be read is `unknown`, never passing. The epic's own `finished`
comes only from the tracker.

**The search.** Pull requests that name a key are searched in every registered
repository, in the background; the route never waits for it. `prSearch` tells
how many repositories are done, which failed, and which keys cannot be
searched: Rally tickets and GitHub issues of an unregistered repository. The
keys are searched in rounds of 24, two repositories at a time, those of the
tickets' own projects first
([Finding a ticket's work](#finding-a-tickets-work-pan-6984) reads four at a
time). A repository that fails or runs out of time keeps what it found, and the
keys it did not reach come first in the next search.

One GitHub query holds at most six keys. GitHub allows five `OR` operators,
and answers a longer query with zero results and no error, which looks like
"nothing found"; the source refuses such a query. One search names all GitHub
repositories. When it counts more than the 50 it returns, the repositories the
page does not name are asked once more, together. Every repository that no
joint search read completely is then searched alone, also after a joint search
that failed or ran out of its 20 seconds.

GitLab is asked for one key at a time and its commit messages are not read, to
stay inside its request limit, so a merge request that names a key only in a
commit is not listed. The search also stops while less than 30% of GitLab's
budget is left, so that merges keep the rest. A large epic over many GitLab
repositories can reach that limit; those repositories then show an error in
`prSearch.errors`.

**Holds.** Everything is held in memory, and a restart drops it. All but the
branch hold is per epic, for at most 50 epics:

| What | Held for |
| --- | --- |
| The tracker read | 60 seconds, or 15 seconds after a failure |
| Derived states and counting pull requests | 15 seconds |
| One adopted pull request outside its repository's listing | 60 seconds |
| The key search | 10 minutes, or until the epic gets a new child |
| The branches of a repository, for the search | 5 minutes, one hold per checkout for all epics |

`?refresh=1` skips the tracker, state and search holds. It joins a search that
is already running. It does not skip the branch hold: "Try again" is for
repositories that failed, and a failed branch read is not held.

**Errors.** 400 for a malformed key. 404 when no project owns the key, or the
tracker does not know the ticket. 502 when the tracker failed: the body has the
tracker's message in `error` and, when there was an earlier answer, that answer
in `lastGood`, with `stale: true` and the time of its tracker read in `readAt`.
Rally cannot tell a missing ticket from a failed read, so it answers 502 for
both.

**It writes nothing**: no tracker status, membership record, database row or
file. The operator's answers, attachments, waits and marks come from the table
of the next section.

**Known limit.** Until #7118 lands, a membership record holds one pull request
per project, so the Repositories tab of an issue can show fewer pull requests
than this answer.

## What an epic stores (PAN-7138)

The trackers and forges cannot say that a loose pull request belongs to an
epic, that one pull request waits for another, that a ticket is optional or
replaced, or whether a found pull request is real work. The operator says it,
and Overdeck keeps it in the table `epic_items` of `overdeck.db`. Only
`src/lib/overdeck/epic-items.ts` reads or writes that table.

| Kind | `subject` | `target` | What it says |
| --- | --- | --- | --- |
| `kept` | the epic | | The epic is in the list of epics. |
| `pull-request` | a pull request | | A loose pull request belongs to the epic. |
| `wait` | a pull request | a pull request | The subject waits until the target is merged or deployed (`until`). |
| `optional` | a ticket | | The epic does not need this ticket. |
| `replaced` | a ticket | a ticket | The target replaces this ticket. |
| `confirmed` | a ticket | a pull request | The found pull request is work for the ticket. |
| `not-this-ticket` | a ticket | a pull request | It is not. |

A ticket is stored by its key. A pull request is stored as
`host/owner/repo#12` on GitHub and `host/group/project!12` on GitLab, in lower
case. The mark names the forge, so the address can be rebuilt.

- The same row twice answers the first one. A wait with another `until`
  changes that row and clears its confirmation. A ticket has one `replaced`
  mark; a new one takes its place.
- **An answer belongs to the ticket and the pull request, not to the epic.**
  Each epic with that ticket shows it, a new answer replaces the old one, also
  from another epic, and it can be removed through any of them.
- The first row of an epic, an answer included, also stores `kept`. After
  `kept` is removed, a later row does not bring it back while the epic has
  other rows.
- An epic has at most 50 `pull-request` and `wait` rows.
- The rows stay on this machine and are not shared, like the links between
  conversations and pull requests.

**In the epic read.** `kept` is the row that keeps the epic. An attached pull
request that names a child in its title or branch counts under that child;
every other one is in `attached`, with its own state. When its last read
failed, the checks and review of an open one are unknown. The operator can
answer `not-this-ticket` for an attached one that names a child; it then goes
to `leftOut` of that child and stays attached. Optional and replaced
tickets stay in `children` and in `counts`, and are left out of `needed`.
`signal` is what the epic says first: `finished`, `needs-you`,
`work-finished`, `blocked`, else `in-progress`.

### The routes

| Route | Scope | What it does |
| --- | --- | --- |
| `GET /api/epics` | `read:state` | The kept epics, newest first. |
| `POST /api/epics/:key/items` | `operate` | Adds a row of the first five kinds. |
| `POST /api/epics/:key/items/:id/deployed` | `operate` | "It's deployed"; `{ "undo": true }` takes it back. |
| `POST /api/epics/:key/answers` | `operate` | `{ "confirm": [{ ticket, pr }], "notThisTicket": [...] }`, 1 to 500 pairs, all or none. |
| `DELETE /api/epics/:key/items/:id` | `operate` | Removes a row. |

An isolated agent gets 403 on all of them, whether or not isolation is
switched on. A write also needs a trusted origin.

`GET /api/epics` waits for no tracker, forge or git. After a restart an epic's
title, counts and tickets are null until a background read has answered; its
waits are complete at once. A background read runs when the last one is older
than 15 minutes, or 60 seconds after a failed one, two at a time and without
the key search.

`POST …/items` takes two steps: with `dryRun: true` it checks everything and
reads the pull request, and writes nothing. A pull request is an address,
`owner/repo#12` on github.com, or `#12` in the project's own GitHub
repository. A write that creates a row answers 201, everything else that
succeeds 200. A refusal is `{ error, code }`:

| Code | Status | When |
| --- | --- | --- |
| `invalid-body`, `invalid-epic`, `invalid-kind`, `invalid-item`, `invalid-answers` | 400 | The input is malformed. |
| `itself` | 400 | A wait or a replacement names the same thing twice. |
| `gitlab-not-registered` | 400 | The merge request is in no registered project. |
| `not-a-deploy-wait` | 400 | The item does not wait for a deploy. |
| `unknown-epic`, `unknown-item` | 404 | No project owns the epic's key; the epic has no such row. |
| `unreadable` | 404 | The pull request does not exist, or Overdeck cannot read it. |
| `limit` | 409 | The epic has 50 `pull-request` and `wait` rows. |
| `loop` | 409 | The row would close a loop; the message names each step. |
| `not-merged` | 409 | "It's deployed" for a pull request that is not merged yet. |
| `search-not-finished` | 409 | The epic was not read since the server started, or its search still runs and has not found the pull request. |
| `not-found` | 409 | The search ended and did not find the pull request for the ticket. |
| `github-paused` | 503 | Overdeck has paused its GitHub reads to stay within the quota. |

### Waits

**A wait is a note. It never stops, delays or refuses a merge**, and no merge,
review, pipeline or Flywheel code reads the table. A ticket is `blocked` while
one of its open pull requests has a wait that is not done.

| The target is | Until merged | Until deployed |
| --- | --- | --- |
| not read yet | `Not read yet` | `Not read yet` |
| open | `Still open` | `Still open` |
| closed | `Closed without merging` | `Closed without merging` |
| merged | done, `Merged` | see below |

A deploy is proven when the current deployment of every configured environment
contains the merge commit (`releaseStatusForCommit`, with the release checks of
the project):

- `Deployed`: every environment contains it. The wait is done. This is final
  until the server restarts, so a later rollback does not reopen the wait.
- `Merged, not deployed yet`: at least one does not.
- `Merged, checking the deploy`: the first check has not ended. The check runs
  `git fetch` in the background, at most once a minute, and no read waits for
  it.
- `Merged, deploy not visible`: not on github.com, no registered project, no
  release checks, or git could not tell.

The operator can always say "It's deployed". That is about the pull request:
it holds for every deploy wait of the epic for the same one, and the text is
`Deployed, confirmed by you`.

### How a followed pull request stays fresh

The pull request of a `pull-request` row and the target of a `wait` row are
read again by the pull-request sweep (`pull-request-sync-service.ts`, every 60
seconds on a primary dashboard): an open one in every sweep, a closed one
every 15 minutes, a merged one never again. Each is read at most once per
sweep, however many rows name it, and not at all when the sweep already has it
from a listing.

- After a failed read the row keeps its last state with `stale: true`, until
  the next good read. Three failures in a row pause its repository for 15
  minutes. A GitHub quota pause skips the sweep and marks nothing.
- A pull request that only finished epics name is not read. Overdeck knows
  that an epic is finished once it has read it since the server started.
- A merge request is read from the listing of its registered project, which
  holds the open and the recently merged ones. A closed one drops out of it,
  and its row becomes stale. The listing has no pipeline, so the checks of an
  open one are always unknown.

## The epic page (PAN-7139)

`/epics/:key` shows one epic: the answer of `GET /api/epics/:key` with its
conversations. The approved design is `docs/design/workstreams.md`, approach A.
`/epics` without a key shows All workspaces. The files are in
`src/dashboard/frontend/src/components/epics/`:

| File | What it does |
| --- | --- |
| `EpicPage.tsx` | The header, the notices, which panel is open, and the facts. |
| `epicModel.ts` | Pure: the groups, "Open next", the progress, the loops of waits. |
| `epicText.ts` | The words and tones, also for the epic's row in the section. |
| `EpicWorkList.tsx` | The list. A row follows the width of the list (container query), not of the window. |
| `EpicFound.tsx`, `EpicWaits.tsx`, `EpicAttach.tsx`, `EpicRowMenu.tsx`, `EpicConversations.tsx` | One kind of answer each: finds, waits, attachments, marks, conversations. |
| `epicApi.ts`, `useEpic.ts`, `useEpicList.ts` | The requests. `useEpicList.ts` imports nothing from `components/frame`, because the section's hook imports it. |

**Open next.** `epicNext` picks one item, first match wins. A found pull
request and one on a blocked ticket never qualify.

1. A pull request with `ready` and no open wait of its own. The one that most
   tickets and loose pull requests wait for comes first.
2. A conversation with a question.
3. An open pull request with failing checks, then one with requested changes,
   on an item that needs the operator.
4. Any other ticket that needs the operator.
5. The tracker says that the epic is finished.
6. All needed tickets are finished; the epic itself is still open.
7. A blocked item, with what it waits for.
8. Found pull requests that have no answer.
9. The first item that moves by itself.

**Polling.** The page reads its epic every 3 seconds while the search runs,
else every 30. The kept epics are read every 30 seconds, or every 10 while one
has no facts yet after a restart. Nothing is asked per ticket.

**Conversations.** `epicConversations` (`useIssueConversations.ts`) takes a
conversation that is linked to the epic, linked to one of its tickets, or on
this machine in a workspace of either. A ticket's own page can list more: it
also asks the server which conversations wrote its commits, and 40 tickets
would be 40 such polls. A question counts in "N wait for you" on the page and
in the section. The conversation list does not carry every question, so
`useAskingConversations` folds in the pending-input and agent-request feeds.

**Writes.** Every write goes to the routes of the section before this one, or
to `PATCH /api/conversations/:name/issue` for a conversation. Undo sends the
opposite request, with the addresses of the pull requests. By default the page
changes no tracker, because the tracker's own workflow owns the status, and
merging from here is not built yet. "It's deployed" is a button where no deploy is
visible, and a quiet link where Overdeck says that it is not deployed.

**More than a ticket workspace shows.** The page can list several pull requests
of one ticket in one project. A ticket's membership record holds one per project
until #7118 lands, so the ticket's Repositories tab shows only that one.

**Ways in.** "Open epic page" in the issue action menu of an epic
(`openEpicPage` in `lib/issueActions.ts`), "Part of <key>" on a ticket's
Overview and Repositories tabs, and a key field on All workspaces. The
Repositories tab also shows what the ticket's open pull requests wait for; it
is changed on the epic's page.

## One ticket, many repos (PAN-6979)

One ticket's work often already exists as pull requests opened by hand in
several repositories. PAN-6979 gathers them, and the conversations that
worked on them, into one **ticket workspace**: the issue row
(`kind='issue'`) of the ticket's home project. The approved design is
[the PAN-6979 design comment](https://github.com/eltmon/overdeck/issues/6979#issuecomment-7931554125);
its mockup is in `docs/design/ticket-workspaces/`.

**Gather, confirm, adopt.** The gather panel of the issue view
(`components/workspace/GatherTicketWork.tsx`, tab value `gather`) opens from
**Gather PRs by key** in the Repositories tab, **Gather PRs from other
projects** in Overview, and the palette. It runs the read-only
search `GET /api/tickets/:key/work` ("Finding a ticket's work", PAN-6984).
It lists each project's candidate PRs with what matched, its branches
without a PR and its search error. Nothing is preselected, and each project
allows one pick. **Attach** sends `POST /api/issues/:id/members` with
`intent: 'adopt'` and `dryRun: true` and shows the returned plan; only the
second confirmation sends the same picks without `dryRun`. The adopt door
("Adopting existing PRs", PAN-6983) decides the rest, and a refusal shows
its message as the server sent it. Gathered PRs keep their own branch.

**The tracker's own workflow keeps the status.** On Jira, Linear and
Rally, a team's deploy pipeline moves the ticket and QA closes it. So once a
ticket was gathered from existing PRs (its membership record has an adopted
member), Overdeck writes no status for that ticket on its own: not at
adoption, not when a member PR merges, not when the last one merges, not in
`pan done`, at an agent spawn or at close-out, and it posts no "Closed by
Overdeck" comment. One predicate, `trackerOwnsTicketStatus` in
`src/lib/tracker/ticket-status-owner.ts` (it takes the tracker the project
names, also when the code is on GitHub, PAN-7293), guards these writers:
`IssueLifecycle.transitionTo` and `close`
(`src/dashboard/server/services/issue-lifecycle.ts`), `closeIssue`
(`src/lib/lifecycle/close-issue.ts`), the `pan done` tracker step and the
spawn-time transition (`src/lib/agents/spawn-prep.ts`). Dashboard actions
that move an issue go through `IssueLifecycle`, so they skip the tracker
write too: reopen, a board move with tracker sync, and planning start. The
dashboard reopen then answers that the tracker status was left unchanged
(`trackerStatusKept: true`) and keeps the tracker's own status name in the
cache. The commands and dashboard actions whose job is to set tracker state
by hand still write it, because the operator asks for them on purpose: the
dashboard's **Reset**, **Cancel** and **Stop planning** (`/api/issues/:id/reset`,
`/cancel` and `/abort-planning`, through `src/lib/lifecycle/workflows.ts` and
`abortPlanningForIssue` in `src/lib/overdeck/planning-sessions.ts`), `pan
reopen` and `pan admin tracker`. Close-out reports "Tracker status left
unchanged" for such a ticket, and no Definition-of-Done comment is posted. An unreadable
membership record counts as gathered, so Overdeck leaves the tracker alone
when it cannot tell. Close-out still runs its other steps. The merge-status
panel shows that the PRs merged and the tracker's own status beside it. A
gathered GitHub ticket closes by itself after its last merge, once the
close-out delay has passed, and the panel says that Overdeck ran no review or
tests on its PRs (PAN-7123). A gathered GitLab ticket is closed with
`pan close <id>`. A per-project setting
for every ticket is separate work
([PAN-7108](https://github.com/eltmon/overdeck/issues/7108)).

**The Workspaces section.** The left column's Workspaces section
(`components/frame/WorkspacesSection.tsx`, `TicketWorkspacesList.tsx`)
lists the tickets that span more than one project or whose PRs the operator
gathered, in All-projects mode, in one-project mode and with no project. It is
one folded line at the end of the Issues list (PAN-7480), with an amber dot when
a ticket in it needs you. It is always open with no single project, and while
the page of one of its workspaces or epics is on screen. An ordinary issue in one project has a registry row for
its private checkout, but it is listed in Issues only (PAN-7144); its Overview
and the palette (`palette/gatherPrsAction.ts`) open the gather panel in the
issue view, whether or not the ticket has a workspace yet. With
nothing to list the section is not rendered at all. A ticket row shows the key, the title, "N repos · L of N
merged" and one signal: red for failing checks or a stuck agent, amber when
a human must act (needs you, changes requested, ready to merge), blue while
an agent works, emerald once merged, otherwise a neutral rest state. The
section lists the four most recent active tickets and the newest finished
one; **All workspaces · N active** opens `/workspaces`
(`components/workspace/TicketWorkspacesPage.tsx`) with Active and Finished
tabs and a filter, under the same rule and count. In one-project mode it lists only the tickets that
include that project. A ticket is Finished when every member PR merged or
the issue is merged or closed. The rules are in
`components/frame/ticketWorkspaces.ts` and `useWorkspacesSectionRows.ts`.

**Epics in the section (PAN-7139).** Each kept epic is one row, and
`nestEpics` (`ticketWorkspaces.ts`) puts its active ticket workspaces under it.
The rule for active and finished above does not change.

- Epics and tickets are one list, newest first, and an epic counts as one of the
  four rows. Its time is the later of its last opening and its newest ticket.
  The number in "All workspaces · N active" stays the number of active ticket
  workspaces, those under an epic included.
- When an epic was last opened is kept in this browser
  (`overdeck.ui.epicOpenedAt`). It decides only the order, and which epic takes
  a ticket that is in two.
- An epic is open while its page or the page of one of its tickets is on screen.
  The chevron overrules that until the operator goes there or leaves. It shows
  four tickets, the one on screen always among them, then "N more".
- An epic that is finished in the tracker moves to Finished, and its still
  active tickets go back to the list. A finished ticket never nests.
- In one-project mode an epic shows when a workspace of the epic or of one of
  its tickets includes the project, or when one of their keys has a prefix of it.
- All workspaces lists every kept epic above the tickets, because a fifth one
  would have no row in the section.
- After a restart an epic says "Not read yet" until its first read.

**Wording (PAN-7130, PAN-8028).** The text beside the dot is the word for the
state of the issue, as in every list (`useTicketWordOf`, [the
table](ISSUE-VIEW.md#the-words-and-the-times-pan-7616-pan-8028)). The dot says
the rest: blue only with a live pane carrying the issue's token (the derived
state's `agentLive`), muted for a branch ahead of main with no live agent, red
for a failed check or a stuck agent, amber when a person has to act. With no
tracker answer and no live agent or unmerged PR to show instead, the row reads
"Status unknown", muted. A squash merge leaves a branch ahead of main for good,
so leftover commits alone no longer derive `working` once the tracker is unknown
(`derived-issue-state.ts`).
Commits that only store the plan are no unmerged work: such an issue derives
`planned` until somebody starts it (PAN-8011, `branch-work.ts`).

A ticket's row is archived — never deleted — once its workspace folder is
gone, whichever teardown path removed it (close-out, `pan close`, the
closed-issue reaper, or the dashboard-boot sweep below); an archived row is
excluded from `GET /api/workspace-registry` by default, so the ticket leaves
this list and the All-workspaces page as soon as its folder goes, even
without a tracker answer. The row, and the ticket's history, stay reachable
on the issue page.

The section reads `GET /api/workspace-registry` only. Each issue row carries
`memberProjects` (the membership record's keys, home first), `gathered`
(true when any member PR was adopted) and its
`pipeline` badge carries `landedCount`, `requiredCount` and the primary PR's
`checks`, `reviewState`, `mergeable` and `merged`, all from the derived
issue state, so the list makes no per-row members read.

**The issue is the ticket's page (PAN-8029).** A ticket workspace has no page
of its own. What several repositories need is the tab **Repositories** of the
issue view (`components/issue-detail/RepositoriesTab.tsx`): the merge status
(merged count, one row per member blocker with its action, one row per PR that
can merge now), the repository table and the ticket facts. The tab, the gather
panel and what each old address opens are in
[ISSUE-VIEW.md](ISSUE-VIEW.md). Merging happens on the forge ("Merge on
GitHub"); the closure path sees the merge. The folder of an
issue (git state, app, terminals, notes, Timelapse) is the tab **Folder** of its
full page (PAN-8030). **Folder** in Overview and the small button on a Workspaces
row open it, and the old address `/workspace/:id?view=tools` leads there. The
workspace view shows only folders without an issue.

Its data: `GET /api/issues/:id/members` (each member PR's `review` and
`mergeable` since PAN-6979, and `adopted` for a gathered member), the
issue's cost record and the tracker issue. The tab sends no local path except
the members response's `repo`.

**The ticket's conversations** are in the issue's Conversation tab.
`linkedIssueConversations` (`components/issue-detail/useIssueConversations.ts`)
gathers them, one row each:

1. `GET /api/issues/:id/conversations` names the conversation with a reason:
   its link, its commits, its pull request, its review or its cost;
2. the conversation's issue link equals the ticket key, in any letter case
   and from any origin;
3. a conversation of this machine ran in a member's checkout or in a workspace
   of the issue, by the workspace's id or its folder. A sibling path that only shares the prefix does not match;
4. a linked machine's conversation counts through rule 2 only: it is never
   matched by cwd, because its cwd is a path on another machine.

Lane conversations are left out, unless the server names the lane itself.
**Link a conversation** links a local conversation through
`PATCH /api/conversations/:name/issue` (PAN-6985).

## Disk floor and in-flight reservations (PAN-4961)

Below 10 GiB free (`DISK_SAFETY_FLOOR_BYTES` in `src/lib/disk-floor.ts`, equal
to the disk-pressure patrol's prune trigger), an ENOSPC write can zero-fill a
file instead of failing (PAN-1674). A plain "is there 10 GiB free?" check is not
enough: six starts that each pass it at 15 GB free can together write the disk
down to 5 GB, because each check runs before any of them has written anything.
So every disk-heavy phase is admitted against the phases already running.

A workspace costs disk in two phases:

- **Host phase** — the git worktree and the package install. `createWorkspace`
  (`src/lib/workspace-manager/create.ts`) admits it where it used to check the
  floor, and adds the stack phase too when it is called with `startDocker`.
- **Stack phase** — `docker compose up -d --build`, whose `init` service fills
  the `<compose-project>_container-node-modules` volume (about 1.9 GB).
  `rebuildWorkspaceStack` (`src/lib/workspace/rebuild-stack.ts`) admits it after
  its `down -v` teardown, which frees the old volume. Both containerize doors —
  `POST /api/workspaces/:issueId/containerize` (host plus stack) and
  `WorkspaceService.containerize` (stack) — admit before they build.
- **Lane phase (PAN-5094)** — a `pan lane start` worktree is the same kind of
  disk-heavy phase. `admitLaneDisk` (`src/lib/lanes/disk.ts`) admits it at the
  lane's lanes root; `launchLane` calls it for a lane on this machine and
  `launchOwnedLane` for one on the owner machine a `--machine` launch runs on.
  Bytes reserved: `max(estimateWorkspaceDiskCost(project).hostBytes, 2 GiB)`
  for a launch that creates a new worktree, 0 for `--reuse` or role `play`
  (still checked, never bypassed). The label is `lane:<run>/<key>/<role>`.

A phase is admitted when

```text
available − in-flight reserved bytes − own cost ≥ 10 GiB
```

`reserveDiskFloor` decides this under a cross-process lock and, on admission,
writes a reservation file to `~/.overdeck/disk-reservations/<uuid>.json`
(`{ pid, bytes, label, path, createdAt }`). The file is a lease, not stored
status: the phase deletes it when it returns, success or failure, because from
then on `statfs` sees the real bytes. The holder renews the file's mtime every
60 s. The next admission deletes a reservation whose pid is not running or whose
mtime is older than 10 minutes, so a crashed process or a pid reused after a
reboot stops counting, while a long install never expires. If the ledger
directory cannot be created, listed, locked or written, admission refuses —
ignoring it would let concurrent starts all pass the plain check. If `statfs`
itself fails, admission admits (there is nothing to compare). Every refusal
starts with `Disk low — new workspace starts are held`.

Admission covers space taken by other setups; a plain re-check covers space
lost since admission. `createWorkspace` re-checks the floor before the root
package install, before each polyrepo per-repo install, and before its
`docker compose up`. An install-time hold returns `success: false` and keeps the
`setup-incomplete` marker, so a retry resumes the setup (PAN-4171).

The cost of a phase comes from `estimateWorkspaceDiskCost`
(`src/lib/workspace/disk-cost.ts`), measured from what is already on the
machine and memoized per project for 6 hours (a release invalidates the memo):

- host bytes = the blob sizes from `git ls-tree -r -l HEAD` plus the bytes of
  single-link files in the newest finished sibling's `node_modules` (bun
  hardlinks from its cache, so `du` overstates by gigabytes);
- stack bytes = the largest finished sibling stack in `docker system df -v`
  (its volumes plus its images' unique size); with no sibling stack, the largest
  compose-project volume group on the host, at least 2 GiB; when Docker cannot
  be read, the 2 GiB seed (the host seed is 0.5 GiB). A project with no
  `compose_template` has no stack cost.

Over-counting is the safe direction: while a phase runs, part of its
reservation is already written and counted twice, which can refuse a start that
would have fit but never admits one that does not. The ledger assumes the
workspaces and Docker's data root share one filesystem; if they do not, the sum
over-counts in the same safe direction.

Planning builds no stack. A planning session creates its workspace without
`startDocker`, and the spawn-time stack gate returns at once for the plan role.
The stack is built when the work agent starts: the work-start hold is described
in [PIPELINE-GATES.md](PIPELINE-GATES.md) ("Disk-low hold").

## User-facing surfaces (PAN-5233)

`backfillIssueWorkspaces()` enrolls *every* `feature-*` worktree as a
`kind='issue'` row, and Session Vault / `pan workspace new` inside a managed
session write rows the operator never asked for either. The rows are correct
and stay — they own the memory homes — but the user-facing surfaces default to
what the operator made:

- The Workspaces rail is the left column's Workspaces section
  (`components/frame/WorkspacesSection.tsx`, PAN-5293), at the end of Issues.
  It lists the kept epics and the tickets that span projects or were gathered
  first, in every mode (see "One ticket, many repos" above). With a project selected, the
  project's other rows follow: active rows (favorites, then most recent),
  then an **Archived (N)** expander. The rules below filter those other
  active rows only; the expander lists the project's archived rows except
  ordinary issues, which close-out archives by the hundred. With no row at
  all the section is gone (PAN-7144).
- The Workspaces section's non-issue rows and the Cmd-K `workspaces` scope list
  `origin === 'operator' || isFavorite`, sharing one exported predicate
  (`isUserFacingWorkspace`) so the two cannot drift. The row type and the
  helpers (`WorkspaceRegistryRow`, `isUserFacingWorkspace`, `isRailWorkspace`,
  `sortWorkspaces`) live in `components/frame/workspaceRows.ts`. A
  pipeline issue worktree, a Session Vault scratch row, and an agent-made
  scratch row are all `origin !== 'operator'` and stay out unless favorited.
- The rail additionally drops a non-favorited `main` row (`isRailWorkspace`):
  the project switcher already represents each primary checkout, and every main
  row is named `main`, so listing them repeated each project as an
  indistinguishable row. They stay in Cmd-K, labelled with the row's
  `projectName` (a list-DTO field the route fills from the `projects` table,
  falling back to the project key), and open from the **Main checkout**
  button on the project's Home.
- There is no pipeline-worktree count row any more — a non-operator row
  stays out of both surfaces entirely rather than collapsing behind an
  expandable count (the PAN-3286 `WORKSPACES_PIPELINE_EXPANDED_KEY` toggle is
  gone). Favoriting a row is the only way to pin a non-operator workspace to
  the rail or Cmd-K.
- This is **presentation only** — the API still returns every kind and
  origin, and issues stay reachable through Projects, the Issues scope and
  the pipeline views.

The project's Home also shows that project's merge train card (PAN-4753),
after the settings disclosure, at the DOM id `merge-train`; the disclosure's
**Merge train ↓** link scrolls to it. See [MERGE-TRAIN.md](MERGE-TRAIN.md).

## Workspace-addressed memory recall (PAN-3286)

`pan memory status` and `pan memory summary` resolve a workspace three ways, in
precedence order: `--workspace <id|name>`, an issue positional, then the
workspace owning the current directory. With none resolvable they exit non-zero
naming all three modes. The issue positionals still exist — they became
*optional*, and their output for a positional invocation is unchanged.

- `pan memory status --history <n>` prints the current status, then archived
  statuses newest-first with the timestamp recovered from each archive
  filename (`MemoryStatus` itself carries no timestamp). `n` is capped at 50,
  but `commitStatusRollup` prunes the on-disk archive to its three most recent
  entries, so a larger `n` returns whatever is retained.
- `pan memory timeline [--workspace <ref>] [--days <n>] [--limit <n>]` prints
  observations oldest-first; `--days` counts today as day 1 and defaults to 7.
- `pan memory read <path> [--from <n>] [--lines <n>]` prints a file from the
  workspace's memory home. `<path>` is relative to that home; absolute paths,
  `../` traversal, and symlinks whose real target escapes the home are all
  refused with a non-zero exit, so `~/.claude` JSONL session files are
  unreachable by construction (D-9). Containment reuses
  `src/lib/memory/pin-path.ts` rather than re-deriving the check.

## SessionStart briefing (PAN-3286)

`POST /api/memory/session/start` returns a rendered `briefing` — current status,
a digest of recent observations, and pinned-doc titles — which
`sync-sources/hooks/events/session-start.ts` emits as SessionStart
`additionalContext`. Composition reads local files only: no LLM call and no FTS
query, bounded by `SESSION_START_MEMORY_BUDGETS` in
`src/lib/memory/session-briefing.ts` (a constant deliberately separate from the
prompt-time budgets). Delivery is at most once per session id, claimed by an
exclusive-create marker at `rag-runs/injected-<sessionId>.json`. Every failure
path returns the previous briefing-less response.

Because Claude Code reads a single JSON object from a SessionStart hook's
stdout, the hook concatenates the briefing with the post-compaction note into
one `additionalContext` rather than printing two objects.

### What a compacted session gets back (PAN-7458)

A compaction keeps the system prompt, so the role and the rules survive by
themselves. Two hooks add the rest, only in a session Overdeck launched
(`OVERDECK_AGENT_ID` set) and never in a bare conversation:

- `sync-sources/hooks/events/pre-compact.ts` prints instructions for the summary.
  They ask for an "Open work" section: role, issue, task and next step, promises
  not yet kept, open questions and decisions, the background work still awaited,
  and in the Flywheel conversation the last `flywheel-tick:` line.
- `sync-sources/hooks/events/session-start.ts`, on `source: compact`, adds these
  lines after the post-compaction note and before the briefing: keep the
  promises the summary lists; the path of `planning-prompt.md` or
  `initial-prompt.md`; for a work agent, the `pan task next` and `pan task show`
  commands; for the Flywheel, how to find its next tick and which part of its
  skill to read again.

The hooks point at durable records instead of copying them, so they work with
the dashboard down. Keep the added lines under 2,000 characters: Claude Code
replaces an `additionalContext` over 10,000 characters with a file path and a
preview.

## Agent git and gh refusals (PAN-5698)

The agent `git` shim refuses `rebase`, state-moving `stash` and `reset --hard`
in the agent's worktree, and refuses `commit`, `push`, `merge` and
`cherry-pick` from a worktree that is off its expected branch (PAN-4337). It
also refuses destructive pushes, and the agent `gh` shim refuses merges,
releases and deletes. The rules live in
`src/lib/launcher-git-guard-destructive.ts`; `buildGitGuardLines` in
`src/lib/launcher-git-guard.ts` splices them into the shims at launch.

`git push` from an agent pane is refused when it (PAN-7128: in a repository whose project sets
`push_policy: operator`, every `git push` and `gh pr create` is refused, since only the operator
pushes there and items close on their local commit):

- forces: `--force`, `-f` (also in a cluster such as `-fu`) or a `+` refspec;
- uses `--force-with-lease` with any destination other than the worktree's
  current branch, or when that branch is the default branch. `pan done`
  pushes a rebased feature branch this way from the agent's pane, so the lease
  to the agent's own branch stays allowed (`pan sync-main` pushes from the
  dashboard server, outside the shim);
- updates the remote's default branch. The shim reads it from
  `refs/remotes/<remote>/HEAD`, then `refs/remotes/origin/HEAD`; when neither
  is set, both `main` and `master` count as the default branch;
- deletes a remote branch (`--delete`, `-d`, `:<branch>`), or uses `--mirror`,
  `--prune`, `--all`/`--branches`, a wildcard refspec or
  `push.default=matching`;
- names a branch without `:<dst>` (or names no refspec, which pushes the
  current branch) that is the default branch, or that git maps to it through
  `push.default=upstream` (the branch's upstream) or a `remote.<name>.push`
  refspec;
- passes an option the shim does not list exactly. Git accepts unique
  prefixes of long options (`--forc`), so the shim trusts exact tokens only;
- sets `remote.*`, `push.*` or `branch.*` with a global `-c`.

These rules apply to a push from the agent's worktree and from any other
checkout of the same repository (the same `git rev-parse --git-common-dir`),
such as the primary checkout. Pushes in unrelated repositories, such as a test
fixture's temp repository, pass through. `pushPlanArtifacts`
(`src/lib/overdeck/plan-artifact-commit.ts`), which pushes `.pan/`-only commits
to the plan home's default branch for `pan backlog write-sequence`, `pan
orders` and `pan scope`, sets `OVERDECK_PAN_GIT_OP=1` on its pushes because it
runs from agent panes too.

In every role except `ship` (the merge-specialist identity; there is no
release role), the `gh` shim refuses `gh pr merge`, every `gh release`
subcommand, `gh repo delete`, `gh api` whose effective method is DELETE
(`-X DELETE`, `-XDELETE`, `--method delete`, `--method=DELETE`), and the `gh
api` calls that merge or release by another route: `pulls/<n>/merge`, `merges`,
`releases` and the GraphQL merge mutations. It finds the command the way `gh`
does, so leading flags (`gh -R <repo> pr merge`) do not hide it, and it refuses
`gh` aliases (PAN-6861). The full list, and the routes it cannot close, are in
[AGENT-ISOLATION.md](AGENT-ISOLATION.md#what-the-gh-shim-refuses-and-what-it-cannot-pan-6861).
`OVERDECK_GH_METERED=1` does not skip the check. Conversations are operator sessions, so their `gh` shim refuses
none of these.

In agent panes and conversations alike, the `gh` shim also refuses watch modes
(`gh run watch`, `gh pr checks --watch`) and the same read-only call within 30
seconds (PAN-6698). See "The `gh` shim's polling limits" in
[AGENT-ISOLATION.md](AGENT-ISOLATION.md#the-gh-shims-polling-limits-pan-6698).

Overdeck's own merge and rebase pushes run in the dashboard server, outside
any agent shim. Like the rest of the guard, these are PATH shims, not a
sandbox: an absolute `/usr/bin/git` or `/usr/bin/gh`, `OVERDECK_PAN_GIT_OP=1`,
and `--git-dir`/`GIT_DIR` bypass them. GitHub branch protection is the
control that holds for every client, so `pan doctor` prints a
`Branch protection` row. For each distinct `github_repo` it reads, with GET
calls only, the default branch, that branch's `protected` flag and the
rulesets that apply to it, and warns when neither protects the branch or when
the repository cannot be read (`src/cli/commands/doctor-branch-protection.ts`).

## Commit attribution (PAN-5281)

Every `git commit` an Overdeck session makes ends with one trailer naming the
session, unless the commit's repository belongs to a project with
`commit_trailers: false` ([below](#turning-trailers-off-for-a-project-pan-6715)):

- an agent commit carries `Overdeck-Agent: <agent id>` (the value exported as
  `OVERDECK_AGENT_ID`, for example `agent-pan-5185`);
- a conversation commit carries `Overdeck-Conversation: <conversation session
  name>` (the value exported as `OVERDECK_CONVERSATION`, for example
  `conv-20261113-6031`).

The `git` shims on the session's PATH add the trailer, and the id is written
into the shim at launch, so a changed environment variable cannot change the
attribution. The agent git shim (`buildGitGuardLines` in
`src/lib/launcher-git-guard.ts`) adds `Overdeck-Agent`. Conversations get a
trailer-only `git` shim beside their `gh` shim (`buildConversationShimLines`)
that adds `Overdeck-Conversation` and refuses nothing. An agent launched from
inside a conversation drops the conversation's guard dir from PATH, so its
commits carry only `Overdeck-Agent`. Each shim passes
`-c trailer.<key>.ifexists=addIfDifferent` and `-c trailer.<key>.ifmissing=add`
for that one call, so `git commit --amend` never adds a second copy and a
configured `trailer.ifmissing=doNothing` cannot drop the trailer.

Only `git commit` is stamped: `merge`, `cherry-pick`, `revert`, `rebase` and
`am` are not changed, and a cherry-picked or rebased commit keeps the trailers
its message already has. No git hook is used, so repository hooks
(`core.hooksPath`, husky) are untouched.

These commits are not attributed: commits made with `OVERDECK_PAN_GIT_OP=1`
(the bypass `pan`'s own git operations use), through an absolute
`/usr/bin/git`, through a git alias for `commit`, or with git older than 2.32
(no `commit --trailer`; the launcher probes for it once). Remote (Fly) agents
are not attributed either.

`listAttributedCommits` in `src/lib/git/attributed-commits.ts` reads the
trailers back: it lists a session's non-merge commits reachable from `HEAD`,
newest first, with each commit's files, status and line counts.

### Turning trailers off for a project (PAN-6715)

Set `commit_trailers: false` on a project in `projects.yaml` to stop both
trailers for every one of its repositories:

```yaml
projects:
  work-api:
    name: Work API
    path: ~/work/api
    commit_trailers: false
```

- **Per target repository, at commit time.** The decision is made by the
  shim from the commit's *target* repository (resolved through `-C`, a linked
  worktree, or a subdirectory), not from the conversation's project or
  working directory, because a conversation can commit in any repository.
- **Launch-time list, commit-time match.** `projects.yaml` is read once when
  the launcher is generated: the launcher turns each opted-out path into its
  canonical common git dir, and the shim compares the commit's target against
  that baked list at commit time. A running session keeps the list it was
  launched (or resumed) with — a change to `commit_trailers` takes effect for
  sessions started or resumed after the change, not for one already running.
- **Both trailers.** The opt-out covers `Overdeck-Agent` and
  `Overdeck-Conversation`, since both write Overdeck metadata into the
  project's history.
- **Fails closed.** When `projects.yaml` cannot be read, every repository is
  treated as opted out for that launch (`'all'`), so a broken config never
  widens trailer coverage.
- **Not covered:** a repository that is not registered as an Overdeck project
  (register it to opt out); secondary target paths added with
  `pan project add-target`; trailers already in existing commit history; and
  the `Item:` trailer `pan task done` writes, or the `Co-Authored-By` lines a
  harness adds — neither is an Overdeck-Conversation/Overdeck-Agent trailer,
  and this setting does not touch them.

## Wrapper-repo git posture (polyrepo projects)

For a `workspace.type: polyrepo` project (PAN-2948), the workspace *root* is
an Overdeck-created wrapper repo with no remote, whose `.gitignore` excludes
the real code sub-repos (e.g. `fe/`, `api/`) — no review-path git operation
may run at that root (`docs/REVIEW-AGENT-ARCHITECTURE.md`, "Polyrepo
workspaces (PAN-2948)"). Workspace creation runs its `git init`
(`initPolyrepoWorkspaceGitAsync`, PAN-6735) before any agent launches, so the
sandbox write-denies the wrapper's git dir. For a workspace created that way,
host git never runs through a wrapper `.git` an isolated agent could have made.
A workspace created before PAN-6735 got its wrapper `git init` only at planning
completion, so its wrapper `.git` may be one an agent made, and planning
completion still commits there when the members resolve
(`docs/AGENT-ISOLATION.md`).
Planning completion (`commitCompletePlanningWorkspaceGit`,
`src/lib/overdeck/planning-workspace-git.ts`) writes a missing wrapper
`.gitignore` from the project's `workspace.repos[].name` before it stages
anything, and never writes through an existing or dangling `.gitignore`
symlink (`lstat`, never followed). It also never runs `git init` at a root
whose `.gitignore` is still missing or is a symlink; it skips that commit
with a warning instead of leaving a repository with zero commits and every
member untracked, which blocked the work agent's start and `pan done` with
"uncommitted changes" (PAN-6135).
The wrapper tracks its `.gitignore` and any planning
artifacts the planning commit stages there, while all code lives in the
sub-repos. The wrapper's HEAD moves only for planning commits and the
`.gitignore` heal commit below, never for code, so anything that snapshots it
as a review anchor still reports "no drift" (`git-utils.ts`'s
`snapshotWorkspaceHeads` doc comment; `project-repos.ts`'s `degradedPolyrepo`
field). The invariant this domain's `workspaces.path` column must respect:
**the wrapper repo's HEAD is workspace metadata (where the worktree lives on
disk), never a review anchor** — anchor/drift comparisons belong to the
composite sub-repo snapshot, not to the wrapper. `WorkspaceRow.isGitRepository`/
`branchName`/`parentBranch` describe the workspace root as Overdeck sees it on
disk; they are not, and must never be promoted to, a review signal for a
polyrepo project.

The wrapper `.gitignore` also lists Overdeck's own runtime and sync output,
since the wrapper is a separate git repo from the sub-repos and never
inherits their ignores: the sub-repo dirs, `.overdeck/`, `.devcontainer/`,
`dev`, and every entry of `OVERDECK_PROJECT_GITIGNORE_ENTRIES` and
`OVERDECK_WORKSPACE_ROOT_SYNC_ENTRIES` (`src/lib/workspace-sync-paths.ts`) —
the skills merge, the agent template (`.mcp.json`), Hume config
(`.hume-config`) and env (`.env`) all land at the workspace root. A wrapper
created before PAN-5199 predates these entries; `spawnIssueAgentForRoute`
heals it with `healPolyrepoWorkspaceGitignoreAsync` before the dirty-workspace
check on every start, committing the missing entries into the wrapper's
`.gitignore`. A heal whose commit cannot land (a blocked pre-commit hook, a
race with a concurrent start) restores the original `.gitignore` from `HEAD`
rather than leaving a half-written file. Independently of the heal, the start
gate (`isOnlyOverdeckRuntimeWorkspaceChanges`) accepts an *untracked* sync
path only inside a confirmed polyrepo wrapper; it still refuses a tracked or
staged edit to one of those paths and every other untracked path. In a
single-repo project the predicate still refuses every sync path, but such a
workspace never shows them to it: the worktree exclude file described below
hides them.

### Sync output in single-repo workspaces (PAN-5395)

Overdeck writes seven paths into every single-repo workspace's `.claude/`:
`.claude/skills/`, `.claude/agents/pan-*.md`, `.claude/settings.json`,
`.claude/settings.local.json`, `.claude/mcp.json`,
`.claude/.overdeck-manifest.json` and `.claude/.caveman-variant`.

`ensureWorkspaceSyncExclude` (`src/lib/workspace-manager/sync-exclude.ts`)
hides them in a `sync` block of the worktree exclude file
(`<gitdir>/info/overdeck-exclude`, `src/lib/git/worktree-exclude.ts`). It
runs:

- on all three local creation paths: `createWorkspace` (projects with a
  `workspace:` block), and in `pan workspace create` the `workspace_command`
  path (only when `<project>/workspaces/feature-<id>/.git` exists, because the
  script may build a folder of several repositories) and the plain worktree
  path (PAN-7728);
- in `pan start`, for an existing workspace, before its sync with `main`, which
  would otherwise commit the files to the feature branch (PAN-7728);
- in the dashboard start gate, before the dirty-workspace check.

The start gate reads git status through the environment
`resolveStartGateGit` pins, and that environment holds a copy of the
worktree's `core.excludesFile` from the moment it was resolved. So after a
write, `hideStartGateSyncOutput` (`src/lib/workspaces/start-gate-git.ts`)
resolves it again; without that, the first start after the write is refused.

The hide covers the start gate, the `pan done` preflight and the approve
gate, and `git add -A` skips the files.

It never writes the common `info/exclude`, so the primary checkout is
untouched. It turns on `extensions.worktreeConfig` in the repository config.

Tracked sync files (a project that commits `.claude/settings.json`) and
every other untracked path still refuse the start.

A new project file at one of the seven paths (for example a first
`.claude/settings.json`) is hidden too, and must be added with `git add -f`.

## Edit workspaces (PAN-5191)

The file explorer never writes a project's primary checkout. Its first save or
file action on a `project:<key>` root creates an **edit workspace**: a
`scratch` row on a `scratch/edit-<MMDD-HHMM>[-n]` branch, made through
`resolveWorkspaceCreateIntent` + `performWorkspaceCreate` as an isolated
worktree under `workspaces/scratch-edit-*`, cut from `origin/<default branch>`.

**Reuse rule.** Unless the operator asks for a new one, `beginEdit` takes the
project's edit rows newest first and reuses the first whose root still
resolves and whose branch has no PR or an open PR. A failed PR lookup counts
as no PR. Calls are serialized per project, so two concurrent saves share one
workspace.

**How an edit workspace ends.** It ends in one of three ways, and each removes
it (worktree, local branch and registry row):

- **Merge** squash-merges its PR, then removes it with its remote branch.
- **Discard** force-removes it, optionally closing its PR; the remote branch
  survives only while its PR stays open.
- **Send through pipeline** removes it after its commit is pushed as
  `feature/<issue>`; PR adoption then creates `workspaces/feature-<issue>`.

The edit-workspace routes refuse any other scratch workspace with
`NOT_AN_EDIT_WORKSPACE`, so a `pan workspace new` scratch row is never touched.

## Workspace UI containers start on demand (PAN-6449)

Every feature workspace used to start a ~1.3 GB Vite frontend and a ~200 MB
server at creation, whether or not anyone opened the workspace UI. With
dozens of workspaces open at once that holds several GB nobody is using and
can starve the quality-gate admission queue (`resources.quality_gate_slots`)
of memory. Workspace creation now starts only the `dev` container; the
others start on demand.

**Which services, and why not `dev`.** `init-perms`, `init`, `frontend` and
`server` carry `profiles: [ui]` in
`infra/.devcontainer-template/docker-compose.devcontainer.yml.template`.
`dev` is never profiled: a stack with zero running containers fails the
spawn gate's health check, so something must always be up for a workspace
to count as healthy.

**Every starter goes through one door.** `ensureUiContainersRunning`
(`src/lib/workspace/stack-restore.ts`) is the only code that ever runs
`docker compose --profile ui up -d --build`
(`startWorkspaceUiProfile`, `src/lib/workspace-manager/docker.ts`). It runs
inside the per-workspace stack lock, starts an idle-stopped or manually
stopped `frontend`/`server` by name first, and only creates the whole `ui`
profile — which re-runs `init` — when a `ui` service has no container at
all. Every caller below reaches it the same way:

| Starter | Path |
| --- | --- |
| The wake host (a stopped frontend's URL opened in a browser) | `runWake` → `wakeWorkspaceStack({ ui: true })` |
| The Command Deck's start-app action (`POST /api/workspaces/:issueId/wake`) | same wake coordinator, trigger `dashboard` |
| `pan workspace up <ISSUE> --ui` | `workspaceUpCommand` → `wakeWorkspaceStack({ ui: true })` |
| A test-role agent spawn (the agent runs browser UAT against the app) | `assertWorkspaceStackHealthyForSpawn` → `ensureUiContainersRunning` directly, never the full wake door, so a manually stopped unrelated container (for example MYN's `api`) is left alone |
| A batch UAT stack (`src/lib/cloister/uat-stack.ts`) | every compose call (`up`, `down`, `ps`, `config --services`, `logs`) carries `--profile ui` |
| `POST /api/workspaces/:issueId/stack/start` | `requestWorkspaceWake(issueId, 'dashboard', { fresh: true })` — never a bare `docker compose start`, which creates no container, nor an unconditional `up`, which would re-run `init` outside the stack lock |

`pan workspace up <ISSUE>` without `--ui` is unchanged: it still starts an
idle-stopped `frontend` or `server` because they already exist, through the
same restore-then-wake path as any other exited wakeable container. Only
`--ui` creates missing UI containers.

**Every teardown and stop/restart includes the profile.** `stopWorkspaceDocker`,
`pan workspace rebuild`'s pre-render teardown, every `-f`-scoped batch UAT
compose call, and `POST /api/workspaces/:issueId/stack/stop|restart` all
build their argv through `workspaceComposeArgs(..., { ui: true })`
(`workspaceStackActionArgs` for the stack stop/restart route), so a started
`frontend`/`server` comes down or restarts with the rest of the stack. The
project-name-only fallback path (used when `.devcontainer/` is already gone)
stays unprofiled: a `-p`-only `down` already removes a project's containers
by label, profiled or not.

**Rebuild never starts the ui profile.** `pan workspace rebuild`'s
pre-render teardown tears the `ui` profile down along with `dev`, but the
post-render `docker compose up -d --build` that brings the stack back stays
unprofiled. The UI comes back only on demand — through the wake host,
`pan workspace up --ui`, or a test spawn — never automatically from a
rebuild.

**Opting in.** A project adds `profiles: [ui]` to the services in its own
compose template that it wants started on demand, the same way Overdeck's
own template does. Never put a service the spawn gate's health check
depends on (a container-gate service) behind the `ui` profile — see "why
not `dev`" above.

## Idle workspace containers (PAN-5250)

A workspace's Vite frontend holds about 1.3 GB whether or not anyone has the
app open. The idle stop stops a workspace's `frontend`, `fe` and `dev`
containers after 20 minutes unused, **even while its work agent runs**: a live
work agent alone does not keep them running.

**Where it runs.** `src/dashboard/server/services/stack-idle-stop-service.ts`,
started and stopped by `startStackReclaimService` / `stopStackReclaimService`
(the PAN-5623 memory reclaim service), so it runs in the primary dashboard
only. It polls every 60 s and shares that service's pane inventory, gate queue
and verification reads. The pure rules are in
`src/lib/workspace/stack-idle-stop.ts`.

**Candidates.** A workspace row that is not `kind: 'main'`, has an issue id, an
existing path, a registered project with the idle stop enabled, and a compose
project from `tryComposeProjectNameForWorkspace`. Its targets are the running
containers with that exact `com.docker.compose.project` label whose
`com.docker.compose.service` is an idle-stop service. Containers are never
matched by name pattern.

**In use.** A candidate is in use, and its idle clock is cleared, when any of
these reasons holds (first match wins):

| Reason | Fact |
| --- | --- |
| `pinned` | `<workspace>/.overdeck/stack-pin.json` exists (even unparsable) |
| `test-agent` | a live pane for the issue has role `test` or `uat` |
| `verification` | the verification worker is active or a dispatch is owed |
| `gate-queue` | a gate-queue owner or waiter belongs to the issue |
| `merge` | the issue holds its project's merge slot, or its journal's newest `merge.attempted` has no later `merge.completed`/`merge.failed` and is under 2 hours old, or its journal is unreadable (PAN-5834) |
| `probe-unknown` | the usage probe could not read a target |
| `exec-session` | a target has a running exec session |
| `browser` | a target has an inbound connection |

An unclosed `merge.attempted` older than 2 hours stops counting, because some
merge exits (a deferred verification, a dropped queue head, a crash, a failed
UAT batch promote, a strike merge) never journal a closing entry.

A live `work`, `review`, `plan`, `worker`, `strike` or `conversation` pane is
not a reason. The usage probe (`src/lib/workspace/stack-usage-probe.ts`) runs
one `docker inspect --format '{{.Name}}\t{{.State.Pid}}\t{{len .ExecIDs}}'`
for all targets, then reads each container's `/proc/<pid>/net/tcp` and `tcp6`
from the host. An inbound connection is an `ESTABLISHED` row whose local port
the container also listens on and whose peer is not loopback, so healthchecks
and in-container tools never count. A Docker healthcheck is itself a short exec
session: a poll that samples one resets the clock, which only delays a stop.
The probe is Linux only; elsewhere every container reads `probe-unknown` and
nothing is stopped.

**Clock.** An in-memory map, issue id to the first poll that saw the workspace
not in use. Any in-use poll clears it, so a new browser connection restarts the
20 minutes. A dashboard restart clears every clock.

**Stop sequence.** For a due workspace, inside the stack lock
(`<workspace>/.overdeck/stack-reclaim.lock`, 5 s timeout; a busy lock skips the
workspace this poll): re-list running containers and require the same ids,
state, compose project and services; re-read pins, panes, queue, verification,
the merge slot and journal, and the usage probe; read container memory. Then
journal `stack.reclaimed` with `source: 'stack-idle-stop'` and
`data.reason: 'idle'` (plus `containers`, `containerIds`, `services`,
`composeProject`, `memoryBytes`, `idleMs`), read the journal back, and only
then `docker stop` each target by id. One activity entry
`stack-idle-stopped: <ISSUE>` names the containers, the minutes, the memory
freed and the restart command. Any unreadable fact, including an unreadable
merge queue, stops nothing.

**Open reclaim is a union.** `openStackReclaim` merges every `stack.reclaimed`
entry after the newest `stack.restored`, with their distinct reasons (an entry
without `reason` is a memory reclaim, `gate-starvation`). A `stack.evicted`
entry (PAN-6752) counts as open too, with the reason `evicted` (PAN-8174): that
stack was stopped on purpose, and its next user gets it back. Only
`stack.restored` closes. The restore door
starts the whole union. Which trigger restores which reason:

| Trigger | Restores |
| --- | --- |
| `turn` (a `work`, `strike`, `test` or `uat` agent of the issue is working or mid-turn, PAN-5623 restore poll; plan, review, worker, conversation and role-less panes never trigger it, PAN-5864) | only an open reclaim that includes `gate-starvation`; then the whole union |
| `spawn` (any role except review) | any open reclaim |
| `verification` (verification start, polyrepo post-rebase merge verification) | any open reclaim |
| `operator` (`pan workspace up`) | any open reclaim, then every other exited wakeable container; `--ui` also creates missing ui-profile containers (PAN-6449) |
| `browser` (a waking request on the app URL, PAN-5649) | any open reclaim, then every other exited wakeable container, then creates missing ui-profile containers (PAN-6449: the wake host always asks for the ui) |
| `dashboard` (**Start and open the app** in the issue's Test stack, PAN-5649) | same as `browser`: always creates missing ui-profile containers too (PAN-6449) |

The restore door starts a journaled container when its service is reclaimable
(`api`, `fe`, `frontend`, `server`) or equals the service its reclaim entry
recorded, so an idle-stopped `dev` restarts. It never reads the current
idle-stop config, so changing the config never strands a stopped container.

**A stack without containers is created again (PAN-8174).** The stop gives the
network of an older stack back (see [below](#the-networks-of-workspace-stacks-pan-8174)),
and that takes the containers away. When a container that the reclaim names is
gone, or a container of the compose project is in the state `created` (it never
started; a database can stay so after a partly failed `up`), the restore door runs `startWorkspaceStack` (`src/lib/workspace-manager/docker.ts`):
the stack's own networks, then `docker compose up -d` without `--build` and
without a profile. It connects the proxy again, starts the named containers that
`up` left stopped and journals `stack.restored` with `recreated: true`. Only the default services start; the `ui` profile comes
back through `--ui`, the app URL or the dashboard, as in the table. When the
creation fails, the reclaim stays open and nothing is journaled, so the next
user tries again. The restore door never evicts another stack. Until then a
status read with `reclaimAware` (`pan status`, the workspace data) calls the
missing stack no fault; the reads that gate a start stay strict.

**Pins.** `pan workspace pin <issue>` writes
`<workspace>/.overdeck/stack-pin.json`; `pan workspace unpin <issue>` removes
it. A pin holds the idle stop, the PAN-5623 memory reclaim, the old reaper
and bridge-pool eviction (PAN-6752). Pinning does not start a stopped stack.
A pin says nothing about the folder: that is
[`pan workspace keep`](#the-records-of-a-removed-folder-pan-7991).

### The networks of workspace stacks (PAN-8174)

Docker's own address pool has room for about 31 bridge networks on the whole
host. A workspace stack does not need that pool. Before Overdeck runs
`docker compose up` for a new stack, `prepareStackNetworks`
(`src/lib/workspace/stack-subnets.ts`) creates the stack's plain networks with a
/26 subnet (61 usable addresses) and the two labels by which Compose takes a
network as its own. The subnet comes from these ranges, in this order:

1. `10.213.0.0/16`
2. `10.87.0.0/16`
3. `172.16.0.0/16`

A subnet that overlaps a host route, a host interface, a Docker network or one
of Docker's pools is skipped. The default route and the two `/1` routes of a VPN
that carries all traffic do not count. On Linux the main route table is read;
elsewhere only the interfaces. A network that is external, that has settings of
its own in the compose file or that exists already is left alone. Preparation
never fails a start: when it cannot create a network, it logs a warning and
Compose takes one from Docker's pool, as before. A stack that is started with the
workspace's own script (`./dev all`) gets no preparation; its network comes from
the pool until the stack is created again.

**What counts as a pool network.** A bridge network uses Docker's pool when its
IPv4 subnet lies in one of the pools: the ones in `daemon.json`, or that
`docker info` reports when the file cannot be read, else
`172.17.0.0/16` to `172.31.0.0/16` and `192.168.0.0/16`. The bridge-pool patrol,
`pan doctor`, the refusal record, the release after a stop and the eviction
below all count only these networks.

**A stop gives a pool network back.** After the idle stop or the memory reclaim
has stopped the last container of a stack, `releaseStoppedStackNetworks`
(`src/lib/workspace/stack-network-release.ts`) runs inside the same stack lock.
When the stack has a pool network, no container that runs, restarts or is
paused, and no running container of another stack on one of its networks, it
runs `docker compose -p <project> down --remove-orphans` without `-v`, so volumes
and their data stay, then disconnects the proxy and removes the networks. A stack
on its own subnet keeps its network and its containers. An older stack therefore
moves to its own subnet the next time somebody uses it. A release that fails is
logged and does not change the result of the stop.

### Freeing a network for a new stack (PAN-6752)

Older stacks hold a network from Docker's pool until they stop, and networks of
other tools stay in it. When a stack could not get a subnet of its own and the
pool is full, Docker refuses its network with "all predefined address pools have
been fully subnetted".

When `rebuildWorkspaceStack` (`src/lib/workspace/rebuild-stack.ts`; the spawn
gate, `pan workspace rebuild`, verification and self-heal all use it) gets that
refusal from `docker compose up`, it records the refusal in
`~/.overdeck/cache/docker-bridge-pool-refusal.json` and brings down one stopped
workspace stack of another issue (`src/lib/workspace/bridge-pool-eviction.ts`),
then runs `up` once more. A stack qualifies only when all of these hold:

- it is a workspace stack of any project, named `<prefix>-feature-<issue>`;
  swarm slot stacks (`-slot-<n>`) and UAT stacks never qualify;
- it owns a pool network (see above) and has containers, none of them running,
  restarting or paused;
- no running container of another stack is on one of its networks; the proxy
  `overdeck-traefik` does not count (PAN-8269);
- its issue resolves to an existing workspace whose own compose project it is,
  and that workspace is not pinned;
- every live agent pane of the issue is `idle` or `done` (PAN-8174), and the
  issue is not merging. A pane that is `working`, `blocked` or `unknown` keeps
  the stack.

Any fact that cannot be read means no eviction. The longest idle stack goes
first: the one whose newest container `State.FinishedAt` is oldest. Eviction
takes that stack's lock (5 s timeout), re-checks its containers and agent
panes, runs `docker compose -p <project> down --remove-orphans` without `-v`
(named volumes and their data are kept), and removes its networks. At most one
stack is brought down per rebuild, and `up` runs again only when its network
was removed.

The evicted issue's journal gets a `stack.evicted` entry and the activity feed
shows `stack-evicted: <ISSUE>`. Its next user creates the stack again: an agent
start, a verification, `pan workspace up <issue>`, the app URL or the dashboard
start-app action. A turn of an agent alone does not, unless the stack was also
stopped for memory. `pan workspace pin <issue>`
protects one stack, and `OVERDECK_DISABLE_STACK_EVICTION=1` turns eviction off
on the host. First-time workspace creation never evicts: when its `up` is
refused, the issue's first work spawn rebuilds the stack, and that rebuild
evicts.

**`pan workspace up <issue>`** runs `wakeWorkspaceStack`
(`src/lib/workspace/stack-restore.ts`): the restore door, then every exited
container of the compose project whose service is reclaimable, a default
idle-stop service, or a configured one. One-shot services such as `init` are
never started this way. **`--ui`** (PAN-6449) additionally calls
`ensureUiContainersRunning`: it starts an exited `frontend`/`server` the same
way, and creates the whole `ui` profile (re-running `init`) only when a `ui`
service has no container at all. Without `--ui`, an already-existing
idle-stopped `frontend` or `server` still starts — only the create-if-missing
step is gated on the flag.

**Configuration.** Per project in `~/.overdeck/projects.yaml`:

```yaml
workspace:
  docker:
    idle_stop:
      minutes: 20                    # 0 disables it for the project
      services: [frontend, fe, dev]  # an empty list disables it
    work_without_containers: false   # true: work starts on the host when the containers cannot be started
```

`OVERDECK_DISABLE_STACK_IDLE_STOP=1` disables it everywhere.

**Work without containers (PAN-8174).** `work_without_containers` is `false` by
default, and only a literal `true` turns it on. Use it for a project whose code
can be built and tested without its containers. The start still tries to bring
the containers up. When that fails, the work agent starts on the host and the
activity feed gets one `agent-spawn-host-fallback: <ISSUE>` entry. The start also
does not wait for containers that are still starting. No host override is saved
on the agent. A start that is held because the disk is almost full, or refused
for a reason other than the containers, is still refused.

**Waking from the app URL (PAN-5649).** A stopped frontend container drops
its Traefik label router, so its `feature-<issue>.<domain>` host would answer
Traefik's 404. A lowest-priority wake router catches that host instead and
sends it to the dashboard, which starts the stack and serves a wake page.

- **The router file.** `~/.overdeck/traefik/dynamic/workspace-wake.yml` holds
  one router, `overdeck-workspace-wake` (`priority: 1`, rule
  ``HostRegexp(`^feature-[a-z0-9]+-[0-9]+\..+$`)``), whose middleware sets the
  request header `X-Overdeck-Wake-Router: 1` and whose service is the
  dashboard API port. `pan install`, `pan up` and `pan dev` write it
  (`generateOverdeckTraefikConfig`), and the dashboard writes it at startup
  when its content differs, so a `pan reload` deploy carries it. The dashboard
  never creates a missing `dynamic/` directory. The rule is domain-agnostic and
  anchored on `^feature-`, so it never shadows `api-feature-…`, `knowledge-…`
  or `artifacts.…` hosts, and a label router always wins while the frontend
  runs.
- **Dispatch.** `setupWorkspaceWakeHost` (`src/dashboard/server/routes/workspace-wake.ts`)
  wraps the raw Node server right after `holdRequestsUntilServed`. Every
  request that carries the marker header and a `feature-<issue>.<domain>` Host
  goes to the wake handler and never reaches a dashboard route or WebSocket
  handler. A request without the marker passes through unchanged whatever its
  Host: a workspace dashboard's Vite proxy forwards `/ws` with the browser's
  `feature-…` Host.
- **Who may wake.** Only a trusted local caller (`isTrustedLocalCaller`: a
  loopback peer, or the managed Traefik on a Docker bridge with a local
  forwarded client). No credential is needed, so a bookmark, an agent's `curl`
  or Playwright works. A Tailscale Funnel or LAN caller gets `404 Not found`
  and causes no Docker call. A host whose domain is not `traefik.domain` or a
  project's `workspace.dns.domain`, or whose issue resolves to no registered
  project, gets `404`.
- **Waking requests.** Only a request with no `Sec-Fetch-Mode` header (curl,
  scripts, Playwright's request API) or with `Sec-Fetch-Mode: navigate` (a page
  load) starts containers. Subresource loads and fetches get an empty `503`; a
  WebSocket upgrade gets `503` and is closed; a Vite ping
  (`Accept: text/x-vite-ping`) has its socket destroyed, so a stale tab never
  reloads itself into a wake.
- **The response.** A waking request starts the wake and is answered at once
  with `503`, `Retry-After: 5`, `Cache-Control: no-store` and
  `x-overdeck-wake: 1`: the wake page for `Accept: text/html`, otherwise a
  plain-text message. `curl -f` therefore fails until the app answers, and
  `curl --retry` retries it.
- **Readiness.** The wake page polls `/__overdeck_wake/status` every 2 s. While
  the wake router serves the host, the dashboard answers it with JSON
  (`issueId`, `state`, `message`, `appUrl`) and `x-overdeck-wake: 1`. Once the
  label router is back, the same path reaches the app; a response without that
  header and not 502/503/504 means the app answers, and the page reloads.
- **Label-host redirect.** The handler reads the frontend router's host from
  the compose project's container labels. When it differs from the request host
  (for example `projects.yaml` sets `dns.domain: pan.localhost` while the
  compose template routes `*.overdeck.localhost`), it answers `307` to the label
  host before waking.
- **Coordinator.** One wake runs per issue at a time and later requests join
  it; a finished, non-failed outcome is reused for 15 s, and label hosts are
  cached for 60 s.
- **Triggers.** The wake host uses trigger `browser`; the Command Deck uses
  `dashboard`. Both behave like `operator`: they restore any open reclaim, then
  start every other exited wakeable container, then (PAN-6449) always create
  any missing ui-profile container — unlike `pan workspace up`, which needs
  `--ui` for that last step.
- **The start-app action.** `POST /api/workspaces/:issueId/wake` runs the same
  coordinator (200 started, 404 no workspace, 409 no compose project, 500
  failed). It has no `route-scopes.ts` row, so it needs `admin`. **Test
  stack** in the issue's Overview shows **Start and open the app** instead of the
  address while `stackHealth.reclaimed` is non-empty or the stack is stopped; the
  click opens the app URL and posts the wake.
- **Not covered.** A project whose workspace hosts run behind its own Traefik
  instead of the managed `overdeck-traefik` container.

**The old reaper.** `src/lib/cloister/idle-stack-reaper.ts` keeps its
no-agent tiers, name matching and grace windows, but before either tier stops
anything it skips an issue whose workspace is pinned or whose containers show
an inbound connection, an exec session or an unreadable probe, and restarts
that issue's grace clock.

## The records of a removed folder (PAN-7991)

Overdeck removes the work folder of a finished ticket by itself: most right after the
close, the others 3 days later. [Merge workflow](MERGE-WORKFLOW.md#before-a-workspace-is-deleted-pan-7304)
has the order of the checks.

**What is kept.** Before the reaper, the close-out or the removal after 3 days takes a
folder, `keepFolderRecords` (`src/lib/workspaces/kept-records.ts`) copies the pipeline journal, the verification
and review records and the ignored files under `.tmp/`, such as pictures, to
`~/.overdeck/removed-folders/<issue>/files/`, in the layout of the workspace. A member
project's `.tmp/` is in `files/.members/<key>/`. `record.json` beside `files/` holds the
path, the branch, its last commit and the time. A link is never copied. Nothing
deletes these copies. Display code reads through `issueRecordsFolder(issueId, folder)`,
which gives the folder while it exists and the copy after that. No code decides by the
copy.

**What the page says.** `GET /api/workspaces/<issue>` answers `exists: false` with
`removed: { at, branch, branchKept }` when there is a `record.json`. The issue page and
the workspace card show the date and the branch.

**The folder again.** The branch stays, unless `close_out.delete_feature_branch` is on.
Starting work again makes a new folder from it. By hand, in the project's checkout:

```bash
git worktree add workspaces/feature-<issue> feature/<issue>
```

**Keep a folder.** `pan workspace keep <issue>` writes
`<workspace>/.overdeck/keep-folder.json`, and no automatic removal takes the folder while
it is there; `pan workspace unkeep <issue>` removes it. This is not `pan workspace pin`,
which only keeps the containers running. What a person asks for by name, such as
`pan workspace destroy` or `pan wipe`, removes a kept folder too.

## Linking a conversation to an issue (PAN-6985)

A conversation shows on an issue page only if it was linked when it
started (`--issue`, or started in the issue's workspace). `PATCH
/api/conversations/:name/issue`, body `{ "issueId": string | null }`, sets
or clears `conversations.issue_id` on an existing row after the fact, so a
conversation that worked a ticket from elsewhere can be gathered onto it.
`null` unlinks.

The door, `linkConversationIssue` (`src/lib/overdeck/conversation-issue-link.ts`),
runs in this order: 404 `Conversation not found` for an unknown name; 409
with the write-refusal body for a Session Vault copy (`vault-browse-copy`)
or a row released to another machine (`conversation-released`); 409
`lane-conversation` for a lane; 409 `pipeline-conversation` for a row whose
name starts `agent-`, `planning-`, `specialist-`, `strike-` or `inspect-`,
or for which `getAgentState` finds live agent state (a respawn would
otherwise overwrite a manual link on such a row); 400 for a body with no
own `issueId` key, or one that is neither a string nor `null`; 400 `Invalid
ticket key: <value>` when `parseIssueId` rejects the trimmed string. The
stored form is the trimmed key in upper case (`pan-6985` → `PAN-6985`);
a same-value link (case-insensitive, `null` to `null`) answers 200 with no
write. A changed link clears the list enrichment cache and emits
`conversation.issue-linked` through `getEventStore().emitOnly` inside
try/catch, since the event store throws before `initEventStore()` in CLI
and test contexts.

**Operator only.** The route scope is `operate`, but every isolated agent
credential gets 403 from the handler whether or not agent isolation is
switched on — an agent that links itself to an issue would widen its own
reach, because the isolated fence lets a conversation reach the agents of
its own `issueId`. The isolated fence (`isolated-agent-fence.ts`) refuses
every non-GET request to the route outright, the caller itself included;
the link fence (`link-fence.ts`) refuses it for a linked machine's agent
actor, even for a conversation that machine started, because linking is
operator only.

**What a link changes.** Every reader below exists today for a conversation
started with `--issue`; linking after the fact turns each effect on at
once, also for a conversation that is already running, and unlinking turns
it off:

1. The issue page lists conversations whose `issueId` matches
   (`useIssueConversations.ts`).
2. `feedback-target.ts`'s `findLiveIssueConversation` delivers review
   feedback to a live linked conversation when no work agent for the issue
   is live.
3. `flywheel-startable-watch.ts`'s `defaultHasActiveHandoff` keeps the
   Flywheel's "ready to start but not started" reminder off while a linked
   conversation is active.
4. `pr-outside-pipeline.ts` names a live linked conversation in a worktree
   as the one still working the issue's PR.
5. `src/lib/flywheel/derive-status.ts` reads the issue's linked
   conversations.
6. The isolated fence lets an isolated conversation reach the agents of its
   own `issueId` (`isolated-agent-fence.ts`); this is why the route is
   operator only and fenced for every caller.
7. `handoff-successors.ts`'s `listHandoffSuccessorNames` archives a handoff
   successor whose `issue_id` names the issue at close-out, once it is
   finished: its last turn ended and nothing of it is open (PAN-7259, see
   [MERGE-WORKFLOW.md](MERGE-WORKFLOW.md)). Only handoff successors qualify.
8. `resource-discovery.ts` counts a non-archived linked conversation as a
   resource of the issue on the Command Deck.
9. `conversation-forks.ts` copies `issueId` into a summary fork or handoff
   successor.
10. `src/lib/browser/agent-caller.ts` adds the issue scope to the
    conversation's browser caller, and `dev-servers/attribution.ts`
    attributes the conversation's dev servers to the issue.
11. `self-caller.ts` gives a conversation token the conversation's
    `issueId`; `routes/self-workflow.ts` and `routes/self-workers.ts` use it
    for `task_claim`, `task_done`, `task_block`, `done`, `handoff` and
    `delegate_task`. Without a link these answer 409 (no issue); with one
    they act on the linked issue's checklist and pipeline.
12. `conversation-changes.ts`'s `rootIdForConversationRow` files the
    conversation's changes under `issue:<KEY>` in the Changes view.

Not changed: cost events already recorded are never re-attributed, and
`reactivateConversationForSpawn` (agent spawn's own `issue_id` rewrite on
respawn) never touches a row this route refuses — a pipeline agent row.

## No-loss discipline

This domain was built additively alongside the pre-existing PAN-428
issue/git-worktree lifecycle (`pan workspace create/migrate/ssh/…`,
`src/dashboard/server/routes/workspaces.ts` at `/api/workspaces/*`) — a
*different* "workspace" concept that already owned that name. The new REST
API lives at `/api/workspace-registry/*`
(`src/dashboard/server/routes/workspace-registry.ts`) specifically to avoid
colliding with it, and the new CLI subcommands (`new`, `main`, `get`,
`activate`, `archive`) sit alongside the older ones under the same
`pan workspace` command rather than replacing them. See
`docs/audits/pan-1990-surface-inventory.md` and
`tests/unit/dashboard/no-loss-audit.test.ts` for the mechanical gate that
locks every pre-PAN-1990 dashboard affordance in place.
