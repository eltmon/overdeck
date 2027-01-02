/**
 * Workspaces/projects domain REST API (PAN-1990 FR-14/FR-15).
 *
 * Named `workspace-registry` (not `workspaces`) — `routes/workspaces.ts`
 * already owns `/api/workspaces/*` for the PAN-428 issue/git-worktree
 * concept (a different "workspace"). This module is the PAN-1990
 * projects/workspaces/project_targets/pinned_docs domain: reads go through
 * `src/lib/workspaces/resolver.ts`, writes through `src/lib/workspaces/writer.ts`
 * — no direct SQL here (scripts/guard-workspace-doors.sh enforces this).
 */
import { createHash } from 'node:crypto';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { jsonResponse } from '../http-helpers.js';
import { httpHandler } from './http-handler.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential, type DashboardCredential } from './dashboard-auth.js';
import { getProjectByKey, getWorkspaceById, listProjects, listProjectTargets, listWorkspaces } from '../../../lib/workspaces/resolver.js';
import {
  archiveWorkspace,
  relocateWorkspace,
  setWorkspaceFavorite,
  setWorkspaceRunCommand,
  touchWorkspaceAccessed,
  unarchiveWorkspace,
  updateWorkspaceLayout,
} from '../../../lib/workspaces/writer.js';
import { dashboardTerminalExists, openDashboardTerminal } from '../../../lib/terminal-backends/dashboard-terminal.js';
import { getProjectSync, listProjectsAsync } from '../../../lib/projects.js';
import {
  performWorkspaceCreate,
  resolveWorkspaceCreateIntent,
  type WorkspaceCreateInput,
} from '../../../lib/workspaces/create.js';
import { openInEditor, openPath } from '../../../lib/browser.js';
import { getOpenInEditorCommand } from '../../../lib/config-yaml/load.js';
import * as NodeChildProcessSpawner from '@effect/platform-node/NodeChildProcessSpawner';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import * as NodePath from '@effect/platform-node/NodePath';
import type { WorkspaceGitState, WorkspaceRow } from '../../../lib/workspaces/types.js';
import { getWorkspaceGitState, pullWorkspaceFastForward } from '../../../lib/workspaces/git-state.js';
import { issueTarget, type IssueTarget } from '../../../lib/workspaces/issue-target.js';
import { knownRemoteHead } from '../../../lib/workspaces/remote-head.js';
import type { DerivedIssueState } from '@overdeck/contracts';
import { getDerivedIssueState, loadIssueStatesForProject } from '../services/derived-issue-state.js';
import { createLastGoodReader } from '../services/last-good-read.js';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { readCurrentStatus, readRecentObservations } from '../../../lib/memory/rollup.js';
import { readIssueMembersSync, type IssueMembers } from '../../../lib/workspace-manager/issue-members.js';
import { readStoredMergedPrs } from '../../../lib/overdeck/stored-merged-prs.js';
import { cachedIssueTitle } from '../services/cached-issue-title.js';
import { servedPageAnswer, wakePageStatus } from '../services/page-status-wake.js';
import { isLowData } from '../../../lib/network/data-mode.js';
import { withDeliberateLane } from '../../../lib/network/network-call.js';

/**
 * PAN-3917 FR-6: the pipeline badge is the derived issue state, not five
 * stored status fields.
 */
export interface WorkspacePipelineBadge {
  state: DerivedIssueState['state'];
  attention?: DerivedIssueState['attention'];
  /**
   * PAN-6979: the left-column Workspaces section and the All workspaces page
   * show "N repos · L of N merged" and one status signal per ticket row. These
   * come from the same derived state, so the list needs no per-row members read.
   */
  landedCount?: number;
  requiredCount?: number;
  pr?: WorkspacePrSummary;
  /** PAN-7130: no tracker answered for this issue — present only when true. */
  trackerUnknown?: true;
  /** PAN-7130: a live pane carries this issue's token right now — present only when true. */
  agentLive?: true;
}

/** PAN-6979: the facts of the issue's primary PR that pick a ticket row's signal. */
export interface WorkspacePrSummary {
  checks: NonNullable<DerivedIssueState['pr']>['checks'];
  reviewState: NonNullable<DerivedIssueState['pr']>['reviewState'];
  mergeable: boolean | null;
  merged: boolean;
  /** True for a draft PR: never "Ready to merge". */
  isDraft?: boolean;
}

/**
 * The public list DTO deliberately OMITS `runCommand` (PAN-3331 review): a run
 * command is executable text an operator may have embedded a token in, and the
 * list read is unauthenticated. Command text is served only by the
 * authenticated detail route and the already-guarded run-command write.
 */
export interface WorkspaceListRow extends Omit<WorkspaceRow, 'runCommand'> {
  pipeline: WorkspacePipelineBadge | null;
  /**
   * Memory-synthesized phase (exploring/planning/building/verifying/cleaning/
   * shipping) for main and scratch rows, or null when there is no status yet.
   * Always null for `kind='issue'` rows, which badge the *pipeline* phase
   * instead (PAN-3286 FR-12, D-12).
   */
  memoryPhase: string | null;
  /**
   * The owning project's display name. Every main checkout is named "main", so
   * surfaces that list rows across projects label main rows with this instead.
   */
  projectName: string;
  /**
   * PAN-6979: an issue row's member project keys, the home first, from the
   * issue's membership record; absent for other rows and for an issue with no
   * record. One-project mode lists the ticket workspaces that include that project.
   */
  memberProjects?: string[];
  /** PAN-7144: true when at least one of the issue's PRs was gathered (adopted); absent otherwise. */
  gathered?: boolean;
  /** PAN-7164: the project did not answer in time; `pipeline` is the last badge known, or null. */
  pipelineStale?: boolean;
}

export function badgeFrom(derived: DerivedIssueState | undefined): WorkspacePipelineBadge | null {
  if (!derived) return null;
  const badge: WorkspacePipelineBadge = { state: derived.state };
  if (derived.attention) badge.attention = derived.attention;
  if (derived.landedCount !== undefined) badge.landedCount = derived.landedCount;
  if (derived.requiredCount !== undefined) badge.requiredCount = derived.requiredCount;
  if (derived.trackerUnknown) badge.trackerUnknown = true;
  if (derived.agentLive) badge.agentLive = true;
  if (derived.pr) {
    badge.pr = {
      checks: derived.pr.checks,
      reviewState: derived.pr.reviewState,
      mergeable: derived.pr.mergeable,
      merged: derived.pr.merged === true,
      ...(derived.pr.isDraft ? { isDraft: true } : {}),
    };
  }
  return badge;
}

/**
 * PAN-6979: the member project keys of an issue row, the home first, and
 * whether the operator gathered any of its PRs (PAN-7144). An issue with no
 * membership record, or one that cannot be read, gives neither: the row then
 * counts as an ordinary issue of its own project.
 */
export function issueMembership(
  workspace: Pick<WorkspaceRow, 'kind' | 'issueId'>,
  read: (issueId: string) => IssueMembers | null = readIssueMembersSync,
): Pick<WorkspaceListRow, 'memberProjects' | 'gathered'> {
  if (workspace.kind !== 'issue' || !workspace.issueId) return {};
  try {
    const record = read(workspace.issueId);
    if (!record) return {};
    const keys = record.members.map((member) => member.key);
    return {
      memberProjects: [record.home, ...keys.filter((key) => key !== record.home)],
      ...(record.members.some((member) => member.adopted) ? { gathered: true } : {}),
    };
  } catch {
    return {};
  }
}

/** The last badge derived per issue (upper-case id), whichever list asked for it. */
const lastBadges = new Map<string, WorkspacePipelineBadge>();
const readBadges = createLastGoodReader<void>('workspace badges');
const readStoredTitles = createLastGoodReader<Awaited<ReturnType<typeof readStoredMergedPrs>>>('stored titles');

/**
 * Derive the state of every issue in this list — one batched forge read per
 * project, not one per row. PAN-7164: a project that does not answer in time
 * keeps its issues' last badges and names them in `staleIssues`; it never
 * holds up the other projects.
 */
export async function pipelineBadges(
  workspaces: readonly Pick<WorkspaceRow, 'issueId'>[],
): Promise<{ badges: Map<string, WorkspacePipelineBadge>; staleIssues: Set<string> }> {
  const byProject = new Map<string, string[]>();
  for (const workspace of workspaces) {
    if (!workspace.issueId) continue;
    const projectPath = resolveProjectFromIssueSync(workspace.issueId)?.projectPath;
    if (!projectPath) continue;
    byProject.set(projectPath, [...(byProject.get(projectPath) ?? []), workspace.issueId]);
  }

  const badges = new Map<string, WorkspacePipelineBadge>();
  const staleIssues = new Set<string>();
  await Promise.all([...byProject.entries()].map(async ([projectPath, issueIds]) => {
    const { stale } = await readBadges(`${projectPath} ${[...issueIds].sort().join(',')}`, async () => {
      for (const [issueId, derived] of await loadIssueStatesForProject(projectPath, issueIds, { readStoredMergedPrs })) {
        const badge = badgeFrom(derived);
        if (badge) lastBadges.set(issueId, badge); else lastBadges.delete(issueId);
      }
    }, projectPath);
    for (const issueId of issueIds) {
      const badge = lastBadges.get(issueId.toUpperCase());
      if (badge) badges.set(issueId, badge);
      if (stale) staleIssues.add(issueId);
    }
  }));
  return { badges, staleIssues };
}

/** One row's badge, for the single-workspace routes. */
async function pipelineBadgeFor(workspace: WorkspaceRow): Promise<WorkspacePipelineBadge | null> {
  if (!workspace.issueId) return null;
  try {
    return badgeFrom(await getDerivedIssueState(workspace.issueId, { readStoredMergedPrs }));
  } catch {
    return null;
  }
}

/**
 * PAN-7130: an issue row's title, in order: the row's own, the cached
 * tracker title (cache only, never a tracker request), then a stored merged
 * PR's title with any leading `<ISSUE-ID>:` stripped. Null when none answers.
 * Other kinds keep `workspace.title` as is.
 */
export function issueRowTitle(
  workspace: Pick<WorkspaceRow, 'kind' | 'issueId' | 'title'>,
  storedTitle: string | null | undefined,
): string | null {
  if (workspace.kind !== 'issue') return workspace.title;
  if (workspace.title) return workspace.title;
  if (!workspace.issueId) return storedTitle ?? null;
  const cached = cachedIssueTitle(workspace.issueId);
  if (cached) return cached;
  if (!storedTitle) return null;
  const prefix = `${workspace.issueId.toUpperCase()}:`;
  const trimmed = storedTitle.trim();
  const stripped = trimmed.toUpperCase().startsWith(prefix) ? trimmed.slice(prefix.length).trim() : trimmed;
  return stripped || null;
}

/**
 * PAN-7130: the stored-merged-PR title fallback for every issue row that has
 * neither its own title nor a cached tracker title — one `readStoredMergedPrs`
 * call per project, never per row.
 */
export async function issueRowStoredTitles(workspaces: readonly WorkspaceRow[]): Promise<Map<string, string | null>> {
  const byProject = new Map<string, string[]>();
  for (const workspace of workspaces) {
    if (workspace.kind !== 'issue' || !workspace.issueId || workspace.title || cachedIssueTitle(workspace.issueId)) continue;
    const projectPath = resolveProjectFromIssueSync(workspace.issueId)?.projectPath;
    if (!projectPath) continue;
    byProject.set(projectPath, [...(byProject.get(projectPath) ?? []), workspace.issueId]);
  }
  const titles = new Map<string, string | null>();
  // PAN-7164: the read asks git for the project's repository, so it gets the same limit as the badges.
  await Promise.all([...byProject.entries()].map(async ([projectPath, issueIds]) => {
    const key = `${projectPath} ${[...issueIds].sort().join(',')}`;
    const { value } = await readStoredTitles(key, () => readStoredMergedPrs(projectPath, issueIds), projectPath);
    for (const [issueId, stored] of value ?? []) titles.set(issueId, stored.title);
  }));
  return titles;
}

function toListRow(
  workspace: WorkspaceRow,
  memoryPhase: string | null = null,
  pipeline: WorkspacePipelineBadge | null = null,
  projectName: string = getProjectByKey(workspace.projectId)?.name ?? workspace.projectId,
  title: string | null = workspace.title,
): WorkspaceListRow {
  // Destructured out rather than deleted afterwards, so a future field added to
  // WorkspaceRow cannot silently leak through a forgotten delete.
  const { runCommand: _runCommand, title: _title, ...publicFields } = workspace;
  return { ...publicFields, title, pipeline, memoryPhase, projectName, ...issueMembership(workspace) };
}

/**
 * The memory phase for one row. Issue rows return null WITHOUT touching the
 * status file — they are badged from the pipeline, so the read would be wasted
 * (PAN-3286 D-12). A read failure degrades to null rather than failing the list.
 */
async function readMemoryPhase(workspace: WorkspaceRow): Promise<string | null> {
  if (workspace.kind === 'issue') return null;
  const status = await readCurrentStatus(workspace.projectId, workspace.id).catch(() => undefined);
  return status?.phase ?? null;
}

/**
 * Returns `{}` for a genuinely empty body (the legitimate "no explicit flag,
 * apply the default" case for archive/favorite), and `undefined` for a
 * non-empty body that fails to parse. These two cases were previously
 * conflated — a malformed body silently became `{}`, and archive/favorite's
 * `!== false` default then read as "apply the mutation" instead of rejecting
 * the request.
 */
const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  if (!text) return {} as unknown;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
});

// ─── GET /api/workspace-registry ───────────────────────────────────────────

/** The body of `GET /api/workspace-registry`; `page-status.ts` watches the unfiltered one (PAN-7177). */
export async function workspaceRegistryList(filter: Parameters<typeof listWorkspaces>[0] = {}) {
  const workspaces = listWorkspaces(filter);
  // Server-side so the rail needs no per-row fetch; each read is one small
  // local JSON file, and issue rows are skipped entirely.
  const memoryPhases = await Promise.all(workspaces.map(readMemoryPhase));
  const [{ badges, staleIssues }, storedTitles] = await Promise.all([
    pipelineBadges(workspaces),
    issueRowStoredTitles(workspaces),
  ]);
  const projectNames = new Map(listProjects().map((project) => [project.id, project.name]));
  return {
    workspaces: workspaces.map((workspace, index) => ({
      ...toListRow(
        workspace,
        memoryPhases[index] ?? null,
        workspace.issueId ? badges.get(workspace.issueId) ?? null : null,
        projectNames.get(workspace.projectId) ?? workspace.projectId,
        issueRowTitle(workspace, workspace.issueId ? storedTitles.get(workspace.issueId) : undefined),
      ),
      ...(workspace.issueId && staleIssues.has(workspace.issueId) ? { pipelineStale: true } : {}),
    })),
  };
}

const listWorkspaceRegistryRoute = HttpRouter.add(
  'GET',
  '/api/workspace-registry',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const { search, searchParams } = new URL(request.url, 'http://localhost');
    const projectId = searchParams.get('project') ?? undefined;
    const kindParam = searchParams.get('kind');
    const kind = kindParam === 'main' || kindParam === 'issue' || kindParam === 'scratch' ? kindParam : undefined;
    const includeArchived = searchParams.get('includeArchived') === 'true';
    const at = Date.now();
    const list = yield* Effect.promise(() => workspaceRegistryList({ projectId, kind, includeArchived }));
    if (search === '') servedPageAnswer('workspaceRegistry', () => list, at);
    return jsonResponse(list);
  })),
);


/**
 * Read the creation-intent fields out of a request body. Everything is
 * optional at this layer — the shared core is the single validator, so an
 * absent or wrong-typed field becomes a finding rather than a 400 here.
 */
function toCreateInput(body: Record<string, unknown>): WorkspaceCreateInput {
  const str = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
  return {
    name: str(body.name),
    kind: body.bootstrapMain === true ? 'main' : 'scratch',
    projectKey: str(body.project),
    targetPath: str(body.targetPath),
    isolated: body.isolated === true,
    parentBranch: str(body.parentBranch),
    branchQuery: str(body.branchQuery),
  };
}

/**
 * PAN-5233 D-3: derive a create's origin from the request credential, never
 * from the body — an operator-presence proxy, not a client-asserted claim.
 */
export function workspaceOriginForCredential(credential: DashboardCredential | null): 'operator' | 'agent' {
  if (credential === null) return 'operator';
  switch (credential.kind) {
    case 'root-session':
    case 'device':
    case 'phone':
    // PAN-630: a teammate is a person (D-9 treats a member start as a human operator's).
    case 'member':
      return 'operator';
    case 'token':
      return credential.agentId ? 'agent' : 'operator';
    case 'machine':
      return credential.actor === 'operator' ? 'operator' : 'agent';
    case 'internal-token':
    case 'connector':
      return 'agent';
  }
}

// ─── GET /api/workspace-registry/project-targets ────────────────────────────
// Registered BEFORE the `/:id` detail route: `project-targets` is a literal
// that would otherwise be captured as an id.

const getWorkspaceRegistryProjectTargetsRoute = HttpRouter.add(
  'GET',
  '/api/workspace-registry/project-targets',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const projectKey = new URL(request.url, 'http://localhost').searchParams.get('project') ?? '';
    if (!projectKey) return jsonResponse({ error: 'project is required' }, { status: 400 });
    // Resolved from projects.yaml, not the `projects` table: that row is only
    // seeded on a project's first create, so a freshly registered project
    // would otherwise 400 here and the dialog would offer no primary path at
    // exactly the moment it is most needed. listProjectTargets stays a table
    // read — no row simply means no extra targets yet.
    const projects = yield* Effect.promise(() => listProjectsAsync());
    const project = projects.find((candidate) => candidate.key === projectKey);
    if (!project) return jsonResponse({ error: `No project registered with key '${projectKey}'` }, { status: 400 });
    return jsonResponse({ primaryPath: project.config.path, targets: listProjectTargets(projectKey) });
  })),
);


// ─── POST /api/workspace-registry/resolve ───────────────────────────────────

/**
 * Dry-run the creation intent. A POST because it carries a JSON body, but it
 * MUST stay write-free — the dialog calls it on every settled keystroke, and
 * its whole value is that the preview is produced by the same code the real
 * create runs (PAN-3330 D-2/NFR-6).
 */
const postWorkspaceRegistryResolveRoute = HttpRouter.add(
  'POST',
  '/api/workspace-registry/resolve',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const body = (yield* readJsonBody) as Record<string, unknown> | undefined;
    if (body === undefined) return jsonResponse({ error: 'Malformed JSON body' }, { status: 400 });
    const intent = yield* Effect.promise(() => resolveWorkspaceCreateIntent(toCreateInput(body)));
    return jsonResponse(intent);
  })),
);

// ─── POST /api/workspace-registry ───────────────────────────────────────────

const postWorkspaceRegistryCreateRoute = HttpRouter.add(
  'POST',
  '/api/workspace-registry',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const body = (yield* readJsonBody) as Record<string, unknown> | undefined;
    if (body === undefined) return jsonResponse({ error: 'Malformed JSON body' }, { status: 400 });
    // Resolved server-side from the raw intent — never from a client-supplied
    // resolved intent, which could otherwise name any path on the box.
    // `refreshParentBranch` bypasses the preview memo so the branch written to
    // the row is read fresh, not inherited from a stale preview.
    const intent = yield* Effect.promise(() =>
      resolveWorkspaceCreateIntent({ ...toCreateInput(body), refreshParentBranch: true }));
    if (intent.findings.length > 0) return jsonResponse({ findings: intent.findings }, { status: 422 });
    // A create can still be refused past validation — the main-singleton check
    // and `git worktree add` both throw. Surface the message as a conflict
    // rather than letting it escape as an opaque 500.
    const origin = workspaceOriginForCredential(resolveRequestCredential(request));
    const created = yield* Effect.promise(() =>
      performWorkspaceCreate(intent, { origin })
        .then((result) => ({ ok: true as const, ...result }))
        .catch((err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) })));
    if (!created.ok) return jsonResponse({ error: created.error }, { status: 409 });
    wakePageStatus('workspaceRegistry');
    return jsonResponse({ id: created.id }, { status: 201 });
  })),
);

// ─── POST /api/workspace-registry/:id/relocate ──────────────────────────────

const postWorkspaceRegistryRelocateRoute = HttpRouter.add(
  'POST',
  '/api/workspace-registry/:id/relocate',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const workspace = getWorkspaceById(id);
    if (!workspace) return jsonResponse({ error: `Workspace not found: ${id}` }, { status: 404 });
    const body = (yield* readJsonBody) as { path?: unknown; force?: unknown } | undefined;
    if (body === undefined) return jsonResponse({ error: 'Malformed JSON body' }, { status: 400 });
    if (typeof body.path !== 'string' || !body.path) return jsonResponse({ error: 'path is required' }, { status: 400 });
    // The writer owns the refusal rules (archived, issue-kind, main without
    // force); surface its message as a 409 rather than restating them here.
    const failure = yield* Effect.promise(() =>
      relocateWorkspace(id, body.path as string, { force: body.force === true })
        .then(() => null)
        .catch((err: unknown) => (err instanceof Error ? err.message : String(err))),
    );
    if (failure) return jsonResponse({ error: failure }, { status: 409 });
    wakePageStatus('workspaceRegistry');
    return jsonResponse({ ok: true });
  })),
);


// ─── GET /api/workspace-registry/:id ────────────────────────────────────────

const getWorkspaceRegistryDetailRoute = HttpRouter.add(
  'GET',
  '/api/workspace-registry/:id',
  httpHandler(Effect.gen(function* () {
    // Authenticated because this is the one read that returns executable command
    // text — the stored run command plus every configured start_command.
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnauthorizedDashboardRequest(request);
    if (authError) return authError;
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const workspace = getWorkspaceById(id);
    if (!workspace) return jsonResponse({ error: `Workspace not found: ${id}` }, { status: 404 });
    const memoryStatus = (yield* Effect.promise(() => readCurrentStatus(workspace.projectId, workspace.id).catch(() => undefined))) ?? null;
    // Same rule as the list route: issue rows carry no memoryPhase, even though
    // the detail route reads their full status for the memory panel.
    const memoryPhase = workspace.kind === 'issue' ? null : memoryStatus?.phase ?? null;
    // The band's run card needs both what it would run today and what else the
    // project offers, so it can show a placeholder and a service picker.
    const runCommandOptions = runCommandOptionsFor(workspace);
    const editorCommand = yield* getOpenInEditorCommand();
    const storedTitle = (yield* Effect.promise(() => issueRowStoredTitles([workspace]))).get(workspace.issueId ?? '');
    return jsonResponse({
      ...toListRow(workspace, memoryPhase, yield* Effect.promise(() => pipelineBadgeFor(workspace)), undefined, issueRowTitle(workspace, storedTitle)),
      memoryStatus,
      runCommand: workspace.runCommand,
      runCommandDefault: runCommandOptions[0]?.command ?? null,
      runCommandOptions,
      // With a template the band runs it; without one the page offers the editor that it finds.
      openInEditorConfigured: editorCommand !== null,
    });
  })),
);

// ─── GET /api/workspace-registry/:id/memory ─────────────────────────────────

const getWorkspaceRegistryMemoryRoute = HttpRouter.add(
  'GET',
  '/api/workspace-registry/:id/memory',
  httpHandler(Effect.gen(function* () {
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const workspace = getWorkspaceById(id);
    if (!workspace) return jsonResponse({ error: `Workspace not found: ${id}` }, { status: 404 });
    const request = yield* HttpServerRequest.HttpServerRequest;
    const limitParam = new URL(request.url, 'http://localhost').searchParams.get('limit');
    const limit = Math.min(Math.max(Number.parseInt(limitParam ?? '50', 10) || 50, 1), 200);
    const status = (yield* Effect.promise(() => readCurrentStatus(workspace.projectId, workspace.id).catch(() => undefined))) ?? null;
    const observations = yield* Effect.promise(() => readRecentObservations(workspace.projectId, workspace.id, limit));
    return jsonResponse({
      headline: status?.headline ?? null,
      status,
      observations,
    });
  })),
);

// ─── GET /api/workspace-registry/:id/git ────────────────────────────────────

/**
 * Fetch throttling, per workspace path. The GET route fetches when a person asks
 * or when GitHub is known to have another head — but at most once per
 * FETCH_MIN_INTERVAL_MS, so a 30s poll (or several open views) cannot turn into
 * a fetch storm.
 *
 * Two clocks, deliberately: `lastFetchAttemptByPath` is claimed BEFORE the fetch
 * is awaited so overlapping requests cannot each start one, while
 * `lastFetchSuccessByPath` is what `fetchedAt` reports — a failed fetch must
 * hold the throttle window (don't hammer a broken remote) without claiming the
 * data is fresh.
 */
const lastFetchAttemptByPath = new Map<string, number>();
const lastFetchSuccessByPath = new Map<string, number>();
/**
 * Paths whose most recent fetch attempt failed with no success since. The
 * module's own `fetchFailed` describes one invocation, so it is false on every
 * non-fetching read — and the band follows a fetching read with 30s
 * non-fetching polls, which would erase the warning while the remote was still
 * unreachable and let stale counts read as freshly credible again.
 */
const fetchFailedByPath = new Set<string>();
/** In-flight fetches, so concurrent callers share one `git fetch` per path. */
const inFlightFetchByPath = new Map<string, Promise<WorkspaceGitState>>();
const FETCH_MIN_INTERVAL_MS = 30_000;
/** The head GitHub had when this checkout was last fetched for it or found current: no second fetch for the same one. */
const lastKnownHeadByPath = new Map<string, string>();

function fetchIsDue(path: string, now: number): boolean {
  const last = lastFetchAttemptByPath.get(path);
  return last === undefined || now - last >= FETCH_MIN_INTERVAL_MS;
}

/** Record the outcome of an attempted fetch. Only a success clears the failure. */
function recordFetchOutcome(path: string, state: WorkspaceGitState): void {
  if (state.fetchedAt !== null) {
    lastFetchSuccessByPath.set(path, state.fetchedAt);
    fetchFailedByPath.delete(path);
  } else {
    fetchFailedByPath.add(path);
  }
}

function withFreshness(state: WorkspaceGitState, path: string, confirmedAt: number | null = null): WorkspaceGitState {
  const readAt = state.fetchedAt ?? lastFetchSuccessByPath.get(path) ?? null;
  return {
    ...state,
    // GitHub's word that the refs are current is as good as a fetch of our own.
    fetchedAt: confirmedAt === null ? readAt : Math.max(confirmedAt, readAt ?? 0),
    // Sticky until a fetch succeeds, so a background poll cannot quietly
    // upgrade unreachable-remote counts back to confident ones.
    fetchFailed: state.fetchFailed || fetchFailedByPath.has(path),
  };
}

/** Fetch and read, together with every caller that wants it meanwhile. */
function fetchGitState(path: string, target: IssueTarget | null): Promise<WorkspaceGitState> {
  const inFlight = inFlightFetchByPath.get(path);
  if (inFlight) return inFlight;
  // Claim the window before awaiting anything: two requests that arrive in
  // the same tick would otherwise both see a stale timestamp and each spawn
  // a `git fetch` against the same refs.
  lastFetchAttemptByPath.set(path, Date.now());
  const run = getWorkspaceGitState(path, { fetch: true, target })
    .then((state) => {
      recordFetchOutcome(path, state);
      return state;
    })
    .finally(() => { inFlightFetchByPath.delete(path); });
  inFlightFetchByPath.set(path, run);
  return run;
}

/**
 * Reads state. Fetches first when a person asked and the throttle allows, and
 * otherwise only when GitHub is known to have another head than the tracking
 * ref (PAN-7440), once per head: right after a push the ref here is newer than
 * GitHub's last answer. When nobody knows the head, nothing is fetched.
 * `fetchedAt` reports the last successful fetch for this path, or GitHub's later
 * confirmation, so a read without a fetch still shows honest freshness. With a
 * target (PAN-8030) only a real fetch counts: GitHub's word is about the feature
 * branch alone. The target itself is never a reason to fetch.
 */
async function readGitState(path: string, asked: boolean, target: IssueTarget | null): Promise<WorkspaceGitState> {
  // A person who asks after a failed or withheld fetch does not wait out its window.
  if (asked && (inFlightFetchByPath.has(path) || fetchIsDue(path, Date.now()) || fetchFailedByPath.has(path))) {
    return withFreshness(await fetchGitState(path, target), path);
  }
  const state = await getWorkspaceGitState(path, { fetch: false, target });
  const known = state.upstreamRef === null ? null : await knownRemoteHead(path, state.upstreamRef);
  if (known === null) return withFreshness(state, path);
  const current = known.head === known.tracking;
  if (!current && lastKnownHeadByPath.get(path) !== known.head && !isLowData() && fetchIsDue(path, Date.now())) {
    const fetched = await fetchGitState(path, target);
    // A fetch that failed is tried again for this head, at most once per window.
    if (fetched.fetchedAt !== null) lastKnownHeadByPath.set(path, known.head);
    return withFreshness(fetched, path);
  }
  if (current) lastKnownHeadByPath.set(path, known.head);
  return withFreshness(state, path, current && target === null ? known.confirmedAt : null);
}

const getWorkspaceRegistryGitRoute = HttpRouter.add(
  'GET',
  '/api/workspace-registry/:id/git',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // Authenticated: this read can reach out to the remote and rewrite
    // remote-tracking refs, so it has a side effect worth protecting.
    const authError = rejectUnauthorizedDashboardRequest(request);
    if (authError) return authError;
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const workspace = getWorkspaceById(id);
    if (!workspace) return jsonResponse({ error: `Workspace not found: ${id}` }, { status: 404 });
    if (!workspace.isGitRepository) return jsonResponse({ git: null });
    // `refresh`: the operator asked, so also in low-data mode (PAN-7396). `1`, from an older page, is an ordinary read.
    const asked = new URL(request.url, 'http://localhost').searchParams.get('fetch') === 'refresh';
    const read = () => readGitState(workspace.path, asked, issueTarget(workspace));
    const git = yield* Effect.promise(() => (asked ? withDeliberateLane(read) : read()));
    return jsonResponse({ git });
  })),
);

// ─── POST /api/workspace-registry/:id/pull ──────────────────────────────────

const postWorkspaceRegistryPullRoute = HttpRouter.add(
  'POST',
  '/api/workspace-registry/:id/pull',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const workspace = getWorkspaceById(id);
    if (!workspace) return jsonResponse({ error: `Workspace not found: ${id}` }, { status: 404 });
    if (!workspace.isGitRepository) {
      return jsonResponse({ error: `Workspace is not a git repository: ${id}` }, { status: 400 });
    }
    // Issue workspaces keep their existing semantics: sync-main merges main into
    // the feature branch with its own dirty-tree and quiescence handling. This
    // route never touches them — the band routes their button there instead.
    if (workspace.kind === 'issue') {
      return jsonResponse({
        error: 'Issue workspaces sync through sync-main, not fast-forward pull.',
        syncMainUrl: workspace.issueId ? `/api/issues/${workspace.issueId}/sync-main` : null,
      }, { status: 409 });
    }
    const result = yield* Effect.promise(() => pullWorkspaceFastForward(workspace.path));
    if (!result.ok) {
      return jsonResponse(
        { error: result.detail, reason: result.reason },
        { status: result.reason === 'error' ? 500 : 409 },
      );
    }
    // The pull itself contacted the remote successfully, so it counts as a
    // fetch — and clears any standing failed-fetch warning.
    const pulledAt = Date.now();
    lastFetchAttemptByPath.set(workspace.path, pulledAt);
    lastFetchSuccessByPath.set(workspace.path, pulledAt);
    fetchFailedByPath.delete(workspace.path);
    return jsonResponse({ git: { ...result.state, fetchedAt: pulledAt, fetchFailed: false } });
  })),
);

// ─── Run command: PUT /:id/run-command, POST /:id/run ───────────────────────

/**
 * The run command lands in a tmux session's argv, not in a shell string we
 * build — but the async `createSession` (unlike the deprecated sync one) does
 * no validation of its own, so commands that would break the session are
 * refused at the door instead.
 */
const MAX_RUN_COMMAND_LENGTH = 500;

function invalidRunCommandReason(command: string): string | null {
  if (command.length === 0) return 'Run command is empty.';
  if (command.length > MAX_RUN_COMMAND_LENGTH) {
    return `Run command exceeds ${MAX_RUN_COMMAND_LENGTH} characters.`;
  }
  if (/[\n\r`]/.test(command)) return 'Run command cannot contain newlines or backticks.';
  return null;
}

/** Every `services[].start_command` the workspace's project configures, in config order. */
function runCommandOptionsFor(workspace: WorkspaceRow): Array<{ name: string; command: string }> {
  const services = getProjectSync(workspace.projectId)?.workspace?.services ?? [];
  return services
    .filter((service) => typeof service.start_command === 'string' && service.start_command.length > 0)
    .map((service) => ({ name: service.name, command: service.start_command }));
}

/** The command the Run button would use: the operator's override, else the first configured service. */
function resolveRunCommand(workspace: WorkspaceRow): string | null {
  if (workspace.runCommand) return workspace.runCommand;
  return runCommandOptionsFor(workspace)[0]?.command ?? null;
}

/**
 * Deterministic per workspace, so a reload finds the live session instead of
 * spawning a second one — and UNIQUE per workspace, so one workspace can never
 * re-focus, stop, or kill another's process.
 *
 * A sanitized prefix of the id is not safe for this: stripping characters is
 * not injective (`ws-a-b` and `wsab` collapse together) and truncating makes
 * collisions likely, so two ids sharing their first eight alphanumerics used to
 * share one session. A sha256 prefix is injective enough at 64 bits, fixed
 * length, and stable across restarts.
 */
function runSessionName(workspaceId: string): string {
  return `ws-run-${createHash('sha256').update(workspaceId).digest('hex').slice(0, 16)}`;
}

const putWorkspaceRegistryRunCommandRoute = HttpRouter.add(
  'PUT',
  '/api/workspace-registry/:id/run-command',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const workspace = getWorkspaceById(id);
    if (!workspace) return jsonResponse({ error: `Workspace not found: ${id}` }, { status: 404 });
    const body = (yield* readJsonBody) as { command?: unknown } | undefined;
    if (body === undefined) return jsonResponse({ error: 'Malformed JSON body' }, { status: 400 });
    if (body.command !== null && typeof body.command !== 'string') {
      return jsonResponse({ error: 'command must be a string or null' }, { status: 400 });
    }
    // An empty string is the operator clearing the override back to the default.
    const trimmed = typeof body.command === 'string' ? body.command.trim() : null;
    const command = trimmed === null || trimmed === '' ? null : trimmed;
    if (command !== null) {
      const reason = invalidRunCommandReason(command);
      if (reason) return jsonResponse({ error: reason }, { status: 400 });
    }
    setWorkspaceRunCommand(id, command);
    const updated = getWorkspaceById(id) ?? { ...workspace, runCommand: command };
    return jsonResponse({
      ...toListRow(updated, null, yield* Effect.promise(() => pipelineBadgeFor(updated))),
      // Echoed back explicitly: toListRow omits command text from the public
      // DTO, and this route is already session+CSRF guarded.
      runCommand: updated.runCommand,
      runCommandDefault: runCommandOptionsFor(updated)[0]?.command ?? null,
      runCommandOptions: runCommandOptionsFor(updated),
    });
  })),
);

const postWorkspaceRegistryRunRoute = HttpRouter.add(
  'POST',
  '/api/workspace-registry/:id/run',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const workspace = getWorkspaceById(id);
    if (!workspace) return jsonResponse({ error: `Workspace not found: ${id}` }, { status: 404 });
    const command = resolveRunCommand(workspace);
    if (!command) {
      return jsonResponse({
        error: 'No run command configured for this workspace.',
        runCommandOptions: runCommandOptionsFor(workspace),
      }, { status: 400 });
    }
    const reason = invalidRunCommandReason(command);
    if (reason) return jsonResponse({ error: reason }, { status: 400 });

    // One live run session per workspace: a second Run re-focuses the first
    // rather than stacking duplicate servers on the same port.
    // Not an agent check (PAN-5652): the Run command lives in its own terminal.
    const sessionName = runSessionName(id);
    if (yield* Effect.promise(() => dashboardTerminalExists(sessionName))) {
      return jsonResponse({ sessionName, command, alreadyRunning: true }, { status: 409 });
    }
    const env = { PATH: process.env.PATH || '' };
    yield* Effect.promise(() => openDashboardTerminal({ name: sessionName, cwd: workspace.path, command, env }));
    return jsonResponse({ sessionName, command });
  })),
);

// ─── POST /api/workspace-registry/:id/open ──────────────────────────────────

const spawnerLayer = NodeChildProcessSpawner.layer.pipe(
  Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
);

const postWorkspaceRegistryOpenRoute = HttpRouter.add(
  'POST',
  '/api/workspace-registry/:id/open',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // Guarded because it spawns a process on the operator's machine.
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const workspace = getWorkspaceById(id);
    if (!workspace) return jsonResponse({ error: `Workspace not found: ${id}` }, { status: 404 });
    const body = (yield* readJsonBody) as { target?: unknown } | undefined;
    if (body === undefined) return jsonResponse({ error: 'Malformed JSON body' }, { status: 400 });
    const target = body.target;
    if (target !== 'file-manager' && target !== 'editor') {
      return jsonResponse({ error: "target must be 'file-manager' or 'editor'" }, { status: 400 });
    }
    // These await the opener's exit rather than returning at spawn. That is
    // deliberate: it is what surfaces "cursor: not found" to the operator
    // instead of a silent 200. The openers used here (open/xdg-open/explorer,
    // and every GUI editor launcher) return immediately. If a future template
    // names a foreground process, the fix is a spawn-and-detach primitive in
    // browser.ts — NOT Effect.timeout here, which interrupts the effect and
    // would kill the child the operator just asked for.
    if (target === 'file-manager') {
      yield* openPath(workspace.path).pipe(Effect.provide(spawnerLayer));
      return jsonResponse({ ok: true, target, path: workspace.path });
    }
    const template = yield* getOpenInEditorCommand();
    if (!template) {
      return jsonResponse({
        error: 'No editor configured. Set ui.open_in_editor_command in ~/.overdeck/config.yaml (e.g. "cursor {path}").',
      }, { status: 409 });
    }
    yield* openInEditor(template, workspace.path).pipe(Effect.provide(spawnerLayer));
    return jsonResponse({ ok: true, target, path: workspace.path });
  })),
);

// ─── POST /api/workspace-registry/:id/activate|archive|favorite ────────────

const postWorkspaceRegistryActivateRoute = HttpRouter.add(
  'POST',
  '/api/workspace-registry/:id/activate',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const workspace = getWorkspaceById(id);
    if (!workspace) return jsonResponse({ error: `Workspace not found: ${id}` }, { status: 404 });
    touchWorkspaceAccessed(id);
    const row = getWorkspaceById(id) ?? workspace;
    return jsonResponse(toListRow(row, null, yield* Effect.promise(() => pipelineBadgeFor(row))));
  })),
);

const postWorkspaceRegistryArchiveRoute = HttpRouter.add(
  'POST',
  '/api/workspace-registry/:id/archive',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const workspace = getWorkspaceById(id);
    if (!workspace) return jsonResponse({ error: `Workspace not found: ${id}` }, { status: 404 });
    const body = (yield* readJsonBody) as { archived?: unknown } | undefined;
    if (body === undefined) return jsonResponse({ error: 'Malformed JSON body' }, { status: 400 });
    if (body.archived === false) unarchiveWorkspace(id);
    else yield* Effect.promise(() => archiveWorkspace(id));
    wakePageStatus('workspaceRegistry');
    const row = getWorkspaceById(id) ?? workspace;
    return jsonResponse(toListRow(row, null, yield* Effect.promise(() => pipelineBadgeFor(row))));
  })),
);

const postWorkspaceRegistryFavoriteRoute = HttpRouter.add(
  'POST',
  '/api/workspace-registry/:id/favorite',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const workspace = getWorkspaceById(id);
    if (!workspace) return jsonResponse({ error: `Workspace not found: ${id}` }, { status: 404 });
    const body = (yield* readJsonBody) as { favorite?: unknown } | undefined;
    if (body === undefined) return jsonResponse({ error: 'Malformed JSON body' }, { status: 400 });
    setWorkspaceFavorite(id, body.favorite !== false);
    wakePageStatus('workspaceRegistry');
    const row = getWorkspaceById(id) ?? workspace;
    return jsonResponse(toListRow(row, null, yield* Effect.promise(() => pipelineBadgeFor(row))));
  })),
);

// ─── PUT /api/workspace-registry/:id/layout ─────────────────────────────────

const putWorkspaceRegistryLayoutRoute = HttpRouter.add(
  'PUT',
  '/api/workspace-registry/:id/layout',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const workspace = getWorkspaceById(id);
    if (!workspace) return jsonResponse({ error: `Workspace not found: ${id}` }, { status: 404 });
    const body = (yield* readJsonBody) as { layout?: unknown } | undefined;
    if (body === undefined) return jsonResponse({ error: 'Malformed JSON body' }, { status: 400 });
    if (body.layout === undefined) return jsonResponse({ error: 'layout is required' }, { status: 400 });
    updateWorkspaceLayout(id, JSON.stringify(body.layout));
    const row = getWorkspaceById(id) ?? workspace;
    return jsonResponse(toListRow(row, null, yield* Effect.promise(() => pipelineBadgeFor(row))));
  })),
);

export const workspaceRegistryRouteLayer = Layer.mergeAll(
  listWorkspaceRegistryRoute,
  // Literal-path routes precede `/:id`, which would otherwise capture them.
  getWorkspaceRegistryProjectTargetsRoute,
  postWorkspaceRegistryResolveRoute,
  postWorkspaceRegistryCreateRoute,
  postWorkspaceRegistryRelocateRoute,
  getWorkspaceRegistryDetailRoute,
  getWorkspaceRegistryMemoryRoute,
  getWorkspaceRegistryGitRoute,
  postWorkspaceRegistryPullRoute,
  putWorkspaceRegistryRunCommandRoute,
  postWorkspaceRegistryRunRoute,
  postWorkspaceRegistryOpenRoute,
  postWorkspaceRegistryActivateRoute,
  postWorkspaceRegistryArchiveRoute,
  postWorkspaceRegistryFavoriteRoute,
  putWorkspaceRegistryLayoutRoute,
);
export default workspaceRegistryRouteLayer;
