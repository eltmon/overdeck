/**
 * PAN-6515: acceptance results in Work.
 *
 * One component, `AcceptanceSummary`, in three variants (PRD D-10): `details`
 * on the issue drawer's Overview tab, `full` on Changes → Acceptance, and `row`
 * on the rows of Work, Merge (PAN-8037). `AcceptancePanel` fetches one issue for
 * the drawer; `useAcceptanceRows` fetches the rows once per project per 25 IDs (D-1,
 * NFR-3).
 *
 * The server names each criterion's status (D-2); this module only renders the
 * word, never computes it, so an old green result can never show as current.
 * A response whose `enabled` is not the boolean `true` counts as disabled, and
 * the `details` and `row` variants render nothing until the project answers
 * `enabled: true`, so a project without opt-in looks unchanged (D-9, NFR-1).
 *
 * Every receipt, observation, title and evidence string renders as React text
 * (NFR-4). Buttons stop `mousedown` and `click` propagation, because the `row`
 * variant sits inside a row that can act on them itself. Rows are keyed by
 * criterion so a refetch keeps focus (D-14); queries poll only while a replay
 * job runs (D-13).
 *
 * Replay (D-11) is offered only on a row whose shown receipt is at the head or
 * whose head is unknown, never on a stale row: a replay re-checks the
 * receipt's own commit and cannot make an old result current. While a replay
 * runs, the button is `aria-disabled` (not `disabled`) so it keeps focus.
 * A failed row can be sent back to its worker, and every row lists the messages
 * that were sent for it (`acceptance-follow-up.tsx`, PAN-7865).
 *
 * Evidence opens inline below its button and the panel never writes the URL,
 * so Work's filters and focus stay where they were (D-14).
 */
import { useId, useState } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useProjectResolver } from '../lib/selectors/projectOf';
import { cn } from '../lib/utils';
import { dashboardMutationJsonHeaders } from '../lib/wsTransport';
import { fetchRegisteredProjects } from './CommandDeck/UnknownProjectState';
import { FollowUpList, SendBackControl, shortSha, stopRowEvents, type FollowUpSummary } from './acceptance-follow-up';

export type AcceptanceCriterionStatus = 'passed' | 'failed' | 'absent' | 'stale' | 'unavailable';

export interface AcceptanceHead {
  sha: string;
  source: 'workspace' | 'branch' | 'remote-branch';
}

export interface AcceptanceObservation {
  name: string;
  expected: string;
  actual: string;
  passed: boolean;
}

export interface AcceptanceReceiptSummary {
  evaluationId: string;
  scenarioDigest: string;
  replayOf: string | null;
  commit: string;
  outcome: 'pass' | 'fail' | 'unknown';
  reason: string | null;
  detail: string | null;
  observations: AcceptanceObservation[];
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  evidence: Array<{ name: string; bytes: number }>;
  dropped: string[];
  replayable: boolean;
}

export interface AcceptanceCriterionView {
  itemId: string;
  subItemId: string;
  title: string;
  scenarioId: string;
  status: AcceptanceCriterionStatus;
  reason: string | null;
  receipt: AcceptanceReceiptSummary | null;
  receiptCount: number;
  /** Oldest first, for any scenario version and commit. */
  followUps: FollowUpSummary[];
}

export interface AcceptanceReplayJob {
  replayOf: string;
  issueId: string;
  criterion: { itemId: string; subItemId: string };
  key: string;
  status: 'running' | 'recorded' | 'refused' | 'error';
  startedAt: string;
  finishedAt: string | null;
  evaluationId: string | null;
  outcome: 'pass' | 'fail' | 'unknown' | null;
  reason: string | null;
  detail: string | null;
}

export type AcceptanceIssueView =
  | {
      issueId: string;
      status: 'ready';
      head: AcceptanceHead | null;
      criteria: AcceptanceCriterionView[];
      counts: Record<AcceptanceCriterionStatus, number>;
      replays: AcceptanceReplayJob[];
    }
  | { issueId: string; status: 'unavailable'; reason: string };

export interface AcceptanceProjectView {
  projectKey: string;
  enabled: boolean;
  issues: Record<string, AcceptanceIssueView>;
}

export type AcceptanceFetchResult =
  | { status: 'ok'; view: AcceptanceProjectView }
  | { status: 'denied' }
  | { status: 'error' };

const STALE_TIME_MS = 30_000;
const REPLAY_POLL_MS = 5_000;
const MAX_IDS_PER_READ = 25;
const STATUS_ORDER: readonly AcceptanceCriterionStatus[] = ['passed', 'failed', 'stale', 'absent', 'unavailable'];
const STATUS_CLASS: Record<AcceptanceCriterionStatus, string> = {
  passed: 'text-state-done',
  failed: 'text-state-stuck',
  stale: 'text-muted-foreground',
  absent: 'text-muted-foreground',
  unavailable: 'text-muted-foreground',
};
const NOTICE_CLASS = 'text-[12px] text-muted-foreground';

function normalizeIds(ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => id.trim().toUpperCase()).filter((id) => id.length > 0))].sort();
}

/** The project read (D-1). Never throws: 401/403 → denied, anything else unexpected → error. */
export async function fetchAcceptance(projectKey: string, issueIds: readonly string[]): Promise<AcceptanceFetchResult> {
  const ids = normalizeIds(issueIds);
  const query = ids.length > 0 ? `?issues=${ids.map(encodeURIComponent).join(',')}` : '';
  try {
    const response = await fetch(`/api/projects/${encodeURIComponent(projectKey)}/acceptance${query}`);
    if (response.status === 401 || response.status === 403) return { status: 'denied' };
    if (!response.ok) return { status: 'error' };
    const body = (await response.json().catch(() => null)) as Partial<AcceptanceProjectView> | null;
    const enabled = body?.enabled === true;
    const issues = enabled && body?.issues && typeof body.issues === 'object' ? body.issues : {};
    return { status: 'ok', view: { projectKey, enabled, issues } };
  } catch {
    return { status: 'error' };
  }
}

function anyRunningReplay(result: AcceptanceFetchResult | undefined): boolean {
  if (result?.status !== 'ok') return false;
  return Object.values(result.view.issues).some(
    (issue) => issue.status === 'ready' && (issue.replays ?? []).some((job) => job.status === 'running'),
  );
}

function refetchWhileReplaying(query: { state: { data: AcceptanceFetchResult | undefined } }): number | false {
  return anyRunningReplay(query.state.data) ? REPLAY_POLL_MS : false;
}

function acceptanceQuery(projectKey: string, ids: string[]) {
  return {
    queryKey: ['acceptance', projectKey, ids.join(',')],
    queryFn: () => fetchAcceptance(projectKey, ids),
    staleTime: STALE_TIME_MS,
    refetchInterval: refetchWhileReplaying,
  };
}

type LoadStatus = 'loading' | 'ok' | 'denied' | 'error';

function loadStatus(data: AcceptanceFetchResult | undefined): LoadStatus {
  return data ? data.status : 'loading';
}

/** Whether a project opted in, for entry links (ProjectHome, the conversation menu). */
export function useAcceptanceProject(projectKey: string | null): { enabled: boolean; status: LoadStatus } {
  const { data } = useQuery({ ...acceptanceQuery(projectKey ?? '', []), enabled: !!projectKey });
  return { enabled: data?.status === 'ok' && data.view.enabled, status: loadStatus(data) };
}

/** One read for the named issues of a project. */
export function useAcceptanceIssues(
  projectKey: string | null,
  issueIds: readonly string[],
): { status: LoadStatus; enabled: boolean; issues: Record<string, AcceptanceIssueView> } {
  const ids = normalizeIds(issueIds);
  const { data } = useQuery({ ...acceptanceQuery(projectKey ?? '', ids), enabled: !!projectKey && ids.length > 0 });
  const enabled = data?.status === 'ok' && data.view.enabled;
  return { status: loadStatus(data), enabled, issues: enabled && data?.status === 'ok' ? data.view.issues : {} };
}

/** The rows of a list: one read per project per 25 IDs, never one per row. Keys are upper-case issue IDs. */
export function useAcceptanceRows(
  rows: ReadonlyArray<{ issueId: string; projectKey: string | null | undefined }>,
): Map<string, AcceptanceIssueView> {
  const byProject = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.projectKey) continue;
    byProject.set(row.projectKey, [...(byProject.get(row.projectKey) ?? []), row.issueId]);
  }
  const chunks: Array<{ projectKey: string; ids: string[] }> = [];
  for (const [projectKey, ids] of [...byProject.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const sorted = normalizeIds(ids);
    for (let i = 0; i < sorted.length; i += MAX_IDS_PER_READ) chunks.push({ projectKey, ids: sorted.slice(i, i + MAX_IDS_PER_READ) });
  }
  const results = useQueries({ queries: chunks.map((chunk) => acceptanceQuery(chunk.projectKey, chunk.ids)) });
  const views = new Map<string, AcceptanceIssueView>();
  for (const result of results) {
    const data = result.data;
    if (data?.status !== 'ok' || !data.view.enabled) continue;
    for (const [id, view] of Object.entries(data.view.issues)) views.set(id.toUpperCase(), view);
  }
  return views;
}

type ReplayPostResult = { kind: 'started' } | { kind: 'refused'; reason: string } | { kind: 'denied' } | { kind: 'error' };

async function postReplay(projectKey: string, issueId: string, evaluationId: string): Promise<ReplayPostResult> {
  const url = `/api/projects/${encodeURIComponent(projectKey)}/acceptance/${encodeURIComponent(issueId)}/${encodeURIComponent(evaluationId)}/replay`;
  try {
    const response = await fetch(url, { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: '{}' });
    if (response.status === 202) return { kind: 'started' };
    if (response.status === 401 || response.status === 403) return { kind: 'denied' };
    const body = (await response.json().catch(() => null)) as { status?: unknown; reason?: unknown } | null;
    if (body?.status === 'refused' && typeof body.reason === 'string') return { kind: 'refused', reason: body.reason };
    return { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}

type EvidenceResult = { kind: 'ok'; text: string } | { kind: 'denied' } | { kind: 'missing' } | { kind: 'error' };

async function fetchEvidence(projectKey: string, issueId: string, evaluationId: string, name: string): Promise<EvidenceResult> {
  const url = `/api/projects/${encodeURIComponent(projectKey)}/acceptance/${encodeURIComponent(issueId)}/${encodeURIComponent(evaluationId)}/evidence?name=${encodeURIComponent(name)}`;
  try {
    const response = await fetch(url);
    if (response.ok) return { kind: 'ok', text: await response.text() };
    if (response.status === 401 || response.status === 403) return { kind: 'denied' };
    const body = (await response.json().catch(() => null)) as { reason?: unknown } | null;
    return body?.reason === 'evidence-missing' ? { kind: 'missing' } : { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}

const EVIDENCE_MESSAGES: Record<Exclude<EvidenceResult['kind'], 'ok'>, string> = {
  denied: 'You do not have access to this evidence.',
  missing: 'This evidence file is no longer available.',
  error: 'This evidence file could not be loaded.',
};

/** D-11: offered only where the shown receipt is at the head, or the head is unknown; never on a stale row. */
function canReplay(criterion: AcceptanceCriterionView, head: AcceptanceHead | null): boolean {
  const receipt = criterion.receipt;
  if (!receipt?.replayable) return false;
  if (criterion.status === 'passed' || criterion.status === 'failed') return true;
  if (criterion.status !== 'unavailable') return false;
  return criterion.reason === 'head-unknown' || (head !== null && receipt.commit === head.sha);
}

function latestJob(replays: readonly AcceptanceReplayJob[], criterion: AcceptanceCriterionView): AcceptanceReplayJob | null {
  let latest: AcceptanceReplayJob | null = null;
  for (const job of replays) {
    if (job.criterion.itemId !== criterion.itemId || job.criterion.subItemId !== criterion.subItemId) continue;
    if (!latest || job.startedAt >= latest.startedAt) latest = job;
  }
  return latest;
}

function jobMessage(job: AcceptanceReplayJob): string {
  if (job.status === 'running') return 'Replay running…';
  if (job.status === 'recorded') return `Replay recorded ${job.outcome ?? 'unknown'}`;
  if (job.status === 'refused') return `Replay refused: ${job.reason ?? 'unknown'}`;
  return 'Replay failed';
}

function postMessage(result: ReplayPostResult): string | null {
  if (result.kind === 'refused') return `Replay refused: ${result.reason}`;
  if (result.kind === 'denied') return 'You do not have permission to replay.';
  if (result.kind === 'error') return 'Replay failed';
  return null;
}

function ReplayControl({
  projectKey,
  issueId,
  evaluationId,
  job,
}: {
  projectKey: string;
  issueId: string;
  evaluationId: string;
  job: AcceptanceReplayJob | null;
}) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: () => postReplay(projectKey, issueId, evaluationId),
    onSuccess: (result) => {
      if (result.kind === 'started') return queryClient.invalidateQueries({ queryKey: ['acceptance', projectKey] });
      return undefined;
    },
  });
  const busy = mutation.isPending || job?.status === 'running';
  const local = mutation.data ? postMessage(mutation.data) : null;
  const message = local ?? (job ? jobMessage(job) : null);
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-[8px]">
      <button
        type="button"
        data-testid="acceptance-replay"
        aria-disabled={busy}
        className={cn('text-[12px] text-primary-ink hover:underline', busy && 'cursor-not-allowed opacity-60')}
        onMouseDown={stopRowEvents}
        onClick={(event) => {
          stopRowEvents(event);
          if (!busy) mutation.mutate();
        }}
      >
        Replay
      </button>
      {message ? (
        <span data-testid="acceptance-replay-state" role="status" className="text-muted-foreground">
          {message}
        </span>
      ) : null}
    </span>
  );
}

function EvidenceItem({
  projectKey,
  issueId,
  evaluationId,
  name,
}: {
  projectKey: string;
  issueId: string;
  evaluationId: string;
  name: string;
}) {
  const [open, setOpen] = useState(false);
  const contentId = useId();
  const { data } = useQuery({
    queryKey: ['acceptance-evidence', projectKey, issueId, evaluationId, name],
    queryFn: () => fetchEvidence(projectKey, issueId, evaluationId, name),
    enabled: open,
    staleTime: STALE_TIME_MS,
  });
  return (
    <li>
      <button
        type="button"
        data-testid="acceptance-evidence"
        aria-expanded={open}
        aria-controls={contentId}
        className="text-[12px] text-primary-ink hover:underline"
        onMouseDown={stopRowEvents}
        onClick={(event) => {
          stopRowEvents(event);
          setOpen((value) => !value);
        }}
      >
        View {name}
      </button>
      {open ? (
        <div id={contentId}>
          {!data ? (
            <p className="text-muted-foreground">Loading evidence…</p>
          ) : data.kind === 'ok' ? (
            <pre data-testid="acceptance-evidence-content" className="mt-[4px] max-h-[240px] overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-body-foreground">
              {data.text}
            </pre>
          ) : (
            <p data-testid="acceptance-evidence-error" className="text-muted-foreground">
              {EVIDENCE_MESSAGES[data.kind]}
            </p>
          )}
        </div>
      ) : null}
    </li>
  );
}

function formatTime(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toLocaleString() : iso;
}

function headerText(counts: Record<AcceptanceCriterionStatus, number>): string {
  const parts = STATUS_ORDER.filter((status) => counts[status] > 0).map((status) => `${counts[status]} ${status}`);
  return ['Acceptance', ...parts].join(' · ');
}

/** "at the current head", the D-11 stale sentence, or the no-head label. */
function headContext(criterion: AcceptanceCriterionView, head: AcceptanceHead | null, issueId: string): string | null {
  const receipt = criterion.receipt;
  if (!receipt) return null;
  if (criterion.status === 'stale') {
    const current = head ? shortSha(head.sha) : 'unknown';
    return `Results are for ${shortSha(receipt.commit)}; the current head is ${current}. A new verification run or \`pan acceptance run ${issueId}\` checks the current head.`;
  }
  if (criterion.reason === 'head-unknown') return 'not compared with a head';
  return 'at the current head';
}

function CriterionRow({
  criterion,
  head,
  issueId,
  projectKey,
  replays,
}: {
  criterion: AcceptanceCriterionView;
  head: AcceptanceHead | null;
  issueId: string;
  projectKey: string;
  replays: readonly AcceptanceReplayJob[];
}) {
  const receipt = criterion.receipt;
  const followUps = criterion.followUps ?? [];
  const context = headContext(criterion, head, issueId);
  const showReason = criterion.status === 'unavailable' && criterion.reason !== null && criterion.reason !== 'head-unknown';
  return (
    <li data-testid="acceptance-criterion" data-status={criterion.status} className="border-t border-border py-[6px] text-[12px]">
      <div className="flex flex-wrap items-baseline gap-x-[8px]">
        <span data-testid="acceptance-status" className={cn('font-semibold', STATUS_CLASS[criterion.status])}>
          {criterion.status}
        </span>
        <span className="text-foreground">{criterion.title}</span>
        <span className="text-muted-foreground">{criterion.scenarioId}</span>
      </div>
      {showReason ? <p className="text-muted-foreground">Reason: {criterion.reason}</p> : null}
      {receipt ? (
        <p data-testid="acceptance-evaluation" className="text-muted-foreground">
          Evaluated {formatTime(receipt.finishedAt)} · revision {shortSha(receipt.commit)}
          {context ? ` · ${context}` : null} · {criterion.receiptCount} evaluation{criterion.receiptCount === 1 ? '' : 's'} on record
        </p>
      ) : (
        <p className="text-muted-foreground">No result yet.</p>
      )}
      {receipt && receipt.observations.length > 0 ? (
        <ul className="mt-[4px]">
          {receipt.observations.map((observation, index) => (
            <li key={`${index}:${observation.name}`} data-testid="acceptance-observation" className="text-body-foreground">
              {observation.name} · expected {observation.expected} · actual {observation.actual} ·{' '}
              <span className={observation.passed ? 'text-state-done' : 'text-state-stuck'}>
                {observation.passed ? '✓ met' : '✗ not met'}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {receipt && receipt.evidence.length > 0 ? (
        <ul className="mt-[4px]">
          {receipt.evidence.map((file) => (
            <EvidenceItem
              key={file.name}
              projectKey={projectKey}
              issueId={issueId}
              evaluationId={receipt.evaluationId}
              name={file.name}
            />
          ))}
        </ul>
      ) : null}
      {receipt && canReplay(criterion, head) ? (
        <div className="mt-[4px]">
          <ReplayControl
            projectKey={projectKey}
            issueId={issueId}
            evaluationId={receipt.evaluationId}
            job={latestJob(replays, criterion)}
          />
        </div>
      ) : null}
      <FollowUpList followUps={followUps} />
      {receipt && criterion.status === 'failed' ? (
        // Keyed by result: a newer failure starts with a closed control.
        <SendBackControl key={receipt.evaluationId} projectKey={projectKey} issueId={issueId} receipt={receipt} followUps={followUps} />
      ) : null}
    </li>
  );
}

export function AcceptanceSummary(props: {
  view: AcceptanceIssueView;
  projectKey: string;
  variant: 'details' | 'full' | 'row';
}) {
  const { view, projectKey, variant } = props;
  const [expanded, setExpanded] = useState(variant === 'full');
  const listId = useId();
  if (view.status === 'unavailable') {
    return (
      <p data-testid="acceptance-unavailable" className={NOTICE_CLASS}>
        Acceptance results are unavailable: {view.reason}.
      </p>
    );
  }
  if (view.criteria.length === 0) {
    return (
      <p data-testid="acceptance-empty" className={NOTICE_CLASS}>
        No acceptance criterion in this plan names a protected scenario.
      </p>
    );
  }
  return (
    <div data-testid="acceptance-summary" data-variant={variant}>
      <button
        type="button"
        data-testid="acceptance-toggle"
        aria-expanded={expanded}
        aria-controls={listId}
        className="text-left text-[12px] text-body-foreground hover:underline"
        onMouseDown={stopRowEvents}
        onClick={(event) => {
          stopRowEvents(event);
          setExpanded((open) => !open);
        }}
      >
        {headerText(view.counts)}
      </button>
      {expanded ? (
        <ul id={listId} className="mt-[4px]">
          {view.criteria.map((criterion) => (
            <CriterionRow
              key={`${criterion.itemId}/${criterion.subItemId}`}
              criterion={criterion}
              head={view.head}
              issueId={view.issueId}
              projectKey={projectKey}
              replays={view.replays ?? []}
            />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function DisabledNotice({ projectKey }: { projectKey: string }) {
  return (
    <div data-testid="acceptance-disabled" className={NOTICE_CLASS}>
      <p>Acceptance checks are off for this project. To turn them on, add this to projects.yaml:</p>
      <pre className="mt-[4px] whitespace-pre-wrap font-mono text-[11px]">
        {`projects:\n  ${projectKey}:\n    verification:\n      acceptance:\n        enabled: true`}
      </pre>
    </div>
  );
}

/** Fetches one issue's acceptance view for the drawer (`details`) or Changes → Acceptance (`full`). */
export function AcceptancePanel({
  issueId,
  variant,
  onOpenAcceptance,
}: {
  issueId: string;
  variant: 'details' | 'full';
  onOpenAcceptance?: () => void;
}) {
  const projectKey = useProjectResolver().issue(issueId) ?? null;
  const projects = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects });
  const { status, enabled, issues } = useAcceptanceIssues(projectKey, [issueId]);
  const view = issues[issueId.toUpperCase()];

  if (variant === 'details') {
    if (!projectKey || status !== 'ok' || !enabled || !view) return null;
    return (
      <section data-testid="drawer-details-acceptance">
        <h3 className="mb-[8px] text-[13px] font-semibold text-foreground">Acceptance</h3>
        <AcceptanceSummary view={view} projectKey={projectKey} variant="details" />
        {onOpenAcceptance ? (
          <button
            type="button"
            data-testid="drawer-details-open-acceptance"
            className="mt-[6px] text-[12px] text-primary-ink hover:underline"
            onClick={onOpenAcceptance}
          >
            Open acceptance
          </button>
        ) : null}
      </section>
    );
  }

  if (!projectKey) {
    if (!projects.isSuccess) {
      return (
        <p data-testid="acceptance-loading" className={NOTICE_CLASS}>
          Loading acceptance results…
        </p>
      );
    }
    return (
      <p data-testid="acceptance-unavailable" className={NOTICE_CLASS}>
        Acceptance results are unavailable: this issue has no registered project.
      </p>
    );
  }
  if (status === 'loading') {
    return (
      <p data-testid="acceptance-loading" className={NOTICE_CLASS}>
        Loading acceptance results…
      </p>
    );
  }
  if (status === 'denied') {
    return (
      <p data-testid="acceptance-denied" className={NOTICE_CLASS}>
        You do not have access to acceptance results for this project.
      </p>
    );
  }
  if (status === 'error') {
    return (
      <p data-testid="acceptance-error" className={NOTICE_CLASS}>
        Acceptance results could not be loaded.
      </p>
    );
  }
  if (!enabled) return <DisabledNotice projectKey={projectKey} />;
  if (!view) {
    return (
      <p data-testid="acceptance-unavailable" className={NOTICE_CLASS}>
        Acceptance results are unavailable: error.
      </p>
    );
  }
  return <AcceptanceSummary view={view} projectKey={projectKey} variant="full" />;
}
