import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { WORKFLOW_LABELS } from '../../core/state-mapping.js';
import { getProjectPanPaths } from '../pan-dir/paths.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import type { Issue, IssueState, TrackerType } from '../tracker/interface.js';
import { parseSequenceMd, sequenceMdPath } from './sequence-io.js';
import type { SequenceDoc } from './types.js';
import { buildTrackerTextEnvelope } from '../tracker/untrusted-text.js';
import { RALLY_ID } from '../issue-id-pattern.js';

export type BacklogManifestEntry = {
  id: string;
  title: string;
  labels: string[];
  priority: number | undefined;
  ageMs: number;
  inPipeline: boolean;
  hasPrd: boolean;
  ready: boolean;
  updatedAt: string;
  /** Epic container (`[EPIC]` title prefix or `epic` label) — not directly workable. */
  isEpic: boolean;
  /** Epic this issue declares membership in via "Part of #N" in its body, if any. */
  partOf?: string;
};

export type BatchedBodyAccessor = {
  count: number;
  /** Each body is tracker text inside the untrusted-data envelope (PAN-5696). */
  getBatch(batchIndex: number, batchSize: number): Array<{ id: string; body: string }>;
};

export type CollectOpenBacklogResult = {
  manifest: BacklogManifestEntry[];
  bodies: BatchedBodyAccessor;
  priorSequence: SequenceDoc | null;
};

const CLOSED_STATES = new Set(['closed', 'cancelled']);

/**
 * Map a dashboard canonical status (or a raw tracker status) onto the
 * tracker-library {@link IssueState} union that {@link collectOpenBacklog}
 * expects. Dashboard read-model issues carry `canonicalStatus`/`state` values
 * like `done`/`canceled`/`verifying_on_main`; the backlog library only knows
 * `open`/`in_progress`/`in_review`/`closed`.
 */
function canonicalToIssueState(raw: string): IssueState {
  const c = raw.toLowerCase();
  if (['done', 'closed', 'completed', 'canceled', 'cancelled', 'duplicate', 'wontfix'].includes(c)) return 'closed';
  if (['in_review', 'in review', 'review', 'qa', 'testing'].includes(c)) return 'in_review';
  if (['in_progress', 'in progress', 'started', 'active', 'verifying', 'verifying_on_main', 'verifying on main'].includes(c)) return 'in_progress';
  return 'open'; // backlog, todo, ready, triage, unknown, ''
}

/**
 * Adapt the dashboard read-model issue objects returned by
 * `getSharedIssueService().getIssues()` into tracker-library {@link Issue}
 * objects. The two shapes diverge: the dashboard keys the human ref as
 * `identifier` (e.g. "PAN-302") with no `ref` field, and its `state` is a
 * canonical dashboard status, not an {@link IssueState}. Feeding the raw
 * dashboard objects straight into {@link collectOpenBacklog} made
 * `getReviewStatusSync(issue.ref)` receive `undefined` and crash on
 * `undefined.toUpperCase()` — so every sequencer pass died before spawning.
 *
 * Issues without a usable human ref are dropped (they cannot be ranked).
 */
export function normalizeBacklogIssues(
  raw: ReadonlyArray<Record<string, unknown>>,
): Issue[] {
  const out: Issue[] = [];
  for (const r of raw) {
    const ref = String(r['identifier'] ?? r['ref'] ?? '').trim();
    if (!ref) continue;
    const stateRaw = String(r['canonicalStatus'] ?? r['state'] ?? r['status'] ?? '');
    out.push({
      id: String(r['id'] ?? ref),
      ref,
      title: String(r['title'] ?? ''),
      description: String(r['description'] ?? ''),
      state: canonicalToIssueState(stateRaw),
      labels: Array.isArray(r['labels']) ? (r['labels'] as string[]) : [],
      url: String(r['url'] ?? ''),
      tracker: (typeof r['source'] === 'string' ? r['source'] : 'github') as TrackerType,
      priority: typeof r['priority'] === 'number' ? r['priority'] : undefined,
      createdAt: String(r['createdAt'] ?? ''),
      updatedAt: String(r['updatedAt'] ?? ''),
    });
  }
  return out;
}

/**
 * The read-model issues whose project resolves to `projectKey` — the same
 * rule a PAN-1999 sequencing pass uses to scope its own project
 * (`resolveProjectFromIssueSync(issue.ref, issue.labels)?.projectKey`), so a
 * backlog view's "not yet ranked" set always matches what the next pass for
 * that project would rank.
 */
export function projectScopedIssues(raw: ReadonlyArray<Record<string, unknown>>, projectKey: string | null): Issue[] {
  return normalizeBacklogIssues(raw).filter(
    (issue) => resolveProjectFromIssueSync(issue.ref, issue.labels)?.projectKey === projectKey,
  );
}

/** The open ones: the set the next pass for `projectKey` would rank (same CLOSED_STATES rule as collectOpenBacklog). */
export function openProjectIssues(raw: ReadonlyArray<Record<string, unknown>>, projectKey: string | null): Issue[] {
  return projectScopedIssues(raw, projectKey).filter((issue) => !CLOSED_STATES.has(issue.state));
}

/**
 * PAN-7460: labels that move with the pipeline or that pickup reads live. A
 * ranking does not depend on them, so they never make a pass due.
 */
const ORDER_IGNORED_LABELS = new Set([
  ...WORKFLOW_LABELS,
  'in-planning', 'ready-for-merge', 'closed-out', 'todo', 'review: approved', 'review: failed',
  'merge-agent', 'auto-merge', 'hold-for-uat', 'ready', 'released', 'parked', 'needs-design',
  'needs-discussion', 'vetoed', 'objection',
]);

/**
 * PAN-7460: the facts that can change the order, as one hash: the set of open
 * issues and each one's title, body, priority and labels. A closed issue leaves
 * the set, so closing one changes the key.
 */
export function backlogOrderKey(issues: readonly Issue[]): string {
  const facts = issues
    .filter((issue) => !CLOSED_STATES.has(issue.state))
    .sort((a, b) => a.ref.localeCompare(b.ref))
    .map((issue) => [
      issue.ref,
      issue.title,
      issue.description,
      issue.priority ?? null,
      issue.labels.map((label) => label.toLowerCase()).filter((label) => !ORDER_IGNORED_LABELS.has(label)).sort(),
    ]);
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex');
}

const EPIC_TITLE_RE = /^\s*\[EPIC\]/i;

/** An issue is an epic if its title is prefixed `[EPIC]` or it carries the `epic` label. */
export function detectIsEpic(title: string, labels: readonly string[]): boolean {
  return EPIC_TITLE_RE.test(title) || labels.some((l) => l.toLowerCase() === 'epic');
}

/**
 * Parse an explicit epic-membership declaration ("Part of #N") from an issue body.
 * Returns the epic's ref using the child's own prefix (PAN-2076 body "Part of #2075"
 * → "PAN-2075"), or undefined if none is declared or it points at the issue itself.
 */
export function detectPartOf(childRef: string, body: string): string | undefined {
  const m = /\bpart of\s+#(\d+)\b/i.exec(body);
  if (!m) return undefined;
  const prefix = childRef.split('-')[0];
  if (!prefix) return undefined;
  const epicRef = `${prefix}-${m[1]}`;
  return epicRef === childRef.toUpperCase() ? undefined : epicRef;
}

export async function collectOpenBacklog(
  projectRoot: string,
  issues: Issue[],
  opts?: {
    hasPrdFn?: (issueId: string) => boolean;
    hasSpecFn?: (issueId: string) => boolean;
  },
): Promise<CollectOpenBacklogResult> {
  const now = Date.now();

  const openIssues = issues.filter((issue) => !CLOSED_STATES.has(issue.state));

  // Build per-issue lookup sets once (filesystem scans are cheap when batched).
  const paths = getProjectPanPaths(projectRoot);
  const specsDir = paths.specsDir;
  const workspacesDir = join(projectRoot, 'workspaces');
  const issuesWithSpecs = new Set<string>();
  if (!opts?.hasSpecFn) {
    if (existsSync(specsDir)) {
      for (const f of readdirSync(specsDir)) {
        const match = new RegExp(`^[\\d-]+-(${RALLY_ID}|[A-Z]+-\\d+)-`, 'i').exec(f);
        if (match) issuesWithSpecs.add(match[1]!.toUpperCase());
      }
    }
  }

  const manifest: BacklogManifestEntry[] = openIssues.map((issue) => {
    // In the pipeline == the issue has a workspace. An issue whose work has
    // started has a worktree; one whose work has finished still has it until
    // close-out archives it. There is no stored pipeline row to consult
    // (PAN-3917).
    const inPipeline = existsSync(join(workspacesDir, `feature-${issue.ref.toLowerCase()}`));

    const hasPrd = opts?.hasPrdFn
      ? opts.hasPrdFn(issue.ref)
      : existsSync(join(paths.draftsDir, `${issue.ref.toLowerCase()}.md`)) ||
        existsSync(join(paths.draftsDir, `${issue.ref.toUpperCase()}.md`));

    const ready = opts?.hasSpecFn
      ? opts.hasSpecFn(issue.ref)
      : issuesWithSpecs.has(issue.ref.toUpperCase());

    const createdMs = issue.createdAt ? new Date(issue.createdAt).getTime() : now;

    return {
      id: issue.ref,
      title: issue.title,
      labels: issue.labels,
      priority: issue.priority,
      ageMs: now - createdMs,
      inPipeline,
      hasPrd,
      ready,
      updatedAt: issue.updatedAt,
      isEpic: detectIsEpic(issue.title, issue.labels),
      partOf: detectPartOf(issue.ref, issue.description),
    };
  });

  const bodies: BatchedBodyAccessor = {
    count: openIssues.length,
    getBatch(batchIndex: number, batchSize: number) {
      const start = batchIndex * batchSize;
      const batch = openIssues.slice(start, start + batchSize);
      return batch.map((issue) => ({
        id: issue.ref,
        body: buildTrackerTextEnvelope({ source: issue.tracker, kind: 'issue-body', text: issue.description ?? '' }),
      }));
    },
  };

  // PAN-1999 D-11: the plan home's backlog dir, the same place writeSequenceMd writes.
  const sequencePath = sequenceMdPath(projectRoot);
  let priorSequence: SequenceDoc | null = null;
  if (existsSync(sequencePath)) {
    const md = readFileSync(sequencePath, 'utf-8');
    const result = parseSequenceMd(md);
    if (result.ok) {
      priorSequence = result.doc;
    }
  }

  return { manifest, bodies, priorSequence };
}
