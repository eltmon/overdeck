/**
 * PAN-6522: the client for customer feedback proposals.
 *
 * TypeScript mirrors of the server shapes in
 * `src/dashboard/server/services/factory-signals.ts`, the fetchers and POST
 * helpers for the nine routes of `routes/factory-signals.ts`, and two hooks.
 * Reads answer `ok`, `denied` (401 or 403) or `error`; nothing here throws.
 * Every POST sends `dashboardMutationJsonHeaders()` (the CSRF token).
 *
 * `useFeedbackEnabledProjects` answers `{ projects: [] }` while loading, on a
 * fetch failure, on a non-2xx answer and on any body whose `projects` is not
 * an array, so the shared components that call it never throw on another
 * test's fetch stub. No query polls (D-20); mutations invalidate
 * `['feedback', 'project', projectKey]`. The enabled list has its own key,
 * `['feedback-enabled-projects']`, so a project named `enabled` cannot share
 * a cache entry with it.
 */
import { useQuery } from '@tanstack/react-query';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';

export type FeedbackSourceKind = 'manual' | 'file' | 'tracker';
export type FeedbackTrackerType = 'linear' | 'github' | 'gitlab' | 'rally' | 'jira';

export interface FeedbackItem {
  id: string;
  sourceId: string;
  externalId: string;
  url: string | null;
  receivedAt: string | null;
  importedAt: string;
  importedBy: string;
  consent: { basis: 'customer-agreed' | 'source-terms'; recordedAt: string; recordedBy: string };
  excerpt: string | null;
  purgedAt: string | null;
  purgedBy: string | null;
}

export interface ConvertedIssue { issueId: string; ref: string; url: string; title: string; tracker: FeedbackTrackerType }

export type FeedbackConversion =
  | { state: 'creating'; attempt: number; startedAt: string; by: string }
  | { state: 'created'; attempt: number; createdAt: string; by: string; recovered: boolean; issue: ConvertedIssue }
  | { state: 'failed'; attempt: number; failedAt: string; by: string; definitive: boolean; error: string };

export interface FeedbackProposal {
  id: string;
  status: 'open' | 'dismissed' | 'converted';
  createdAt: string;
  updatedAt: string;
  conversion: FeedbackConversion | null;
  dismissal: { at: string; by: string; reason: string | null } | null;
  title: string;
  items: FeedbackItem[];
  uncertain: boolean;
}

export interface FeedbackSource {
  id: string;
  kind: FeedbackSourceKind;
  label: string;
  configured: boolean;
  valid: boolean;
  error: string | null;
  consent: string;
  itemCount: number;
  purgedCount: number;
}

export interface FeedbackProjectView {
  projectKey: string;
  enabled: true;
  tracker: FeedbackTrackerType | null;
  sources: FeedbackSource[];
  proposals: FeedbackProposal[];
  counts: { open: number; converted: number; dismissed: number; items: number };
}

export type FeedbackReadResult =
  | { status: 'ok'; view: FeedbackProjectView | { projectKey: string; enabled: false } }
  | { status: 'denied' }
  | { status: 'error' };

export interface PreviewEntry {
  externalId: string;
  excerpt: string;
  url: string | null;
  receivedAt: string | null;
  consent: 'given' | 'missing' | 'source-terms';
  state: 'new' | 'duplicate' | 'purged' | 'no-consent';
}

export type PreviewResult =
  | { status: 'ok'; entries: PreviewEntry[]; invalidLines: number[]; truncated: boolean }
  | { status: 'failed'; message: string };

/** One POST's outcome: the 2xx body, or a reason the UI can name. */
export type PostResult<T> =
  | { kind: 'ok'; body: T }
  | { kind: 'refused'; reason: string }
  | { kind: 'failed'; reason: string; detail: string | null };

export interface EnabledProjects { projects: Array<{ projectKey: string; name: string }>; loaded: boolean }

const NO_PROJECTS: EnabledProjects = { projects: [], loaded: false };

function projectPath(projectKey: string): string {
  return `/api/projects/${encodeURIComponent(projectKey)}/feedback`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function fetchFeedbackEnabledProjects(): Promise<EnabledProjects> {
  try {
    const response = await fetch('/api/projects/feedback-enabled');
    if (!response.ok) return { projects: [], loaded: true };
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body) || !Array.isArray(body.projects)) return { projects: [], loaded: true };
    const projects = body.projects.filter(
      (entry): entry is { projectKey: string; name: string } => isRecord(entry) && typeof entry.projectKey === 'string' && typeof entry.name === 'string',
    );
    return { projects, loaded: true };
  } catch {
    return { projects: [], loaded: true };
  }
}

export async function fetchFeedbackProject(projectKey: string): Promise<FeedbackReadResult> {
  try {
    const response = await fetch(projectPath(projectKey));
    if (response.status === 401 || response.status === 403) return { status: 'denied' };
    if (!response.ok) return { status: 'error' };
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body) || typeof body.projectKey !== 'string') return { status: 'error' };
    if (body.enabled !== true) return { status: 'ok', view: { projectKey: body.projectKey, enabled: false } };
    if (!Array.isArray(body.proposals) || !Array.isArray(body.sources)) return { status: 'error' };
    return { status: 'ok', view: body as unknown as FeedbackProjectView };
  } catch {
    return { status: 'error' };
  }
}

async function readPostResult<T>(response: Response): Promise<PostResult<T>> {
  const body: unknown = await response.json().catch(() => null);
  if (response.ok) return { kind: 'ok', body: body as T };
  if (response.status === 401 || response.status === 403) return { kind: 'failed', reason: 'denied', detail: null };
  if (isRecord(body) && body.status === 'refused' && typeof body.reason === 'string') return { kind: 'refused', reason: body.reason };
  if (isRecord(body)) {
    const reason = typeof body.reason === 'string' ? body.reason : typeof body.error === 'string' ? body.error : 'error';
    return { kind: 'failed', reason, detail: typeof body.detail === 'string' ? body.detail : null };
  }
  return { kind: 'failed', reason: 'error', detail: null };
}

async function post<T>(path: string, body: unknown): Promise<PostResult<T>> {
  try {
    const response = await fetch(path, { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify(body) });
    return await readPostResult<T>(response);
  } catch {
    return { kind: 'failed', reason: 'network', detail: null };
  }
}

export async function fetchFeedbackPreview(projectKey: string, sourceId: string): Promise<PreviewResult> {
  try {
    const response = await fetch(`${projectPath(projectKey)}/sources/${encodeURIComponent(sourceId)}/preview`);
    const body: unknown = await response.json().catch(() => null);
    if (response.ok && isRecord(body) && Array.isArray(body.entries)) {
      return {
        status: 'ok',
        entries: body.entries as PreviewEntry[],
        invalidLines: Array.isArray(body.invalidLines) ? (body.invalidLines as number[]) : [],
        truncated: body.truncated === true,
      };
    }
    if (response.status === 401 || response.status === 403) return { status: 'failed', message: 'denied' };
    const reason = isRecord(body) ? (typeof body.reason === 'string' ? body.reason : typeof body.error === 'string' ? body.error : 'error') : 'error';
    return { status: 'failed', message: reason };
  } catch {
    return { status: 'failed', message: 'network' };
  }
}

export type ImportBody = { status: 'ok'; imported: string[]; duplicates: string[]; refused: Array<{ externalId: string; reason: string }> };
export type ManualBody = { status: 'ok'; itemId: string; duplicate: boolean; proposalId: string };
export type ConvertBody = { status: 'converted'; created: boolean; recovered?: boolean; issue: ConvertedIssue };

export function postFeedbackImport(projectKey: string, sourceId: string, externalIds: string[]): Promise<PostResult<ImportBody>> {
  return post(`${projectPath(projectKey)}/import`, { sourceId, externalIds });
}

export function postFeedbackManual(
  projectKey: string,
  input: { text: string; consent: true; reference?: string; receivedAt?: string },
): Promise<PostResult<ManualBody>> {
  return post(`${projectPath(projectKey)}/manual`, input);
}

export function postFeedbackPurge(projectKey: string, sourceId: string): Promise<PostResult<{ status: 'ok'; purged: number; dismissedProposals: string[] }>> {
  return post(`${projectPath(projectKey)}/sources/${encodeURIComponent(sourceId)}/purge`, {});
}

export function postFeedbackSplit(projectKey: string, proposalId: string, itemIds: string[]): Promise<PostResult<{ status: 'ok'; proposalId: string; newProposalId: string }>> {
  return post(`${projectPath(projectKey)}/proposals/${encodeURIComponent(proposalId)}/split`, { itemIds });
}

export function postFeedbackDismiss(projectKey: string, proposalId: string, reason: string | null): Promise<PostResult<{ status: 'ok' }>> {
  return post(`${projectPath(projectKey)}/proposals/${encodeURIComponent(proposalId)}/dismiss`, reason ? { reason } : {});
}

export function postFeedbackApprove(
  projectKey: string,
  proposalId: string,
  input: { title?: string; confirmRetry?: boolean },
): Promise<PostResult<ConvertBody>> {
  return post(`${projectPath(projectKey)}/proposals/${encodeURIComponent(proposalId)}/approve`, input);
}

export function feedbackQueryKey(projectKey: string): readonly ['feedback', 'project', string] {
  return ['feedback', 'project', projectKey];
}

/**
 * Projects with `feedback.enabled: true`; `{ projects: [] }` until known and on any failure.
 * `enabled: false` asks nothing (a caller with no project to check).
 */
export function useFeedbackEnabledProjects(enabled = true): EnabledProjects {
  // Pass `enabled` only to switch the query off, so a QueryClient default (`enabled: false` in tests) still applies.
  const { data } = useQuery({ queryKey: ['feedback-enabled-projects'], queryFn: fetchFeedbackEnabledProjects, staleTime: 60_000, ...(enabled ? {} : { enabled: false }) });
  return data ?? NO_PROJECTS;
}

export function useFeedbackProject(projectKey: string | null) {
  return useQuery({
    queryKey: feedbackQueryKey(projectKey ?? ''),
    queryFn: () => fetchFeedbackProject(projectKey ?? ''),
    enabled: !!projectKey,
    staleTime: 30_000,
  });
}

/** A tracker's display name for button and message text. */
export function trackerName(tracker: FeedbackTrackerType | null | undefined): string {
  switch (tracker) {
    case 'github': return 'GitHub';
    case 'linear': return 'Linear';
    case 'jira': return 'Jira';
    case 'rally': return 'Rally';
    case 'gitlab': return 'GitLab';
    default: return 'the tracker';
  }
}

/** The local date of an ISO time, or `unknown`. */
export function localDate(iso: string | null | undefined): string {
  if (!iso) return 'unknown';
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toLocaleDateString() : 'unknown';
}

/** The D-1 snippet the disabled panels show. */
export const FEEDBACK_CONFIG_SNIPPET = `feedback:
  enabled: true
  sources:
    - id: support-export
      kind: file
      path: ~/exports/support-feedback.jsonl`;
