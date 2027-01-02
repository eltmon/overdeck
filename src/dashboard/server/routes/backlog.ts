import { Data, Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { readFile, readdir, rm, stat } from 'node:fs/promises';

import { httpHandler } from './http-handler.js';
import { jsonResponse } from '../http-helpers.js';
import { rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { manifestPathFor, parseSequenceMd, sequenceMdPath, writeSequenceMd } from '../../../lib/backlog/sequence-io.js';
import { SequenceCycleError } from '../../../lib/backlog/sequence-canonical.js';
import { applyDependencyEdit, applyZoneMembershipEdit, applyZoneCatalogEdit } from '../../../lib/backlog/operator-edits.js';
import type { SequenceEditResult } from '../../../lib/backlog/operator-edits.js';
import { extractNumber, parseIssueId } from '../../../lib/issue-id.js';
import { MAX_LANDING_IDS } from '../../../lib/orders/blocker-landing-source.js';
import { readDashboardBlockerLandings } from '../services/blocker-landings.js';
import type { SequenceDoc, SequenceEdge, SequenceNode, SequenceZone } from '../../../lib/backlog/types.js';
import {
  applyIssueVetoedLabel, removeIssueVetoedLabel,
  applyIssueReadyLabel, removeIssueReadyLabel,
  applyIssueBlocksMainLabel, removeIssueBlocksMainLabel,
  applyIssueReleasedLabel, removeIssueReleasedLabel,
  applyIssueObjectionLabel, removeIssueObjectionLabel,
  BLOCKS_MAIN_LABEL, OBJECTION_LABEL, PARKED_LABEL, READY_LABEL, RELEASED_LABEL, VETOED_LABEL,
} from '../../../lib/backlog/label-ops.js';
import {
  normalizeGate, classifyIssue, computeWaves, computeLanes, computeCohort, computeStats, computeEpicGroups,
  selectNeedsPlanning, selectStartable, describeWaitReason, nodePickupDetails,
  type ForecastNode, type LaneBlock,
} from '../../../lib/backlog/pickup.js';
import { buildClassifyLookups } from '../../../lib/backlog/lookups.js';
import { parkIssue } from '../../../lib/backlog/parked-list-add.js';
import { unparkIssue } from '../../../lib/backlog/parked-list-remove.js';
import { parkerForRequest } from '../parker-of-request.js';
import { BookNotFoundError, buildPickupContext, loadStartSelectionInput, pickupConstraintForIssue, readSequenceCached, sequenceCache } from '../../../lib/backlog/pickup-input.js';
import { sliceSequenceForIssue, type SequenceBody } from '../../../lib/backlog/issue-slice.js';
import { getProjectPanPaths } from '../../../lib/pan-dir/paths.js';
import { listProjectsSync, resolveProjectFromIssue, resolveProjectFromIssueSync, resolveProjectPath } from '../../../lib/projects.js';
import { isFlywheelAutoPickupBacklog } from '../../../lib/overdeck/control-settings.js';
import { activeOrderBookIssues } from '../../../lib/cloister/flywheel.js';
import { sequencerAgentIdFor } from '@overdeck/contracts';
import { detectIsEpic, openProjectIssues } from '../../../lib/backlog/backlog-input.js';
import { getSharedIssueService } from '../services/issue-service-singleton.js';
import { resolvePiSessionPath } from './jsonl-resolver.js';
import { resolveBacklogProject, resolveBacklogProjectForIssue } from './backlog-project.js';
import { manifestTotal, sequencerProcessedIds } from './backlog-sequencer-progress.js';
export { _resetSequencerStatusForTests } from './backlog-sequencer-progress.js';
import {
  EmptyBacklogError,
  getSequencerRunStatus,
  getSequencerStartFailure,
  spawnSequencerAgent,
  TicketsNotReadError,
} from '../../../lib/backlog/sequencer-agent.js';
import type { PassMode } from '../../../lib/backlog/types.js';

const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    return (text ? JSON.parse(text) : {}) as Record<string, unknown>;
  } catch {
    return {} as Record<string, unknown>;
  }
});

/** A fresh, editable parse for the POST routes; a missing file is "sequence.md not found". */
async function readSequenceForEdit(seqPath: string): Promise<SequenceDoc> {
  let md: string;
  try {
    md = await readFile(seqPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('sequence.md not found');
    throw err;
  }
  const parsed = parseSequenceMd(md);
  if (!parsed.ok) throw new Error(`parse error: ${parsed.error}`);
  return parsed.doc;
}

/**
 * The ranked backlog. `issue` is spelled `issueId` here because that is what the
 * route's callers and the editor drawer read. PAN-6394 FR-5: edges carry every
 * stored field (source, confidence, dismissed) and the zone catalog comes along
 * at the top level; node.dependsOn stays, now the parser-derived value (D-6).
 * None of this copies or mutates `read.doc` itself — fresh objects only.
 */
async function readBacklogSequence(projectRoot: string): Promise<{
  nodes: Array<SequenceNode & { issueId: string }>;
  edges: SequenceEdge[];
  zones: SequenceZone[];
}> {
  const read = await readSequenceCached(sequenceMdPath(projectRoot));
  if (read.kind !== 'ok') return { nodes: [], edges: [], zones: [] };
  return {
    nodes: [...read.doc.nodes]
      .sort((a, b) => a.rank - b.rank)
      .map((node) => ({ ...node, issueId: node.issue })),
    edges: read.doc.edges,
    zones: read.doc.zones,
  };
}

// ─── Route: GET /api/backlog/sequence ────────────────────────────────────────

const getBacklogSequenceRoute = HttpRouter.add(
  'GET',
  '/api/backlog/sequence',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = new URL(request.url, 'http://localhost').searchParams;
    const projectParam = params.get('project') || undefined;
    // PAN-8032: the answer for one issue, or only the ranked issues to choose from.
    const issueParam = params.get('issue')?.trim() || undefined;
    const choicesOnly = params.get('choices') === '1';
    const answer = (body: SequenceBody) => jsonResponse(issueParam ? sliceSequenceForIssue(body, issueParam) : body);
    return yield* Effect.tryPromise({
      try: async () => {
        // PAN-1999 FR-13: the project's own plan-home sequence; no key is the dashboard project.
        const project = issueParam ? await resolveBacklogProjectForIssue(issueParam) : await resolveBacklogProject(projectParam);
        if (!project.ok) return jsonResponse({ error: project.error }, { status: project.status });
        const { key, root: projectRoot } = project;

        // PAN-3917: sequence.md IS the sequence. The SQLite mirror it used to
        // be read through is gone, so an unparseable or absent file means an
        // empty sequence — never a stale cached ranking.
        const { nodes: cachedNodes, edges, zones } = await readBacklogSequence(projectRoot);

        // Join issue titles from the in-memory read-model issue service so the
        // detail panel can show the title (the sequence cache stores only the id),
        // and derive the open issues the sequence has not ranked yet (PAN-6981).
        // getIssues() is the hot in-memory path — no disk I/O per request.
        let rawIssues: Array<Record<string, unknown>> = [];
        try {
          rawIssues = getSharedIssueService().getIssues() as Array<Record<string, unknown>>;
        } catch { /* issue service not ready */ }
        const titleByIssue = new Map<string, string>();
        for (const issue of rawIssues) {
          const id = typeof issue['identifier'] === 'string' ? issue['identifier'].toUpperCase() : '';
          const title = typeof issue['title'] === 'string' ? issue['title'] : '';
          if (id && title) titleByIssue.set(id, title);
        }

        if (choicesOnly && !issueParam) {
          return jsonResponse({ choices: cachedNodes.map(({ issueId }) => ({ issueId, title: titleByIssue.get(issueId.toUpperCase()) ?? '' })) });
        }

        const rankedIds = new Set(cachedNodes.map((node) => node.issueId.toUpperCase()));
        const openUnranked = openProjectIssues(rawIssues, key).filter((issue) => !rankedIds.has(issue.ref.toUpperCase()));

        if (cachedNodes.length === 0 && openUnranked.length === 0) {
          // The catalog can be non-empty even with zero nodes; only an absent
          // or invalid file gives readBacklogSequence an empty zones array.
          const empty = { nodes: [], edges: [], zones, unranked: [], autoPickupBacklog: isFlywheelAutoPickupBacklog(), project: key };
          return answer(empty);
        }

        // Enrich cached rows with live per-issue status (not stored in the cache).
        // Mirrors the join logic in src/lib/backlog/backlog-input.ts for consistency.
        const paths = getProjectPanPaths(projectRoot);
        const draftsDir = paths.draftsDir;

        // issuesWithTasks precomputed above in generator scope.

        // Per-issue pipeline state from the shared classifier (single source of truth)
        // so the editor drawer can read/toggle ready / parked / vetoed / blocks-main.
        // PAN-6395: the same pickup context `GET /api/backlog/next` reads, so each
        // node also carries its effective zones and its pickup verdict.
        // PAN-8573: read beside the drafts folder, not after it.
        const [draftFiles, pickup] = await Promise.all([
          readdir(draftsDir).catch((): string[] => []),
          loadStartSelectionInput(projectRoot, {}),
        ]);
        const prdFiles = new Set(draftFiles.map((f) => f.replace(/\.md$/, '').toUpperCase()));
        const lookups = pickup.input.lk;
        const details = nodePickupDetails(pickup.input, selectStartable(pickup.input));

        // PAN-3969: `inPipeline` comes from the classifier's workspace-exists
        // lookup — the same oracle the forecast route uses. Deriving the full
        // FR-6 state here spawned one serial git process per issue (11–21 s for
        // ~850 nodes) for a `pipelineState` field nothing reads.
        const nodes = cachedNodes.map((r) => {
          const issueUpper = r.issueId.toUpperCase();
          const hasPrd = prdFiles.has(issueUpper);
          const state = classifyIssue({ issue: r.issueId, gate: r.gate } as unknown as Parameters<typeof classifyIssue>[0], lookups);
          return {
            issueId: r.issueId,
            title: titleByIssue.get(issueUpper),
            rank: r.rank,
            size: r.size,
            importance: r.importance,
            score: r.score,
            condition: r.condition,
            dependsOn: r.dependsOn,
            zones: r.zones,
            isEpic: (r as { isEpic?: boolean }).isEpic ?? false,
            why: r.why,
            gate: r.gate,
            planning: r.planning,
            inPipeline: state.inPipeline,
            hasPrd,
            // PAN-5928: spec existence (state.planned), not the Ready label.
            ready: state.planned,
            state,
            effectiveZones: details.get(r.issue)?.effectiveZones ?? [],
            suggestedZones: details.get(r.issue)?.suggestedZones ?? [],
            verdict: details.get(r.issue)?.verdict ?? { kind: 'not-ready' },
            place: details.get(r.issue)?.place ?? null,
            line: details.get(r.issue)?.line ?? null,
            wait: details.get(r.issue)?.wait ?? null,
            bookHeld: details.get(r.issue)?.bookHeld ?? false,
            frees: details.get(r.issue)?.frees ?? [],
            blockers: details.get(r.issue)?.blockers ?? [],
            landings: details.get(r.issue)?.landings ?? {},
            takenBack: details.get(r.issue)?.takenBack ?? [],
            heldZones: details.get(r.issue)?.heldZones ?? [],
          };
        });

        // PAN-6981: open issues the sequence has not ranked yet, newest first.
        const issueNumber = (id: string): number => extractNumber(id) ?? 0;
        const unranked = openUnranked
          .map((issue) => {
            const issueUpper = issue.ref.toUpperCase();
            const isEpic = detectIsEpic(issue.title, issue.labels);
            const state = classifyIssue({ issue: issue.ref, gate: 'auto', isEpic } as unknown as Parameters<typeof classifyIssue>[0], lookups);
            return {
              issueId: issue.ref,
              ...(issue.title ? { title: issue.title } : {}),
              isEpic,
              inPipeline: state.inPipeline,
              hasPrd: prdFiles.has(issueUpper),
              ready: state.planned,
              state,
            };
          })
          .sort((a, b) => issueNumber(b.issueId) - issueNumber(a.issueId));

        const whole = {
          nodes, edges, zones, unranked, autoPickupBacklog: isFlywheelAutoPickupBacklog(), project: key,
          slots: { inUse: pickup.inFlight, free: pickup.slots },
        };
        return answer(whole);
      },
      catch: (err) => new Error(String(err)),
    });
  })),
);

// ─── Route: POST /api/backlog/sequence/regenerate ─────────────────────────────

const postBacklogRegenerateRoute = HttpRouter.add(
  'POST',
  '/api/backlog/sequence/regenerate',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const body = yield* readJsonBody;
    const projectParam = typeof body['project'] === 'string' && body['project'] ? body['project'] : undefined;
    const passRaw = body['pass'];
    const validPasses = new Set(['creation', 'incremental', 'review']);
    const pass: PassMode | 'auto' =
      typeof passRaw === 'string' && validPasses.has(passRaw)
        ? (passRaw as PassMode)
        : 'auto';

    return yield* Effect.promise(async () => {
      // PAN-1999 FR-13/FR-16: one project's sequencer; no key is the dashboard project.
      const project = await resolveBacklogProject(projectParam);
      if (!project.ok) return jsonResponse({ error: project.error }, { status: project.status });
      const { key, root: projectRoot } = project;
      if (key === null) {
        return jsonResponse({ error: 'project is required: the dashboard directory is not a registered project.' }, { status: 400 });
      }
      const { getSharedIssueService } = await import('../services/issue-service-singleton.js');
      // Raw dashboard read-model issues — spawnSequencerAgent normalizes them
      // into tracker `Issue` objects (their human ref is `identifier`, not `ref`).
      const issues = getSharedIssueService().getIssues() as Array<Record<string, unknown>>;
      try {
        // spawnSequencerAgent reaps a finished lingering pass itself before
        // spawning, so a 409 below means a pass is genuinely still working.
        const agent = await spawnSequencerAgent(pass, { projectKey: key, projectRoot, issues });
        return jsonResponse({ status: 'spawned', agentId: agent.id, pass, project: key });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // Each project's sequencer is a singleton: spawnSequencerAgent refuses
        // while that project's pass is still running. A finished pass was
        // already reaped, so this is an active (or stuck) one. Surface it as an
        // actionable 409 instead of an unhandled 500 with a raw stack.
        // (PAN-1866: a stuck Haiku pass that overflowed its context blocked
        // every retry with an opaque "HTTP 500".)
        if (/already running/i.test(message)) {
          return jsonResponse(
            {
              error:
                `A sequencer pass for ${key} is still running. Wait for it to finish, or stop the ` +
                `${sequencerAgentIdFor(key)} agent in the dashboard, then start a new pass.`,
              code: 'sequencer_already_running',
            },
            { status: 409 },
          );
        }
        // D-7: an empty backlog is normal for a project, not a server fault.
        if (err instanceof TicketsNotReadError) {
          return jsonResponse({
            error: `${message} Open the project to have them read now, and start the pass when they are all there.`,
            code: 'tickets_not_read',
          }, { status: 409 });
        }
        if (err instanceof EmptyBacklogError) {
          return jsonResponse({ error: `Project ${key} has no open issues to rank.`, code: 'empty_backlog' }, { status: 422 });
        }
        console.error('[backlog] sequencer spawn failed:', message);
        return jsonResponse({ error: `Could not start the sequencer: ${message}` }, { status: 500 });
      }
    });
  })),
);

// ─── Operator-edit queue (PAN-6394 FR-32) ──────────────────────────────────────

/**
 * Operator edits run one at a time: each reads the file the previous one wrote.
 * PAN-1999 D-10: an edit names its project root; one queue still serializes
 * every project's edits, since edits are rare.
 */
let sequenceEditTail: Promise<unknown> = Promise.resolve();
function editSequence<T>(projectRoot: string, edit: (doc: SequenceDoc) => T): Promise<T> {
  const run = sequenceEditTail.then(async () => {
    const seqPath = sequenceMdPath(projectRoot);
    const doc = await readSequenceForEdit(seqPath);
    const result = edit(doc);
    if ((result as { ok?: boolean } | undefined)?.ok !== false) {
      writeSequenceMd(projectRoot, doc, { operatorEdit: true });
      sequenceCache.delete(seqPath);
    }
    return result;
  });
  sequenceEditTail = run.catch(() => undefined);
  return run;
}

const SEQUENCE_EDIT_STATUS_BY_CODE: Record<Extract<SequenceEditResult, { ok: false }>['code'], number> = {
  invalid: 400,
  'not-found': 404,
  conflict: 409,
};

/**
 * gate and planning never touch edges, so a SequenceCycleError here can only
 * come from a cycle already on disk (a hand edit, or an older build's
 * write) — unrelated to this edit, but still surfaced as 409 with the same
 * dismiss hint correctSequence gives its own callers, instead of falling
 * through to httpHandler's generic 500. Returns null on success so the
 * caller's own jsonResponse always wins.
 */
async function cycle409OrNull(edit: () => Promise<void>): Promise<ReturnType<typeof jsonResponse> | null> {
  try {
    await edit();
    return null;
  } catch (e) {
    if (e instanceof SequenceCycleError) {
      return jsonResponse({ error: `${e.message} Dismiss one of these dependencies first.` }, { status: 409 });
    }
    throw e;
  }
}

/**
 * Runs an operator edit through the queue and maps its outcome to a response:
 * a SequenceEditResult failure code to its status, a thrown SequenceCycleError
 * to 409 with a dismiss hint, a missing sequence.md to 404, success to 200
 * with `extra` merged in. Any other thrown error still reaches httpHandler's
 * 500 path.
 */
async function correctSequence(
  projectRoot: string,
  edit: (doc: SequenceDoc) => SequenceEditResult,
  extra: Record<string, unknown> = {},
): Promise<ReturnType<typeof jsonResponse>> {
  let result: SequenceEditResult;
  try {
    result = await editSequence(projectRoot, edit);
  } catch (e) {
    if (e instanceof SequenceCycleError) {
      return jsonResponse({ error: `${e.message} Dismiss one of these dependencies first.` }, { status: 409 });
    }
    if (e instanceof Error && e.message === 'sequence.md not found') {
      return jsonResponse({ error: e.message }, { status: 404 });
    }
    throw e;
  }
  if (result.ok) return jsonResponse({ status: 'ok', ...extra });
  return jsonResponse({ error: result.error }, { status: SEQUENCE_EDIT_STATUS_BY_CODE[result.code] });
}

// ─── Route: POST /api/backlog/sequence/gate ───────────────────────────────────

const postBacklogGateRoute = HttpRouter.add(
  'POST',
  '/api/backlog/sequence/gate',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const body = yield* readJsonBody;
    const issueId = String(body['issueId'] ?? '');
    const rawGate = String(body['gate'] ?? '');

    if (!issueId) return yield* Effect.fail(new Error('issueId is required') as never);
    // Accept the PAN-2006 vocabulary (auto/promote/vetoed) and the legacy
    // spellings (ready/blocked) as aliases during the cutover.
    if (!['auto', 'promote', 'vetoed', 'ready', 'blocked'].includes(rawGate))
      return yield* Effect.fail(new Error('gate must be auto, promote, or vetoed') as never);
    const gate = normalizeGate(rawGate); // 'auto' | 'promote' | 'vetoed'

    return yield* Effect.promise(async () => {
      // PAN-1999 FR-14: the issue's own project sequence.
      const { root } = await resolveBacklogProjectForIssue(issueId);
      // The `vetoed` label makes the hard veto visible and queryable on the ticket, and the Flywheel's
      // pickup honors it, also alone. So it goes first when the gate is relaxed (PAN-8053): while the
      // issue keeps it, nothing changes and the same click can be tried again.
      const vetoed = gate === 'vetoed';
      if (!vetoed) {
        const reason = await removeIssueVetoedLabel(issueId);
        if (reason === null) patchCachedLabels(issueId, [{ label: VETOED_LABEL, on: false }]);
        else if (reason && getSharedIssueService().getTrackerIssue(issueId)?.labels?.some((label) => label.toLowerCase() === VETOED_LABEL)) {
          return jsonResponse({ error: `${issueId} is still never picked up: ${reason}` }, { status: 409 });
        }
      }
      const cycleResponse = await cycle409OrNull(async () => {
        await editSequence(root, (doc) => {
          const node = doc.nodes.find((n) => n.issue.toUpperCase() === issueId.toUpperCase());
          if (!node) throw new Error(`issue ${issueId} not found in sequence`);
          // sequence.md keeps the legacy NodeGate spelling (auto/ready/blocked) to avoid a
          // schema migration; promote→ready, vetoed→blocked. The vocabulary is normalized on read.
          node.gate = gate === 'vetoed' ? 'blocked' : gate === 'promote' ? 'ready' : 'auto';
        });
      });
      if (cycleResponse) return cycleResponse;

      // sequence.md is the record of "Never", so a label that was not written is a note.
      let note: string | null = null;
      if (vetoed) {
        const reason = await applyIssueVetoedLabel(issueId);
        if (reason === null) patchCachedLabels(issueId, [{ label: VETOED_LABEL, on: true }]);
        else if (reason) note = `"Never" is saved in the backlog sequence, but the label "${VETOED_LABEL}" is not on the ticket: ${reason}`;
      }

      return jsonResponse({ status: 'ok', issueId, gate, ...(note ? { note } : {}) });
    });
  })),
);

// ─── Route: POST /api/backlog/sequence/planning ───────────────────────────────

const postBacklogPlanningRoute = HttpRouter.add(
  'POST',
  '/api/backlog/sequence/planning',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const body = yield* readJsonBody;
    const issueId = String(body['issueId'] ?? '');
    const planning = String(body['planning'] ?? '');

    if (!issueId) return yield* Effect.fail(new Error('issueId is required') as never);
    if (!['skip', 'auto', 'interactive'].includes(planning))
      return yield* Effect.fail(new Error('planning must be skip, auto, or interactive') as never);

    return yield* Effect.promise(async () => {
      const { root } = await resolveBacklogProjectForIssue(issueId);
      const cycleResponse = await cycle409OrNull(async () => {
        await editSequence(root, (doc) => {
          const node = doc.nodes.find((n) => n.issue.toUpperCase() === issueId.toUpperCase());
          if (!node) throw new Error(`issue ${issueId} not found in sequence`);
          node.planning = planning as 'skip' | 'auto' | 'interactive';
        });
      });
      if (cycleResponse) return cycleResponse;

      return jsonResponse({ status: 'ok', issueId, planning });
    });
  })),
);

// ─── Route: POST /api/backlog/sequence/dependency ──────────────────────────────
// PAN-6394 FR-6/FR-30: no route-scopes.ts row (D-12) — unlisted means admin, so
// an agent token cannot correct the sequence.

const postBacklogDependencyRoute = HttpRouter.add(
  'POST',
  '/api/backlog/sequence/dependency',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const body = yield* readJsonBody;

    const from = String(body['from'] ?? '').trim().toUpperCase();
    const to = String(body['to'] ?? '').trim().toUpperCase();

    return yield* Effect.promise(async () => {
      // PAN-1999 FR-14: a dependency lives in one project's sequence; there is no cross-project edge.
      const fromKey = from ? resolveProjectFromIssueSync(from)?.projectKey : undefined;
      const toKey = to ? resolveProjectFromIssueSync(to)?.projectKey : undefined;
      if (fromKey && toKey && fromKey !== toKey) {
        return jsonResponse({ error: 'from and to belong to different projects.' }, { status: 400 });
      }
      const { root } = await resolveBacklogProjectForIssue(from);
      return correctSequence(root, (doc) => applyDependencyEdit(doc, body), { from, to, action: body['action'] });
    });
  })),
);

// ─── Route: POST /api/backlog/sequence/zone-membership ────────────────────────
// PAN-6394 FR-6: no route-scopes.ts row (D-12) — unlisted means admin.

const postBacklogZoneMembershipRoute = HttpRouter.add(
  'POST',
  '/api/backlog/sequence/zone-membership',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const body = yield* readJsonBody;

    const issueId = String(body['issueId'] ?? '').trim().toUpperCase();

    return yield* Effect.promise(async () => {
      const { root } = await resolveBacklogProjectForIssue(issueId);
      return correctSequence(root, (doc) => applyZoneMembershipEdit(doc, body), {
        issueId,
        zone: String(body['zone'] ?? '').trim(),
        action: body['action'],
      });
    });
  })),
);

// ─── Route: POST /api/backlog/sequence/zones ───────────────────────────────────
// PAN-6394 FR-6: no route-scopes.ts row (D-12) — unlisted means admin.

const postBacklogZonesRoute = HttpRouter.add(
  'POST',
  '/api/backlog/sequence/zones',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const body = yield* readJsonBody;

    const projectParam = typeof body['project'] === 'string' && body['project'] ? body['project'] : undefined;

    return yield* Effect.promise(async () => {
      // PAN-1999 FR-13: the zone catalog of the named project; no key is the dashboard project.
      const project = await resolveBacklogProject(projectParam);
      if (!project.ok) return jsonResponse({ error: project.error }, { status: project.status });
      return correctSequence(project.root, (doc) => applyZoneCatalogEdit(doc, body), {
        id: String(body['id'] ?? '').trim(),
        action: body['action'],
      });
    });
  })),
);

// ─── Route: GET /api/backlog/next ────────────────────────────────────────────
// PAN-6395: what the Flywheel may start now and why the rest waits — the
// selection `selectStartable` makes from the pickup context (pickup-input.ts).

function issueTitles(): Map<string, string> {
  const titles = new Map<string, string>();
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getSharedIssueService } = require('../services/issue-service-singleton.js') as typeof import('../services/issue-service-singleton.js');
    for (const issue of getSharedIssueService().getIssues() as Array<Record<string, unknown>>) {
      const id = typeof issue['identifier'] === 'string' ? issue['identifier'].toUpperCase() : '';
      const title = typeof issue['title'] === 'string' ? issue['title'] : '';
      if (id && title) titles.set(id, title);
    }
  } catch { /* titles optional */ }
  return titles;
}

/** A failure reading the start selection; the route answers 500 with its message. */
class BacklogNextError extends Data.TaggedError('BacklogNextError')<{ readonly cause: unknown }> {}

const getBacklogNextRoute = HttpRouter.add(
  'GET',
  '/api/backlog/next',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(request.url, 'http://localhost');
    const slotsRaw = url.searchParams.get('slots');
    const slots = slotsRaw !== null && /^\d+$/.test(slotsRaw) ? Number(slotsRaw) : undefined;
    const projectKey = url.searchParams.get('project') || undefined;
    const bookId = url.searchParams.get('book') || undefined;
    return yield* Effect.tryPromise({
      try: async () => {
        let root = process.cwd();
        if (projectKey) {
          const entry = listProjectsSync().find((candidate) => candidate.key === projectKey);
          if (!entry) return jsonResponse({ error: `Project ${projectKey} is not registered.` }, 404);
          root = resolveProjectPath(entry.config);
        }
        let loaded;
        try {
          loaded = await loadStartSelectionInput(root, { ...(slots !== undefined ? { slots } : {}), ...(bookId ? { bookId } : {}) });
        } catch (error) {
          if (error instanceof BookNotFoundError) return jsonResponse({ error: `Order book ${error.bookId} was not found, or it is complete.` }, 404);
          throw error;
        }
        const selection = selectStartable(loaded.input);
        const titles = issueTitles();
        return jsonResponse({
          root,
          sequence: loaded.sequence,
          sequenceError: loaded.sequenceError ?? null,
          book: loaded.bookId,
          slots: loaded.slots,
          inFlight: loaded.inFlight,
          start: selection.start.map((entry) => ({
            issue: entry.issue, rank: entry.rank, size: entry.size, source: entry.source,
            title: titles.get(entry.issue.toUpperCase()) ?? '',
          })),
          waiting: selection.waiting.map((entry) => ({
            issue: entry.issue, reason: entry.reason, sentence: describeWaitReason(entry.reason),
            title: titles.get(entry.issue.toUpperCase()) ?? '',
          })),
        });
      },
      catch: (cause) => new BacklogNextError({ cause }),
    }).pipe(Effect.catchTag('BacklogNextError', (error) =>
      Effect.succeed(jsonResponse({ error: error.cause instanceof Error ? error.cause.message : String(error.cause) }, 500))));
  })),
);

// ─── Route: GET /api/backlog/blocker-landings ─────────────────────────────────
// PAN-8314: whether merged blockers have landed, for the deacon and the CLI. An issue without an entry has to be closed.

const getBlockerLandingsRoute = HttpRouter.add(
  'GET',
  '/api/backlog/blocker-landings',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const ids = (new URL(request.url, 'http://localhost').searchParams.get('issues') ?? '').split(',').map((id) => id.trim()).filter(Boolean);
    if (ids.length > MAX_LANDING_IDS) return jsonResponse({ error: `At most ${MAX_LANDING_IDS} issues in one request.` }, 400);
    const malformed = ids.find((id) => parseIssueId(id) === null);
    if (malformed !== undefined) return jsonResponse({ error: `${malformed} is not an issue ID.` }, 400);
    return jsonResponse({ landings: Object.fromEntries(yield* Effect.promise(() => readDashboardBlockerLandings(ids))) });
  })),
);

// ─── Route: GET /api/backlog/forecast ─────────────────────────────────────────
// PAN-2005: the pickup forecast (waves / lanes / cohort / stats) computed entirely
// from the shared pickup module so the UI can never diverge from the Flywheel.

const getBacklogForecastRoute = HttpRouter.add(
  'GET',
  '/api/backlog/forecast',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(request.url, 'http://localhost');
    const n = Math.max(1, Math.min(20, Number.parseInt(url.searchParams.get('n') ?? '5', 10) || 5));
    const projectParam = url.searchParams.get('project') || undefined;
    return yield* Effect.tryPromise({
      try: async () => {
        const project = await resolveBacklogProject(projectParam);
        if (!project.ok) return jsonResponse({ error: project.error }, { status: project.status });
        const projectRoot = project.root;
        // PAN-6395 FR-40: the fresh pickup context, so waves and lanes respect dependencies and zones.
        const { read, lk } = await buildPickupContext(projectRoot);
        if (read.kind === 'absent') {
          return jsonResponse({ n, stats: null, inFlight: [], needsPlanning: [], waves: [], lanes: { blocks: [], makespan: 0 }, cohort: [], epics: [], contains: [] });
        }
        if (read.kind === 'invalid') throw new Error(`parse error: ${read.error}`);
        const nodes = read.doc.nodes;

        // Per-issue display meta (title/importance/score/why) to enrich the module's
        // ForecastNode (which only carries issue/rank/size/state).
        const titleByIssue = new Map<string, string>();
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { getSharedIssueService } = require('../services/issue-service-singleton.js') as typeof import('../services/issue-service-singleton.js');
          for (const issue of getSharedIssueService().getIssues() as Array<Record<string, unknown>>) {
            const id = typeof issue['identifier'] === 'string' ? issue['identifier'].toUpperCase() : '';
            const title = typeof issue['title'] === 'string' ? issue['title'] : '';
            if (id && title) titleByIssue.set(id, title);
          }
        } catch { /* titles optional */ }
        const metaById = new Map(nodes.map((x) => [x.issue, x]));
        const enrich = (f: ForecastNode) => {
          const m = metaById.get(f.issue);
          return {
            ...f,
            title: titleByIssue.get(f.issue.toUpperCase()) ?? '',
            importance: m?.importance ?? 'medium',
            score: m?.score ?? 0,
            why: m?.why ?? '',
          };
        };

        const inFlight = nodes
          .map((x) => ({ issue: x.issue, rank: x.rank, size: x.size, state: classifyIssue(x, lk) }))
          .filter((x) => x.state.inPipeline)
          .sort((a, b) => a.rank - b.rank)
          .map(enrich);
        // PAN-2059 + vision.mdx: when auto-pickup is ON the toggle blanket-releases the
        // backlog, so the forecast's pickable/waves/lanes/cohort must reflect that too —
        // keeping the dashboard view and the Flywheel's pick decision in lockstep (PAN-2006).
        const autoPickup = isFlywheelAutoPickupBacklog();
        const needsPlanning = selectNeedsPlanning(nodes, lk, { cap: n * 2 }).map(enrich);
        const waves = computeWaves(read.doc, lk, n, autoPickup).map((w) => w.map(enrich));
        const lanesRaw = computeLanes(read.doc, lk, n, autoPickup);
        const lanes = {
          makespan: lanesRaw.makespan,
          blocks: lanesRaw.blocks.map((b: LaneBlock) => ({ ...enrich(b), lane: b.lane, start: b.start, end: b.end })),
        };
        const cohort = computeCohort(read.doc, lk, n, autoPickup);
        const stats = computeStats(nodes, lk, autoPickup);
        const groups = computeEpicGroups(nodes, read.doc.edges, lk);
        const epics = groups.epics.map((e) => ({
          issue: e.issue,
          title: titleByIssue.get(e.issue.toUpperCase()) ?? '',
        }));

        return jsonResponse({ n, stats, inFlight, needsPlanning, waves, lanes, cohort, epics, contains: groups.contains });
      },
      catch: (err) => new Error(String(err)),
    });
  })),
);

/**
 * PAN-8032: the next read answers with the labels just written, and the state of the issue follows, without
 * waiting for the tracker poll. Only a row the cache holds: a miss would make `patchIssue` read a whole tracker.
 */
function patchCachedLabels(issueId: string, written: ReadonlyArray<{ label: string; on: boolean }>): void {
  const issues = getSharedIssueService();
  const before = issues.getTrackerIssue(issueId)?.labels;
  if (!before || written.length === 0) return;
  const kept = before.filter((label) => !written.some((change) => change.label === label.toLowerCase()));
  issues.patchIssue(issueId, { labels: [...kept, ...written.filter(({ on }) => on).map(({ label }) => label)] });
}

// ─── Route: POST /api/backlog/sequence/labels — editor toggles (PAN-2006 WI-8) ─

const postBacklogLabelsRoute = HttpRouter.add(
  'POST',
  '/api/backlog/sequence/labels',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const body = yield* readJsonBody;
    const issueId = String(body['issueId'] ?? '');
    if (!issueId) return yield* Effect.fail(new Error('issueId is required') as never);
    const caller = parkerForRequest(request, body['agentId']);
    if (!caller.ok) return caller.response;

    return yield* Effect.promise(async () => {
      // PAN-7962: first, so that a refusal changes nothing else.
      let note: string | null = null;
      const cached = (getSharedIssueService().getIssues() as Array<Record<string, unknown>>)
        .find((candidate) => String(candidate['identifier'] ?? '').toUpperCase() === issueId.toUpperCase());
      const labels = (Array.isArray(cached?.['labels']) ? cached['labels'] as unknown[] : [])
        .map((label) => (typeof label === 'string' ? label : String((label as { name?: string } | null)?.name ?? '')));
      // PAN-8472: an agent unparks only what an agent parked.
      if (body['parked'] === false) {
        const result = await unparkIssue(issueId, labels, caller.by);
        if (!result.unparked) return jsonResponse({ error: result.reason }, { status: 409 });
        note = result.note;
      }
      const written = body['parked'] === false ? [{ label: PARKED_LABEL, on: false }] : [];
      // PAN-8053: first too, so that a refused Park does not dismiss the objection that holds the issue.
      if (body['parked'] === true) {
        const reason = typeof body['reason'] === 'string' ? body['reason'] : undefined;
        const result = await parkIssue(issueId, { by: caller.by, reason, labels });
        if (!result.parked) return jsonResponse({ error: result.reason }, { status: 409 });
        note = result.note;
        if (result.label) written.push({ label: PARKED_LABEL, on: true });
        // A line adds no label to the cached row, and the state of the issue must still follow.
        else getSharedIssueService().scheduleDerivedStateRefreshForIssues([{ identifier: issueId }]);
      }
      // PAN-2059 pickup-gate toggles: Release (the operator's "go" after reviewing the plan)
      // and the override of an objection flow through here too.
      const writes: Array<{ label: string; on: boolean; write: (id: string) => Promise<string | null> }> = [];
      if (typeof body['ready'] === 'boolean') writes.push({ label: READY_LABEL, on: body['ready'], write: body['ready'] ? applyIssueReadyLabel : removeIssueReadyLabel });
      if (typeof body['blocksMain'] === 'boolean') writes.push({ label: BLOCKS_MAIN_LABEL, on: body['blocksMain'], write: body['blocksMain'] ? applyIssueBlocksMainLabel : removeIssueBlocksMainLabel });
      if (typeof body['released'] === 'boolean') writes.push({ label: RELEASED_LABEL, on: body['released'], write: body['released'] ? applyIssueReleasedLabel : removeIssueReleasedLabel });
      if (typeof body['objection'] === 'boolean') writes.push({ label: OBJECTION_LABEL, on: body['objection'], write: body['objection'] ? applyIssueObjectionLabel : removeIssueObjectionLabel });

      const refused: string[] = [];
      for (const { label, on, write } of writes) {
        const refusal = await write(issueId);
        if (refusal === null) written.push({ label, on });
        else refused.push(refusal);
      }
      patchCachedLabels(issueId, written);
      if (refused.length > 0) {
        const failed = body['parked'] === true ? 'is parked, but not everything was changed as asked' : 'was not changed as asked';
        return jsonResponse({ error: `${issueId} ${failed}: ${[...new Set(refused)].join('; ')}` }, { status: 409 });
      }
      return jsonResponse({ status: 'ok', issueId, ...(note ? { note } : {}) });
    });
  })),
);

// ─── Route: GET /api/backlog/issue-state — single-issue pickup state (PAN-2059) ─
// Focused per-issue read for the issue cockpit / overlay pickup controls so they
// don't pull the whole 549-node sequence. Same classifier as /sequence (single
// source of truth). Works even when the issue isn't in sequence.md: state is
// label-derived; gate/planning then return defaults with inSequence=false (the UI
// hides the sequence-only gate/planning controls in that case). PAN-5928: the
// classifier runs against the issue's own project root (via resolveProjectFromIssue)
// when it resolves to a path on disk, so a polyrepo issue's workspace-only spec is
// reachable. PAN-1999: sequence.md comes from that same project root's plan home.

const getBacklogIssueStateRoute = HttpRouter.add(
  'GET',
  '/api/backlog/issue-state',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(request.url, 'http://localhost');
    const issueId = (url.searchParams.get('issueId') ?? '').trim();
    if (!issueId) return yield* Effect.fail(new Error('issueId is required') as never);
    const project = yield* resolveProjectFromIssue(issueId).pipe(Effect.catch(() => Effect.succeed(null)));
    // Membership in the active order book counts as released for pickup (pickup.ts).
    // Async file I/O; a failed lookup reads as "not a member" (PAN-6327).
    const activeBookMember = yield* Effect.promise(async () => {
      const root = project?.projectPath && await stat(project.projectPath).then(() => true, () => false) ? project.projectPath : process.cwd();
      try { return (await activeOrderBookIssues(root)).has(issueId.toUpperCase()); } catch { return false; }
    });
    return yield* Effect.tryPromise({
      try: async () => {
        const cwdRoot = process.cwd();
        const resolved = project?.projectPath;
        const classifyRoot = resolved && await stat(resolved).then(() => true, () => false) ? resolved : cwdRoot;
        const lookups = await buildClassifyLookups(classifyRoot, { candidateIssues: [issueId] });

        // Pull the operator gate + planning mode from sequence.md when the issue is
        // ranked there; otherwise leave them at defaults and flag inSequence=false.
        let gate = 'auto';
        let planning: string | null = null;
        let inSequence = false;
        let rank: number | null = null;
        let condition: string | null = null;
        // PAN-1999 FR-14: the issue's own project sequence (plan-home aware).
        const read = await readSequenceCached(sequenceMdPath(classifyRoot));
        if (read.kind === 'ok') {
          const node = read.doc.nodes.find((n) => n.issue.toUpperCase() === issueId.toUpperCase());
          if (node) { gate = node.gate; planning = node.planning; inSequence = true; rank = node.rank; condition = node.condition; }
        }

        const state = classifyIssue({ issue: issueId, gate } as unknown as Parameters<typeof classifyIssue>[0], lookups);
        // PAN-6395: the dependency or zone wait `pan start` warns about and the header chip shows.
        // PAN-8078: a check that failed is said, so that a start does not take it for "waits for nothing".
        let constraintUnread = read.kind === 'invalid';
        const constraint = await pickupConstraintForIssue(issueId, classifyRoot).catch(() => { constraintUnread = true; return null; });
        return jsonResponse({
          issueId, state, gate, planning, inSequence, rank, condition, autoPickupBacklog: isFlywheelAutoPickupBacklog(), activeBookMember,
          constraint, constraintSentence: constraint ? describeWaitReason(constraint) : null, constraintUnread,
        });
      },
      catch: (err) => new Error(String(err)),
    });
  })),
);

// ─── Route: POST /api/backlog/sequence/clear — delete the sequencing ──────────
// Removes the ranked sequence (sequence.md + the disposable DB cache). Recoverable:
// a re-sequence pass regenerates it. The operator gate fields live in sequence.md, so
// clearing also drops operator overrides — intentional ("delete the sequencing").

const postBacklogClearRoute = HttpRouter.add(
  'POST',
  '/api/backlog/sequence/clear',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const body = yield* readJsonBody;
    const projectParam = typeof body['project'] === 'string' && body['project'] ? body['project'] : undefined;
    return yield* Effect.tryPromise({
      try: async () => {
        // PAN-1999 FR-13: clear one project's sequence; no key is the dashboard project.
        const project = await resolveBacklogProject(projectParam);
        if (!project.ok) return jsonResponse({ error: project.error }, { status: project.status });
        const seqPath = sequenceMdPath(project.root);
        await rm(seqPath, { force: true });
        sequenceCache.delete(seqPath);
        return jsonResponse({ status: 'ok', cleared: true, project: project.key });
      },
      catch: (err) => new Error(String(err)),
    });
  })),
);

// ─── Route: GET /api/backlog/sequencer-status — live pass progress ────────────
// The sequencer is a single LLM pass with no per-issue telemetry, so "processed" is a
// best-effort count of distinct issue ids the agent has emitted in its OUTPUT (assistant
// messages) so far — the input manifest (which lists all ids) is excluded. total = the
// manifest the pass is ranking. Lets the UI show a live "ranking X of Y" indicator.
//
// PAN-6440: every open tab polls this route; backlog-sequencer-progress.ts caches the
// manifest total and reads the transcript incrementally, per path (PAN-1999 D-12).

const getSequencerStatusRoute = HttpRouter.add(
  'GET',
  '/api/backlog/sequencer-status',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const projectParam = new URL(request.url, 'http://localhost').searchParams.get('project') || undefined;
    return yield* Effect.promise(async () => {
      const project = await resolveBacklogProject(projectParam);
      if (!project.ok) return jsonResponse({ error: project.error }, { status: project.status });
      const { key, root } = project;
      // PAN-1999: an unregistered dashboard directory has no project sequencer.
      if (key === null) return jsonResponse({ running: false, total: 0, processed: 0, startedAt: null, project: null, failure: null });
      const agentId = sequencerAgentIdFor(key);
      // The one-shot sequencer session lingers after it finishes, so "alive" alone
      // would falsely read as running. A pass is done once it writes a fresh
      // sequence.md (mtime >= startedAt) or its runtime is idle.
      const { running, startedAt } = await getSequencerRunStatus(root, agentId);

      const total = await manifestTotal(manifestPathFor(root));

      let processed = 0;
      if (running) {
        try {
          const tx = await resolvePiSessionPath(agentId);
          if (tx) {
            const ids = await sequencerProcessedIds(tx);
            processed = total > 0 ? Math.min(ids.size, total) : ids.size;
          }
        } catch { /* transcript not resolvable or unreadable — leave processed at 0 */ }
      }

      // PAN-6982: a start that never reached running says so, with its reason.
      const failure = running ? null : await getSequencerStartFailure(root, agentId);
      return jsonResponse({ running, total, processed, startedAt, project: key, failure });
    });
  })),
);

// ─── Compose all routes into a single Layer ───────────────────────────────────

export const backlogRouteLayer = Layer.mergeAll(
  getBacklogSequenceRoute,
  postBacklogRegenerateRoute,
  postBacklogGateRoute,
  postBacklogPlanningRoute,
  postBacklogDependencyRoute,
  postBacklogZoneMembershipRoute,
  postBacklogZonesRoute,
  getBacklogForecastRoute,
  getBacklogNextRoute,
  getBlockerLandingsRoute,
  postBacklogLabelsRoute,
  getBacklogIssueStateRoute,
  postBacklogClearRoute,
  getSequencerStatusRoute,
);

export default backlogRouteLayer;
