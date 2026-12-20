/**
 * PAN-6522: customer feedback proposals, the service behind the Work view
 * Feedback (FR-1, FR-2, FR-4, FR-5, FR-7).
 *
 * Role: collect operator-selected customer feedback with its provenance and
 * consent, suggest proposals by text similarity, and let a person split,
 * dismiss or convert a proposal into one tracker issue.
 *
 * Every function takes the acting {@link Principal} and runs in this order:
 * 1. Authorize (D-15): `authorizeWorkspace(actor, project, 'own')`. A refusal
 *    reads nothing. Reads need `own` too: feedback is private customer text.
 * 2. Unknown project → `not-found`; disabled (no `feedback.enabled: true`)
 *    → `disabled` (the read answers `enabled: false`). Neither reads the store.
 * 3. Mutations run inside `withFeedbackLock` (D-17), read the state once,
 *    write it at most once and append one audit line (D-16).
 *
 * Intake (D-2, D-4, D-9): a source is read into memory, each selected entry
 * is redacted with `redactFeedbackExcerpt` before it is stored or returned,
 * duplicates are found by `sourceId + '\u0000' + externalId`, purged keys are
 * never imported again, and consent follows the source's rule. New items are
 * placed by `assignToProposals` (D-6) at the configured similarity.
 *
 * Purge (D-10, FR-7) empties every excerpt of one source. Provenance stays;
 * an open proposal left with no item is dismissed with `source-removed`;
 * converted proposals keep their items and their issue link.
 *
 * NFR-4: original feedback text is never written, logged or returned. Log
 * and audit lines carry the action, project key, outcome, IDs, counts and
 * reason codes only. Nothing here starts, plans or spawns work.
 */

import { randomUUID } from 'node:crypto';
import {
  FEEDBACK_TEXT_MAX,
  assignToProposals,
  buildProposalIssueBody,
  deriveProposalTitle,
  isConversionUncertain,
  manualExternalId,
  redactFeedbackExcerpt,
  resolveFeedbackConfig,
  type FeedbackConfig,
  type FeedbackSourceKind,
  type FeedbackStoreState,
  type ResolvedFeedbackSource,
  type StoredFeedbackItem,
  type StoredProposal,
} from '../../../lib/cloister/factory-signals-model.js';
import {
  MAX_OPEN_ITEMS,
  appendFeedbackAudit,
  countOpenItems,
  readFeedbackState,
  withFeedbackLock,
  writeFeedbackState,
  type FeedbackAuditLine,
} from '../../../lib/cloister/factory-signals-store.js';
import { getProjectSync, type ProjectConfig } from '../../../lib/projects.js';
import type { Issue, TrackerType } from '../../../lib/tracker/interface.js';
import { issueIdFromTrackerIssue } from '../../../lib/tracker/issue-id.js';
import { authorizeWorkspace, type Principal, type TeamAccessDeps } from '../team-access.js';
import { liveTeamAccessDeps } from '../team-access-live.js';
import { readSourceEntries } from './factory-signals-sources.js';
import { findIssueByMarker } from './factory-signals-tracker.js';
import { createTrackerIssue, projectTrackerType, resolveProjectTracker } from './project-tracker.js';

// ─── Contract ───────────────────────────────────────────────────────────────

export type SignalsDenied = { status: 'denied'; reason: string; httpStatus: 403 | 503 };
export type SignalsCommon = SignalsDenied | { status: 'disabled' } | { status: 'unavailable'; reason: string } | { status: 'not-found' };

export type FeedbackViewItem = Omit<StoredFeedbackItem, 'key'>;
export type FeedbackViewProposal = Omit<StoredProposal, 'itemIds'> & { title: string; items: FeedbackViewItem[]; uncertain: boolean };

export interface FeedbackViewSource {
  id: string; kind: FeedbackSourceKind; label: string; configured: boolean; valid: boolean; error: string | null;
  consent: string; itemCount: number; purgedCount: number;
}

export interface FeedbackProjectView {
  projectKey: string; enabled: true;
  /** The tracker a conversion creates the issue in (D-11), for the card's button text; null when unresolved. */
  tracker: TrackerType | null;
  sources: FeedbackViewSource[];
  proposals: FeedbackViewProposal[];
  counts: { open: number; converted: number; dismissed: number; items: number };
}

export interface PreviewEntry {
  externalId: string; excerpt: string; url: string | null; receivedAt: string | null;
  consent: 'given' | 'missing' | 'source-terms'; state: 'new' | 'duplicate' | 'purged' | 'no-consent';
}

export interface SignalsDeps {
  config(projectKey: string): { project: ProjectConfig; feedback: FeedbackConfig } | null;
  access(): TeamAccessDeps;
  readState: typeof readFeedbackState; writeState: typeof writeFeedbackState; appendAudit: typeof appendFeedbackAudit;
  readSource: typeof readSourceEntries;
  resolveTracker: typeof resolveProjectTracker; createIssue: typeof createTrackerIssue; findByMarker: typeof findIssueByMarker;
  trackerType: typeof projectTrackerType;
  now(): string; newId(): string; log(line: string): void;
}

function liveConfig(projectKey: string): { project: ProjectConfig; feedback: FeedbackConfig } | null {
  let project: ProjectConfig | null;
  try {
    project = getProjectSync(projectKey);
  } catch {
    return null;
  }
  return project ? { project, feedback: resolveFeedbackConfig(project) } : null;
}

const liveDeps: SignalsDeps = {
  config: liveConfig,
  access: liveTeamAccessDeps,
  readState: readFeedbackState,
  writeState: writeFeedbackState,
  appendAudit: appendFeedbackAudit,
  readSource: readSourceEntries,
  resolveTracker: resolveProjectTracker,
  createIssue: createTrackerIssue,
  findByMarker: findIssueByMarker,
  trackerType: projectTrackerType,
  now: () => new Date().toISOString(),
  newId: randomUUID,
  // Server log line: IDs, counts and reason codes only (NFR-4).
  log: (line) => console.log(line),
};

// ─── Shared steps ───────────────────────────────────────────────────────────

type EnabledConfig = Extract<FeedbackConfig, { enabled: true }>;
type Ready = { kind: 'ready'; deps: SignalsDeps; project: ProjectConfig; config: EnabledConfig; actorName: string };
type Gate = Ready | { kind: 'stop'; result: SignalsCommon } | { kind: 'disabled' };

function actorName(actor: Principal): string {
  return actor.kind === 'operator' ? 'operator' : actor.login;
}

/** Steps 1 and 2: authorize, then the project, then the opt-in. Reads no store. */
function gate(projectKey: string, actor: Principal, partial: Partial<SignalsDeps>): Gate {
  const deps: SignalsDeps = { ...liveDeps, ...partial };
  const decision = authorizeWorkspace(actor, { kind: 'project', projectKey }, 'own', deps.access());
  if (!decision.ok) return { kind: 'stop', result: { status: 'denied', reason: decision.reason, httpStatus: decision.status } };
  const resolved = deps.config(projectKey);
  if (!resolved) return { kind: 'stop', result: { status: 'not-found' } };
  if (!resolved.feedback.enabled) return { kind: 'disabled' };
  return { kind: 'ready', deps, project: resolved.project, config: resolved.feedback, actorName: actorName(actor) };
}

async function loadState(deps: SignalsDeps, projectKey: string): Promise<FeedbackStoreState | null> {
  try {
    const read = await deps.readState(projectKey);
    return read.kind === 'ok' ? read.state : null;
  } catch {
    return null;
  }
}

const STORE_UNREADABLE = { status: 'unavailable', reason: 'store-unreadable' } as const;

function feedbackKey(sourceId: string, externalId: string): string {
  return `${sourceId}\u0000${externalId}`;
}

/**
 * Append one audit line and log it. The audit line is written after the state
 * change it records; when the append fails, the change has already happened,
 * so the caller still returns its real result, and the failure is logged with
 * the same IDs and reason codes instead of the line (NFR-1, NFR-4).
 */
async function audit(ready: Ready, projectKey: string, line: Omit<FeedbackAuditLine, 'at' | 'actor'>): Promise<void> {
  let appended = true;
  try {
    await ready.deps.appendAudit(projectKey, { at: ready.deps.now(), actor: ready.actorName, ...line });
  } catch {
    appended = false;
  }
  const details = [
    line.sourceId ? `source=${line.sourceId}` : '',
    line.proposalId ? `proposal=${line.proposalId}` : '',
    line.count !== undefined ? `count=${line.count}` : '',
    line.reason ? `reason=${line.reason}` : '',
  ].filter(Boolean).join(' ');
  ready.deps.log(`[feedback] ${line.action} ${projectKey} ${line.outcome}${details ? ` ${details}` : ''}${appended ? '' : ' audit-append-failed'}`);
}

function findSource(config: EnabledConfig, sourceId: string): ResolvedFeedbackSource | null {
  return config.sources.find((source) => source.id === sourceId && source.kind !== 'manual') ?? null;
}

function compareOldestFirst(a: StoredFeedbackItem, b: StoredFeedbackItem): number {
  const byTime = (a.receivedAt ?? a.importedAt).localeCompare(b.receivedAt ?? b.importedAt);
  return byTime !== 0 ? byTime : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// ─── Read (D-20, D-21) ──────────────────────────────────────────────────────

function viewProposal(proposal: StoredProposal, itemsById: Map<string, StoredFeedbackItem>): FeedbackViewProposal {
  const { itemIds, ...rest } = proposal;
  const items = itemIds
    .map((id) => itemsById.get(id))
    .filter((item): item is StoredFeedbackItem => item !== undefined)
    .sort(compareOldestFirst);
  const excerpts = items.flatMap((item) => (item.excerpt === null ? [] : [item.excerpt]));
  const conversion = proposal.conversion;
  const title = conversion?.state === 'created' ? conversion.issue.title : deriveProposalTitle(excerpts, items.length);
  const uncertain = isConversionUncertain(conversion);
  return { ...rest, title, items: items.map(({ key: _key, ...item }) => item), uncertain };
}

function viewSources(config: EnabledConfig, state: FeedbackStoreState): FeedbackViewSource[] {
  const counts = new Map<string, { items: number; purged: number }>();
  for (const item of state.items) {
    const entry = counts.get(item.sourceId) ?? { items: 0, purged: 0 };
    if (item.purgedAt === null) entry.items += 1;
    else entry.purged += 1;
    counts.set(item.sourceId, entry);
  }
  const sources: FeedbackViewSource[] = config.sources.map((source) => ({
    id: source.id, kind: source.kind, label: source.label, configured: true, valid: source.valid, error: source.error,
    consent: source.consent, itemCount: counts.get(source.id)?.items ?? 0, purgedCount: counts.get(source.id)?.purged ?? 0,
  }));
  for (const [id, count] of counts) {
    if (sources.some((source) => source.id === id)) continue;
    sources.push({
      id, kind: 'file', label: id, configured: false, valid: false, error: 'not configured in projects.yaml',
      consent: 'unknown', itemCount: count.items, purgedCount: count.purged,
    });
  }
  return sources;
}

export async function readFeedbackView(
  projectKey: string,
  actor: Principal,
  deps: Partial<SignalsDeps> = {},
): Promise<SignalsCommon | { status: 'ok'; view: FeedbackProjectView } | { status: 'ok'; view: { projectKey: string; enabled: false } }> {
  const ready = gate(projectKey, actor, deps);
  if (ready.kind === 'stop') return ready.result;
  if (ready.kind === 'disabled') return { status: 'ok', view: { projectKey, enabled: false } };
  const state = await loadState(ready.deps, projectKey);
  if (!state) return STORE_UNREADABLE;
  const itemsById = new Map(state.items.map((item) => [item.id, item]));
  return {
    status: 'ok',
    view: {
      projectKey,
      enabled: true,
      tracker: ready.deps.trackerType(projectKey, ready.project),
      sources: viewSources(ready.config, state),
      proposals: state.proposals.map((proposal) => viewProposal(proposal, itemsById)),
      counts: {
        open: state.proposals.filter((proposal) => proposal.status === 'open').length,
        converted: state.proposals.filter((proposal) => proposal.status === 'converted').length,
        dismissed: state.proposals.filter((proposal) => proposal.status === 'dismissed').length,
        items: state.items.filter((item) => item.purgedAt === null).length,
      },
    },
  };
}

// ─── Preview and import (D-2, D-4, D-9) ─────────────────────────────────────

type SourceRefusal = { status: 'refused'; reason: 'unknown-source' | 'invalid-source' };

function sourceFor(ready: Ready, sourceId: string): ResolvedFeedbackSource | SourceRefusal {
  const source = findSource(ready.config, sourceId);
  if (!source) return { status: 'refused', reason: 'unknown-source' };
  if (!source.valid) return { status: 'refused', reason: 'invalid-source' };
  return source;
}

function previewConsent(source: ResolvedFeedbackSource, consent: boolean | null): PreviewEntry['consent'] {
  if (source.consent === 'source-terms') return 'source-terms';
  return consent === true ? 'given' : 'missing';
}

export async function previewSource(
  projectKey: string,
  sourceId: string,
  actor: Principal,
  deps: Partial<SignalsDeps> = {},
): Promise<SignalsCommon | SourceRefusal | { status: 'ok'; entries: PreviewEntry[]; invalidLines: number[]; truncated: boolean }> {
  const ready = gate(projectKey, actor, deps);
  if (ready.kind === 'stop') return ready.result;
  if (ready.kind === 'disabled') return { status: 'disabled' };
  const source = sourceFor(ready, sourceId);
  if ('status' in source) return source;
  const read = await ready.deps.readSource(source, ready.project.path);
  if (read.status === 'unavailable') return { status: 'unavailable', reason: read.reason };
  const state = await loadState(ready.deps, projectKey);
  if (!state) return STORE_UNREADABLE;
  const stored = new Map(state.items.map((item) => [item.key, item]));
  const entries = read.entries.map((entry): PreviewEntry => {
    const consent = previewConsent(source, entry.consent);
    const existing = stored.get(feedbackKey(source.id, entry.externalId));
    const entryState: PreviewEntry['state'] = existing
      ? existing.purgedAt !== null ? 'purged' : 'duplicate'
      : consent === 'missing' ? 'no-consent' : 'new';
    return { externalId: entry.externalId, excerpt: redactFeedbackExcerpt(entry.text), url: entry.url, receivedAt: entry.receivedAt, consent, state: entryState };
  });
  return { status: 'ok', entries, invalidLines: read.invalidLines, truncated: read.truncated };
}

export type ImportRefusal = { externalId: string; reason: 'no-consent' | 'not-found' | 'purged' };

export async function importFeedback(
  projectKey: string,
  sourceId: string,
  externalIds: readonly string[],
  actor: Principal,
  deps: Partial<SignalsDeps> = {},
): Promise<
  | SignalsCommon
  | { status: 'refused'; reason: 'unknown-source' | 'invalid-source' | 'store-full' }
  | { status: 'ok'; imported: string[]; duplicates: string[]; refused: ImportRefusal[] }
> {
  const ready = gate(projectKey, actor, deps);
  if (ready.kind === 'stop') return ready.result;
  if (ready.kind === 'disabled') return { status: 'disabled' };
  const source = sourceFor(ready, sourceId);
  if ('status' in source) return source;
  const d = ready.deps;
  return withFeedbackLock(projectKey, async () => {
    const read = await d.readSource(source, ready.project.path);
    if (read.status === 'unavailable') return { status: 'unavailable', reason: read.reason };
    const state = await loadState(d, projectKey);
    if (!state) return STORE_UNREADABLE;

    const now = d.now();
    const entries = new Map(read.entries.map((entry) => [entry.externalId, entry]));
    const stored = new Map(state.items.map((item) => [item.key, item]));
    const newItems: StoredFeedbackItem[] = [];
    const duplicates: string[] = [];
    const refused: ImportRefusal[] = [];
    for (const externalId of [...new Set(externalIds)]) {
      const entry = entries.get(externalId);
      if (!entry) { refused.push({ externalId, reason: 'not-found' }); continue; }
      const key = feedbackKey(source.id, externalId);
      const existing = stored.get(key);
      if (existing) {
        if (existing.purgedAt !== null) refused.push({ externalId, reason: 'purged' });
        else duplicates.push(existing.id);
        continue;
      }
      const basis = source.consent === 'source-terms' ? 'source-terms' : entry.consent === true ? 'customer-agreed' : null;
      if (!basis) { refused.push({ externalId, reason: 'no-consent' }); continue; }
      newItems.push({
        id: d.newId(), key, sourceId: source.id, externalId, url: entry.url, receivedAt: entry.receivedAt,
        importedAt: now, importedBy: ready.actorName, consent: { basis, recordedAt: now, recordedBy: ready.actorName },
        excerpt: redactFeedbackExcerpt(entry.text), purgedAt: null, purgedBy: null,
      });
    }

    if (newItems.length > 0 && countOpenItems(state) + newItems.length > MAX_OPEN_ITEMS) {
      await audit(ready, projectKey, { action: 'import', outcome: 'refused', sourceId: source.id, count: 0, reason: 'store-full' });
      return { status: 'refused', reason: 'store-full' };
    }
    if (newItems.length > 0) {
      await d.writeState(assignToProposals(state, newItems, ready.config.similarity, now, () => d.newId()));
    }
    const outcome = newItems.length > 0 ? 'ok' : duplicates.length > 0 ? 'duplicate' : 'refused';
    await audit(ready, projectKey, {
      action: 'import', outcome, sourceId: source.id, count: newItems.length, itemIds: newItems.map((item) => item.id),
    });
    return { status: 'ok', imported: newItems.map((item) => item.id), duplicates, refused };
  });
}

// ─── Manual submission (D-4, D-9) ───────────────────────────────────────────

export interface ManualFeedbackInput { text: string; consent: boolean; reference?: string | null; receivedAt?: string | null }

export async function submitManualFeedback(
  projectKey: string,
  input: ManualFeedbackInput,
  actor: Principal,
  deps: Partial<SignalsDeps> = {},
): Promise<
  | SignalsCommon
  | { status: 'refused'; reason: 'consent-required' | 'empty-text' | 'too-long' | 'store-full' | 'purged' }
  | { status: 'ok'; itemId: string; duplicate: boolean; proposalId: string }
> {
  const ready = gate(projectKey, actor, deps);
  if (ready.kind === 'stop') return ready.result;
  if (ready.kind === 'disabled') return { status: 'disabled' };
  if (input.consent !== true) return { status: 'refused', reason: 'consent-required' };
  if (input.text.trim().length === 0) return { status: 'refused', reason: 'empty-text' };
  if (input.text.length > FEEDBACK_TEXT_MAX) return { status: 'refused', reason: 'too-long' };
  const d = ready.deps;
  return withFeedbackLock(projectKey, async () => {
    const state = await loadState(d, projectKey);
    if (!state) return STORE_UNREADABLE;
    const excerpt = redactFeedbackExcerpt(input.text);
    const externalId = manualExternalId(excerpt);
    const key = feedbackKey('manual', externalId);
    const existing = state.items.find((item) => item.key === key);
    if (existing) {
      if (existing.purgedAt !== null) {
        await audit(ready, projectKey, { action: 'manual', outcome: 'refused', sourceId: 'manual', reason: 'purged' });
        return { status: 'refused', reason: 'purged' };
      }
      await audit(ready, projectKey, { action: 'manual', outcome: 'duplicate', sourceId: 'manual', itemIds: [existing.id] });
      const holder = state.proposals.find((proposal) => proposal.itemIds.includes(existing.id));
      return { status: 'ok', itemId: existing.id, duplicate: true, proposalId: holder?.id ?? '' };
    }
    if (countOpenItems(state) + 1 > MAX_OPEN_ITEMS) {
      await audit(ready, projectKey, { action: 'manual', outcome: 'refused', sourceId: 'manual', reason: 'store-full' });
      return { status: 'refused', reason: 'store-full' };
    }
    const now = d.now();
    const receivedAt = input.receivedAt && !Number.isNaN(Date.parse(input.receivedAt)) ? new Date(Date.parse(input.receivedAt)).toISOString() : null;
    const item: StoredFeedbackItem = {
      id: d.newId(), key, sourceId: 'manual', externalId, url: input.reference ?? null, receivedAt,
      importedAt: now, importedBy: ready.actorName, consent: { basis: 'customer-agreed', recordedAt: now, recordedBy: ready.actorName },
      excerpt, purgedAt: null, purgedBy: null,
    };
    const next = assignToProposals(state, [item], ready.config.similarity, now, () => d.newId());
    await d.writeState(next);
    const proposalId = next.proposals.find((proposal) => proposal.itemIds.includes(item.id))?.id ?? '';
    await audit(ready, projectKey, { action: 'manual', outcome: 'ok', sourceId: 'manual', itemIds: [item.id], proposalId, count: 1 });
    return { status: 'ok', itemId: item.id, duplicate: false, proposalId };
  });
}

// ─── Purge a source (D-10, FR-7) ────────────────────────────────────────────

export async function purgeSource(
  projectKey: string,
  sourceId: string,
  actor: Principal,
  deps: Partial<SignalsDeps> = {},
): Promise<SignalsCommon | { status: 'refused'; reason: 'no-items' } | { status: 'ok'; purged: number; dismissedProposals: string[] }> {
  const ready = gate(projectKey, actor, deps);
  if (ready.kind === 'stop') return ready.result;
  if (ready.kind === 'disabled') return { status: 'disabled' };
  const d = ready.deps;
  return withFeedbackLock(projectKey, async () => {
    const state = await loadState(d, projectKey);
    if (!state) return STORE_UNREADABLE;
    const purgedIds = new Set(state.items.filter((item) => item.sourceId === sourceId && item.purgedAt === null).map((item) => item.id));
    if (purgedIds.size === 0) {
      await audit(ready, projectKey, { action: 'purge-source', outcome: 'refused', sourceId, reason: 'no-items' });
      return { status: 'refused', reason: 'no-items' };
    }
    const now = d.now();
    const items = state.items.map((item) => (purgedIds.has(item.id) ? { ...item, excerpt: null, purgedAt: now, purgedBy: ready.actorName } : item));
    const dismissedProposals: string[] = [];
    const proposals = state.proposals.map((proposal): StoredProposal => {
      if (proposal.status !== 'open' || !proposal.itemIds.some((id) => purgedIds.has(id))) return proposal;
      const itemIds = proposal.itemIds.filter((id) => !purgedIds.has(id));
      if (itemIds.length > 0) return { ...proposal, itemIds, updatedAt: now };
      dismissedProposals.push(proposal.id);
      return { ...proposal, itemIds, status: 'dismissed', updatedAt: now, dismissal: { at: now, by: ready.actorName, reason: 'source-removed' } };
    });
    await d.writeState({ ...state, items, proposals });
    await audit(ready, projectKey, { action: 'purge-source', outcome: 'ok', sourceId, count: purgedIds.size });
    return { status: 'ok', purged: purgedIds.size, dismissedProposals };
  });
}

// ─── Split and dismiss (D-7, D-8) ───────────────────────────────────────────

const MAX_DISMISS_REASON_CHARS = 500;

export async function splitProposal(
  projectKey: string,
  proposalId: string,
  itemIds: readonly string[],
  actor: Principal,
  deps: Partial<SignalsDeps> = {},
): Promise<SignalsCommon | { status: 'refused'; reason: 'not-open' | 'invalid-split' | 'conversion-uncertain' } | { status: 'ok'; proposalId: string; newProposalId: string }> {
  const ready = gate(projectKey, actor, deps);
  if (ready.kind === 'stop') return ready.result;
  if (ready.kind === 'disabled') return { status: 'disabled' };
  const d = ready.deps;
  return withFeedbackLock(projectKey, async () => {
    const state = await loadState(d, projectKey);
    if (!state) return STORE_UNREADABLE;
    const proposal = state.proposals.find((candidate) => candidate.id === proposalId);
    if (!proposal) return { status: 'not-found' };
    const refuse = async (reason: 'not-open' | 'invalid-split' | 'conversion-uncertain') => {
      await audit(ready, projectKey, { action: 'split', outcome: 'refused', proposalId, reason });
      return { status: 'refused' as const, reason };
    };
    if (proposal.status !== 'open') return refuse('not-open');
    // An earlier attempt may have created an issue holding these items; a split would let one be created twice.
    if (isConversionUncertain(proposal.conversion)) return refuse('conversion-uncertain');
    const live = new Set(state.items.filter((item) => item.purgedAt === null).map((item) => item.id));
    const members = proposal.itemIds.filter((id) => live.has(id));
    const moving = new Set(itemIds);
    if (moving.size === 0 || moving.size >= members.length || [...moving].some((id) => !members.includes(id))) return refuse('invalid-split');

    const now = d.now();
    const newProposal: StoredProposal = {
      id: d.newId(), status: 'open', createdAt: now, updatedAt: now,
      itemIds: proposal.itemIds.filter((id) => moving.has(id)), conversion: null, dismissal: null,
    };
    const proposals = state.proposals.map((candidate) => (
      candidate.id === proposalId ? { ...candidate, itemIds: candidate.itemIds.filter((id) => !moving.has(id)), updatedAt: now } : candidate
    ));
    await d.writeState({ ...state, proposals: [...proposals, newProposal] });
    await audit(ready, projectKey, { action: 'split', outcome: 'ok', proposalId, itemIds: newProposal.itemIds, count: newProposal.itemIds.length });
    return { status: 'ok', proposalId, newProposalId: newProposal.id };
  });
}

export async function dismissProposal(
  projectKey: string,
  proposalId: string,
  reason: string | null,
  actor: Principal,
  deps: Partial<SignalsDeps> = {},
): Promise<SignalsCommon | { status: 'refused'; reason: 'not-open' } | { status: 'ok' }> {
  const ready = gate(projectKey, actor, deps);
  if (ready.kind === 'stop') return ready.result;
  if (ready.kind === 'disabled') return { status: 'disabled' };
  const d = ready.deps;
  return withFeedbackLock(projectKey, async () => {
    const state = await loadState(d, projectKey);
    if (!state) return STORE_UNREADABLE;
    const proposal = state.proposals.find((candidate) => candidate.id === proposalId);
    if (!proposal) return { status: 'not-found' };
    if (proposal.status !== 'open') {
      await audit(ready, projectKey, { action: 'dismiss', outcome: 'refused', proposalId, reason: 'not-open' });
      return { status: 'refused', reason: 'not-open' };
    }
    const now = d.now();
    const trimmed = reason?.trim().slice(0, MAX_DISMISS_REASON_CHARS) ?? '';
    const dismissed: StoredProposal = { ...proposal, status: 'dismissed', updatedAt: now, dismissal: { at: now, by: ready.actorName, reason: trimmed || null } };
    await d.writeState({ ...state, proposals: state.proposals.map((candidate) => (candidate.id === proposalId ? dismissed : candidate)) });
    // The dismissal reason is free text and may quote a customer: it stays out of the audit line (NFR-4).
    await audit(ready, projectKey, { action: 'dismiss', outcome: 'ok', proposalId });
    return { status: 'ok' };
  });
}

// ─── Convert a proposal into one tracker issue (D-12, D-13) ─────────────────

const MAX_TITLE_CHARS = 200;

export type ConvertedIssue = { issueId: string; ref: string; url: string; title: string; tracker: TrackerType };

export type ProposeIssueResult =
  | SignalsCommon
  | { status: 'refused'; reason: 'dismissed' | 'empty' | 'conversion-uncertain' }
  | { status: 'converted'; created: boolean; recovered?: boolean; issue: ConvertedIssue }
  | { status: 'error'; reason: 'tracker-refused' | 'tracker-uncertain'; detail: string };

function convertedIssue(issue: Issue, type: TrackerType, prefix: string): ConvertedIssue {
  return { issueId: issueIdFromTrackerIssue(issue, type, prefix), ref: issue.ref, url: issue.url, title: issue.title, tracker: type };
}

/**
 * Turn an open proposal into one tracker issue (D-13, steps 1-11). The
 * `creating` record is written before `createIssue` is called, so a process
 * that stops mid-call leaves an uncertain record; an uncertain record is never
 * retried on its own: the marker scan runs first, and only `confirmRetry`
 * (a person's **Create anyway**) creates again. Never starts work.
 */
export async function proposeIssue(
  projectKey: string,
  proposalId: string,
  actor: Principal,
  input: { title?: string; confirmRetry?: boolean } = {},
  deps: Partial<SignalsDeps> = {},
): Promise<ProposeIssueResult> {
  const ready = gate(projectKey, actor, deps);
  if (ready.kind === 'stop') return ready.result;
  if (ready.kind === 'disabled') return { status: 'disabled' };
  const d = ready.deps;
  return withFeedbackLock(projectKey, async (): Promise<ProposeIssueResult> => {
    const state = await loadState(d, projectKey);
    if (!state) return STORE_UNREADABLE;
    const proposal = state.proposals.find((candidate) => candidate.id === proposalId);
    if (!proposal) return { status: 'not-found' };
    const refuse = async (reason: 'dismissed' | 'empty' | 'conversion-uncertain'): Promise<ProposeIssueResult> => {
      await audit(ready, projectKey, { action: 'approve', outcome: reason === 'conversion-uncertain' ? 'uncertain' : 'refused', proposalId, reason, attempt: proposal.conversion?.attempt });
      return { status: 'refused', reason };
    };
    if (proposal.status === 'dismissed') return refuse('dismissed');
    const previous = proposal.conversion;
    if (previous?.state === 'created') return { status: 'converted', created: false, issue: previous.issue };

    const itemsById = new Map(state.items.map((item) => [item.id, item]));
    const items = proposal.itemIds
      .map((id) => itemsById.get(id))
      .filter((item): item is StoredFeedbackItem => item !== undefined && item.purgedAt === null)
      .sort(compareOldestFirst);
    if (items.length === 0) return refuse('empty');

    const resolution = d.resolveTracker(projectKey, ready.project);
    if (!resolution.ok) {
      await audit(ready, projectKey, { action: 'approve', outcome: 'refused', proposalId, reason: resolution.reason });
      return { status: 'unavailable', reason: resolution.reason };
    }
    const { tracker, type, prefix, team } = resolution;
    const now = d.now();
    const writeProposal = (next: StoredProposal) => d.writeState({
      ...state,
      proposals: state.proposals.map((candidate) => (candidate.id === proposalId ? next : candidate)),
    });

    // D-13 step 7: an uncertain earlier attempt is never retried on its own.
    if (previous && (previous.state === 'creating' || (previous.state === 'failed' && !previous.definitive))) {
      const scan = await d.findByMarker(tracker, proposalId);
      if (!scan.ok) {
        await audit(ready, projectKey, { action: 'approve', outcome: 'uncertain', proposalId, reason: 'tracker-unavailable', attempt: previous.attempt });
        return { status: 'unavailable', reason: 'tracker-unavailable' };
      }
      if (scan.issue) {
        const issue = convertedIssue(scan.issue, type, prefix);
        await writeProposal({
          ...proposal, status: 'converted', updatedAt: now,
          conversion: { state: 'created', attempt: previous.attempt, createdAt: now, by: ready.actorName, recovered: true, issue },
        });
        await audit(ready, projectKey, { action: 'approve', outcome: 'recovered', proposalId, attempt: previous.attempt, issueId: issue.issueId });
        return { status: 'converted', created: false, recovered: true, issue };
      }
      if (input.confirmRetry !== true) return refuse('conversion-uncertain');
    }

    const requested = input.title?.trim() ?? '';
    const title = requested.length >= 1 && requested.length <= MAX_TITLE_CHARS
      ? requested
      : deriveProposalTitle(items.flatMap((item) => (item.excerpt === null ? [] : [item.excerpt])), items.length);
    const attempt = (previous?.attempt ?? 0) + 1;
    await writeProposal({ ...proposal, updatedAt: now, conversion: { state: 'creating', attempt, startedAt: now, by: ready.actorName } });

    const created = await d.createIssue(tracker, {
      title,
      description: buildProposalIssueBody({ proposalId, projectKey, items }),
      labels: ready.config.labels.length > 0 ? ready.config.labels : undefined,
      ...(team ? { team } : {}),
    });
    const finishedAt = d.now();
    if (created.ok) {
      const issue = convertedIssue(created.issue, type, prefix);
      await writeProposal({
        ...proposal, status: 'converted', updatedAt: finishedAt,
        conversion: { state: 'created', attempt, createdAt: finishedAt, by: ready.actorName, recovered: false, issue },
      });
      await audit(ready, projectKey, { action: 'approve', outcome: 'created', proposalId, attempt, issueId: issue.issueId });
      return { status: 'converted', created: true, issue };
    }
    const reason = created.definitive ? 'tracker-refused' : 'tracker-uncertain';
    await writeProposal({
      ...proposal, updatedAt: finishedAt,
      conversion: { state: 'failed', attempt, failedAt: finishedAt, by: ready.actorName, definitive: created.definitive, error: created.message },
    });
    await audit(ready, projectKey, { action: 'approve', outcome: 'failed', proposalId, attempt, reason });
    return { status: 'error', reason, detail: created.message };
  });
}
