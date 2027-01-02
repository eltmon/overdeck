/**
 * Parked-population route (PAN-3485 phase 1, re-pointed by PAN-3917 W6).
 *
 * Endpoints:
 *   GET /api/parked — the current parked rows, oldest first (read only)
 *
 * The rows are DERIVED, never stored. W1 removed the record-fed orbits from
 * `src/lib/parked/resolver.ts`; what survives are three orbits, each of which
 * has a real owner:
 *
 *   - `operator-gate`  a parked label, or a line in
 *                      `<planHome>/.pan/parked.md`.
 *   - `zombie-session` a live backend pane on an issue that is already closed
 *                      or merged — it holds a session and a slot for nothing.
 *   - `idle-running`   the `stuck` attention: idle past the threshold with
 *                      unpushed commits and no pipeline stage owning the move.
 *
 * The W1 rule about the idle-running orbit is enforced upstream, in
 * `deriveIssueState`: any open PR outranks `parked`, so an issue the pipeline
 * owns (in-review, changes-requested, ready, working) can never appear here as
 * an operator gate.
 *
 * The candidate universe is the in-flight one (live panes ∪ tracker issues).
 * States come from the batch door, one batch per project in parallel, over a
 * PR listing served stale-while-revalidate (PAN-3925), so a request pays no
 * per-issue `gh` read and waits on the forge only when no recent listing
 * exists. Rows contain no secrets — this route is a GET and mutates nothing.
 */
import { readFile } from 'node:fs/promises';

import { Effect, Layer } from 'effect';
import { HttpRouter } from 'effect/http';
import { isPaneStateLive, type DerivedIssueState } from '@overdeck/contracts';

import { parkedByAgent, parkedListPath } from '../../../lib/backlog/parked-list.js';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { summarizeParked, type ParkedRow } from '../../../lib/parked/resolver.js';
import { jsonResponse } from '../http-helpers.js';
import { httpHandler } from './http-handler.js';
import { getBackendPanes } from '../services/backend-inventory.js';
import { loadIssueStatesForProject } from '../services/derived-issue-state.js';

/** Issues the dashboard currently knows about: live panes plus tracker rows. */
function candidateIssueIds(paneIssues: readonly string[]): string[] {
  const ids = new Set(paneIssues);
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getSharedIssueService } = require('../services/issue-service-singleton.js') as typeof import('../services/issue-service-singleton.js');
    for (const issue of getSharedIssueService().getIssues() as Array<Record<string, unknown>>) {
      const id = typeof issue['identifier'] === 'string' ? issue['identifier'].toUpperCase() : '';
      if (id) ids.add(id);
    }
  } catch {
    // Issue service not started — panes alone still produce zombie/idle rows.
  }
  return [...ids];
}

export interface ResolveParkedDeps {
  now?: () => number;
  panes?: Awaited<ReturnType<typeof getBackendPanes>>;
  loadStates?: typeof loadIssueStatesForProject;
  issueIds?: readonly string[];
}

/** The agent that parked the issue, or null for a person's hold, which an unreadable list is too (PAN-8472). */
async function agentThatParked(issueId: string): Promise<string | null> {
  const projectPath = resolveProjectFromIssueSync(issueId)?.projectPath;
  if (!projectPath) return null;
  const text = await readFile(parkedListPath(projectPath), 'utf8').catch(() => '');
  return parkedByAgent(text, issueId);
}

/** Derive the parked population. Pure over its injected reads. */
export async function resolveDerivedParkedRows(deps: ResolveParkedDeps = {}): Promise<ParkedRow[]> {
  const now = (deps.now ?? Date.now)();
  const panes = deps.panes ?? await getBackendPanes();
  const panesByIssue = new Map<string, typeof panes>();
  for (const pane of panes) {
    if (!pane.issue) continue;
    const list = panesByIssue.get(pane.issue);
    if (list) (list as typeof panes[number][]).push(pane);
    else panesByIssue.set(pane.issue, [pane]);
  }

  const issueIds = deps.issueIds ?? candidateIssueIds([...panesByIssue.keys()]);

  const byProject = new Map<string, string[]>();
  for (const issueId of issueIds) {
    const project = resolveProjectFromIssueSync(issueId);
    if (!project) continue;
    const list = byProject.get(project.projectPath);
    if (list) list.push(issueId); else byProject.set(project.projectPath, [issueId]);
  }

  const derived = new Map<string, DerivedIssueState>();
  const loadStates = deps.loadStates ?? loadIssueStatesForProject;
  // PAN-3925: the projects derive in parallel. One project's forge or git
  // read failing drops only that project's ids.
  const batches = await Promise.all([...byProject].map(([projectPath, ids]) =>
    loadStates(projectPath, ids).catch(() => new Map<string, DerivedIssueState>())));
  for (const batch of batches) for (const [issueId, state] of batch) derived.set(issueId, state);

  const rows: ParkedRow[] = [];
  for (const [issueId, state] of derived) {
    const issuePanes = panesByIssue.get(issueId) ?? [];
    const livePanes = issuePanes.filter((pane) => isPaneStateLive(pane.state));

    if (state.state === 'closed' || state.state === 'merged') {
      for (const pane of livePanes) {
        rows.push({
          issueId,
          orbit: 'zombie-session',
          parkedAt: new Date(pane.stateSince ?? now).toISOString(),
          parkReason: `${pane.id} is still running but the issue is ${state.state} — it holds a session and a concurrency slot for nothing`,
          unparkCondition: 'reap the session through the established merged-zombie teardown door',
          details: { agentId: pane.id, role: pane.role, issueState: state.state },
        });
      }
      continue;
    }

    if (state.state === 'parked') {
      const agent = await agentThatParked(issueId);
      rows.push({
        issueId,
        orbit: 'operator-gate',
        parkedAt: new Date(now).toISOString(),
        parkReason: `${agent ? `the agent ${agent}` : 'a person'} parked this issue — a parked label on the ticket, or a line in .pan/parked.md`,
        unparkCondition: agent
          ? `use Unpark in the dashboard, or \`pan parked remove ${issueId}\`; an agent may do it once the reason is gone`
          : `only a person takes it off: Unpark in the dashboard, or \`pan parked remove ${issueId}\``,
        details: { gate: 'operator-park', parkedBy: agent ?? 'person' },
      });
      continue;
    }

    if (state.attention === 'stuck') {
      // The stuck pane is the longest-idle one; PAN-5013: a `done` pane is idle too.
      const idlePane = livePanes
        .filter((pane) => pane.state === 'idle' || pane.state === 'done')
        .sort((a, b) => (a.stateSince ?? now) - (b.stateSince ?? now))[0] ?? livePanes[0];
      const since = idlePane?.stateSince ?? now;
      rows.push({
        issueId,
        orbit: 'idle-running',
        parkedAt: new Date(since).toISOString(),
        parkReason: `${idlePane?.id ?? issueId} is alive but has done nothing for ${Math.floor((now - since) / 60_000)} minutes and has unpushed commits`,
        unparkCondition: 'poke for progress; if none, stop or resume with a nudge through the established agent-control door',
        details: {
          ...(idlePane ? { agentId: idlePane.id } : {}),
          idleMinutes: Math.floor((now - since) / 60_000),
          ...(state.branch ? { aheadOfMain: state.branch.aheadOfMain } : {}),
        },
      });
    }
  }

  rows.sort((a, b) => a.parkedAt.localeCompare(b.parkedAt));
  return rows;
}

const getParkedRoute = HttpRouter.add(
  'GET',
  '/api/parked',
  httpHandler(Effect.gen(function* () {
    return yield* Effect.tryPromise({
      try: async () => {
        const rows = await resolveDerivedParkedRows();
        return jsonResponse({ rows, summary: summarizeParked(rows) });
      },
      catch: (error) => error,
    }).pipe(Effect.catch((error) => Effect.succeed(jsonResponse(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    ))));
  })),
);

export const parkedRouteLayer = Layer.mergeAll(getParkedRoute);

export default parkedRouteLayer;
