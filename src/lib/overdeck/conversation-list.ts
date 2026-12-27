import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';

import { resolveEffectivePullRequest, type HarnessTranscriptKind } from '@overdeck/contracts';

import { scanPendingInputs, type PendingAskUserQuestionSnapshot, type PendingInputKind, type PendingInputsScan } from '../agent-enrichment.js';
import { getAgentRuntimeStateSync } from '../agents.js';
import { getReadySignalPath } from '../agents/identity.js';
import { getNativeCodexAuthPath } from '../codex-auth.js';
import { withConcurrencyLimit } from '../concurrency.js';
import { laneFieldsByRun } from '../lanes/lane-list-fields.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { conversationHarnessAlive, listLiveConversationSessions } from './conversation-liveness.js';
import { resolveConversationGitInfo } from '../../dashboard/server/services/git-info.js';
import { countRunningBackgroundTasks } from '../../dashboard/server/services/conversation/background-task-count.js';
import { isCompacting } from '../../dashboard/server/services/conversation-compaction.js';
import { summarizeConversationActivity } from '../../dashboard/server/services/conversation-service.js';
import { getConversationLedgerCostsSnapshot } from '../../dashboard/server/services/dashboard-poll-snapshots.js';
import {
  conversationNeedsRunningRepair,
  conversationSessionAliveFromState,
} from './conversation-runtime.js';
import { isSupersededConversation } from './conversation-clear-chain.js';
import { withApprovalWaits } from './conversation-approval-waits.js';
import { codexConversationPendingInput } from './conversation-delivery.js';
import { readConversationInputTarget } from './conversation-input-target.js';
import { readCodexConversationProviderError } from './codex-provider-error.js';
import { readAcpConversationProviderError } from './acp-usage-limit.js';
import { readConversationProviderError, type ConversationProviderError } from './conversation-provider-error.js';
import { listPullRequestLinksForConversations } from './conversation-pull-requests.js';
import { canBeUnread, listReadMarks, newestAfter, READ_FIELDS, transcriptNewsAt, unreadFields } from './conversation-read-state.js';
import { transcriptEndsOnUsageLimit } from './conversation-usage-limit.js';
import { EMPTY_SCHEDULE_SUMMARY, listScheduleSummariesForConversations } from './conversation-schedules.js';
import { EMPTY_CONVERSATION_TRIAGE, listConversationTriage } from './conversation-triage-store.js';
import { readWorkedIssues, type WorkedIssuesByConversation } from './worked-issues.js';
import { loadVaultContinuityLookup, vaultContinuityFor, type ConversationContinuityInput } from './conversation-vault-continuity.js';
import {
  listConversations,
  listFavoritedIds,
  listVaultBrowseConversations,
  markConversationEnded,
  markConversationRunning,
} from './conversations.js';
import {
  askUserQuestionSnapshotFromScan,
  conversationNeedsTerminal,
  conversationTranscriptMissing,
  resolveSessionFile,
} from './conversation-reads.js';
import { conversationFirstMessageUnsent } from './conversation-first-message-delivery.js';

const CONVERSATION_LIST_ENRICHMENT_CONCURRENCY = 8;

const FAVORITES_CACHE_TTL_MS = 5000;
let favoritesCache: { timestamp: number; ids: Set<string> } | null = null;

export function getCachedFavoritedIds(): Set<string> {
  const now = Date.now();
  if (favoritesCache && now - favoritesCache.timestamp < FAVORITES_CACHE_TTL_MS) {
    return favoritesCache.ids;
  }
  const ids = new Set(listFavoritedIds('conversation'));
  favoritesCache = { timestamp: now, ids };
  return ids;
}

export function invalidateConversationFavoritesCache(): void {
  favoritesCache = null;
}

// PAN-1705 — coalesce concurrent list enrichments. Several dashboard clients
// poll this endpoint on overlapping intervals; each request used to run its
// own full per-row enrichment (session-file resolution, stats, JSONL scans
// for alive sessions). Under machine load (verification gates) the
// overlapping enrichments queue-collapsed the event loop and pushed even
// trivial endpoints to 10s+. One enrichment per short window serves all
// concurrent pollers; <=2s staleness is invisible at the 4-10s poll cadence.
const LIST_ENRICHMENT_TTL_MS = 2_000;

interface ListEnrichmentEntry {
  settledAt: number | null;
  promise: Promise<readonly unknown[]>;
}

const listEnrichmentInFlight = new Map<string, ListEnrichmentEntry>();

// PAN-5805 — the last finished enrichment per page, for stale-while-revalidate
// readers. On a busy event loop each awaited step costs a full loop turn, and a
// build needs a few hundred of them, so a build took 3-29 s. GET
// /api/conversations answers from this snapshot and refreshes it in the
// background, so its latency no longer depends on the build's.
const LIST_STALE_MAX_AGE_MS = 60_000;
const lastSettledList = new Map<string, { rows: readonly unknown[]; settledAt: number }>();

// PAN-1577 — a move writes project_key and must not let the next
// GET /api/conversations serve an enrichment settled before the write.
export function invalidateConversationListEnrichmentCache(): void {
  listEnrichmentInFlight.clear();
  lastSettledList.clear();
}

export interface EnrichedConversationListOptions {
  /** PAN-5805: answer from the last finished build (up to 60 s old) and refresh it in the background. */
  allowStale?: boolean;
}

export async function getEnrichedConversationList(
  limit: number,
  offset: number,
  options: EnrichedConversationListOptions = {},
): Promise<readonly unknown[]> {
  return withApprovalWaits(await enrichedListSnapshot(limit, offset, options));
}

function enrichedListSnapshot(
  limit: number,
  offset: number,
  options: EnrichedConversationListOptions,
): Promise<readonly unknown[]> {
  const key = `${limit}:${offset}`;
  if (options.allowStale) {
    const last = lastSettledList.get(key);
    const age = last ? Date.now() - last.settledAt : Infinity;
    if (last && age < LIST_STALE_MAX_AGE_MS) {
      if (age >= LIST_ENRICHMENT_TTL_MS) void startOrJoinEnrichment(key, limit, offset).catch(() => {});
      return Promise.resolve(last.rows);
    }
  }
  return startOrJoinEnrichment(key, limit, offset);
}

function startOrJoinEnrichment(key: string, limit: number, offset: number): Promise<readonly unknown[]> {
  const now = Date.now();
  const hit = listEnrichmentInFlight.get(key);
  if (hit && (hit.settledAt === null || now - hit.settledAt < LIST_ENRICHMENT_TTL_MS)) {
    return hit.promise;
  }
  const entry: ListEnrichmentEntry = {
    settledAt: null,
    promise: enrichConversationList(limit, offset),
  };
  listEnrichmentInFlight.set(key, entry);
  entry.promise
    .then((rows) => {
      entry.settledAt = Date.now();
      // A build that started before an invalidation is no longer in the map;
      // its rows must not become the snapshot (PAN-1577).
      if (listEnrichmentInFlight.get(key) === entry) lastSettledList.set(key, { rows, settledAt: entry.settledAt });
    })
    .catch(() => {
      if (listEnrichmentInFlight.get(key) === entry) listEnrichmentInFlight.delete(key);
    });
  for (const [k, v] of listEnrichmentInFlight) {
    if (k !== key && v.settledAt !== null && now - v.settledAt >= LIST_ENRICHMENT_TTL_MS) {
      listEnrichmentInFlight.delete(k);
    }
  }
  return entry.promise;
}

/**
 * PAN-4436: GET /api/conversations — local rows, then Session Vault browse copies on the
 * first page. The Agents Directory and lanes keep getEnrichedConversationList, so they never
 * see browse copies.
 *
 * PAN-4447: every local row also carries `vaultContinuity` (continued-elsewhere, forked-locally,
 * or null), resolved against the machine-local vault index (conversation-vault-continuity.js).
 * Browse copies always get `vaultContinuity: null` — a browse copy is already the other
 * machine's side of the conversation.
 */
export async function getConversationListWithVaultCopies(limit: number, offset: number): Promise<readonly unknown[]> {
  const [enrichedRows, lookup] = await Promise.all([
    getEnrichedConversationList(limit, offset, { allowStale: true }),
    loadVaultContinuityLookup(),
  ]);
  const enriched = (await withCurrentRows(enrichedRows, limit, offset)).map((row) => ({
    ...row,
    vaultContinuity: vaultContinuityFor(row, lookup),
  }));
  if (offset !== 0) return enriched;
  const favorites = getCachedFavoritedIds();
  const copies = listVaultBrowseConversations().map((conv) => ({
    ...conv,
    totalCost: 0, totalTokens: 0, sessionAlive: false, isWorking: false, currentTool: null,
    isFavorited: favorites.has(conv.name), compacting: false, contextUsage: null,
    lastActivityAt: conv.endedAt, branch: null, isWorktree: false,
    pullRequest: null, pullRequestCount: 0, pendingInputCount: 0, pendingInputKinds: [],
    transcriptMissing: false, needsTerminal: false, providerError: null, vaultContinuity: null,
    ...READ_FIELDS,
    ...EMPTY_CONVERSATION_TRIAGE,
    ...EMPTY_SCHEDULE_SUMMARY,
  }));
  return [...enriched, ...copies];
}

export type EnrichedListRow = Record<string, unknown> & ConversationContinuityInput & { name: string };

/**
 * PAN-5805: the page's rows as the DB has them now, each with its enrichment from
 * `enrichedRows` (which may be a stale-while-revalidate snapshot). A row created
 * since that build shows at once with empty enrichment; an archived row drops at
 * once; a row that has ended since never reads as live; a starting row whose
 * SessionStart hook has written `ready.json` reads as live at once. PAN-7135:
 * `unread` compares the build's news with the read time of now, so a mark that was
 * just written shows at once. Two synchronous queries, plus one parallel stat per
 * starting row.
 */
export async function withCurrentRows(enrichedRows: readonly unknown[], limit: number, offset: number): Promise<EnrichedListRow[]> {
  const enrichedByName = new Map((enrichedRows as readonly EnrichedListRow[]).map((row) => [row.name, row]));
  const favorites = getCachedFavoritedIds();
  const current = listConversations({ limit, offset });
  const readMarks = listReadMarks(current.map((conv) => conv.name));
  const rows = current.map((conv): EnrichedListRow => {
    const enriched = enrichedByName.get(conv.name);
    if (!enriched) return { ...unenrichedListRow(conv, favorites.has(conv.name)), ...unreadFields(conv, readMarks.get(conv.name), null) };
    const { newsAtMs, ...built } = enriched as EnrichedListRow & { newsAtMs?: number | null; approvalWaitingSince?: string };
    const ended = conv.status !== 'active' || conv.endedAt !== null;
    return {
      ...built,
      ...conv,
      totalCost: enriched.totalCost,
      totalTokens: enriched.totalTokens,
      isFavorited: favorites.has(conv.name),
      ...unreadFields(conv, readMarks.get(conv.name), newestAfter(0, [newsAtMs, ended ? null : built.approvalWaitingSince])),
      ...(ended
        ? { sessionAlive: false, isWorking: false, currentTool: null, firstMessageUnsent: false, runningBackgroundTaskCount: 0 }
        : {}),
    } as EnrichedListRow;
  });
  const started = await startedSinceBuild(rows);
  return started.size === 0 ? rows : rows.map((row) => (started.has(row.name) ? { ...row, sessionAlive: true } : row));
}

/** How long after creation a row without a live session is still starting (the panel's spawn window). */
const SPAWN_WINDOW_MS = 10 * 60_000;

/**
 * PAN-5805: starting rows whose SessionStart hook wrote `ready.json` after the row
 * was created. The hook writes the file directly, so this holds when its
 * heartbeat POST times out on a busy dashboard and lands in pending-events.jsonl.
 */
async function startedSinceBuild(rows: readonly EnrichedListRow[], nowMs = Date.now()): Promise<Set<string>> {
  const starting = rows.filter((row) => {
    if (row.sessionAlive || row.status !== 'active' || row.endedAt !== null || row.forkStatus || row.spawnError) return false;
    const createdMs = Date.parse(String(row.createdAt));
    return Number.isFinite(createdMs) && nowMs - createdMs < SPAWN_WINDOW_MS;
  });
  if (starting.length === 0) return new Set();
  const names = await Promise.all(starting.map(async (row) => {
    // The hook stamps whole seconds; ready.json's mtime is exact, so compare from the row's second.
    const createdSecondMs = Math.floor(Date.parse(String(row.createdAt)) / 1000) * 1000;
    const ready = await stat(getReadySignalPath(row.tmuxSession)).catch(() => null);
    return ready && ready.mtimeMs >= createdSecondMs ? row.name : null;
  }));
  return new Set(names.filter((name): name is string => name !== null));
}

export function unenrichedListRow(conv: ReturnType<typeof listConversations>[number], isFavorited: boolean): EnrichedListRow {
  return {
    ...conv,
    sessionAlive: false, isWorking: false, currentTool: null, isFavorited, compacting: false, contextUsage: null,
    lastActivityAt: null, branch: null, isWorktree: false,
    pullRequest: null, pullRequestCount: 0, pendingInputCount: 0, pendingInputKinds: [],
    transcriptMissing: false, needsTerminal: false, providerError: null,
    ...READ_FIELDS,
    ...EMPTY_CONVERSATION_TRIAGE,
    ...EMPTY_SCHEDULE_SUMMARY,
  } as EnrichedListRow;
}

async function enrichConversationList(limit: number, offset: number): Promise<readonly unknown[]> {
  const conversations = listConversations({ limit, offset });
  const favoritedNames = getCachedFavoritedIds();
  const [ledgerEntries, liveSessionNames] = await Promise.all([
    getConversationLedgerCostsSnapshot(), listLiveConversationSessions(),
  ]);
  const ledgerCosts = new Map(ledgerEntries);
  // PAN-3822: one query for the whole page's PR links, never one per row.
  const pullRequestLinks = listPullRequestLinksForConversations(conversations.map((conv) => conv.name));
  // PAN-4639: one query for the whole page's triage state, never one per row.
  const triage = listConversationTriage(conversations.map((conv) => conv.name));
  // PAN-7135: one query for the whole page's read times, never one per row.
  const readMarks = listReadMarks(conversations.map((conv) => conv.name));
  // PAN-4657: one query for the whole page's schedule summaries, never one per row.
  const schedules = listScheduleSummariesForConversations(conversations.map((conv) => conv.name));
  const [lanes, workedIssues] = await Promise.all([
    // PAN-5005: lane fields over local and remote lanes of the page's runs.
    laneFieldsByRun(conversations.filter((conv) => conv.laneKey && conv.gauntletRun).map((conv) => conv.gauntletRun as string)),
    // PAN-7562: one read for the whole page. The list never fails for it.
    readWorkedIssues(conversations, pullRequestLinks).catch((): WorkedIssuesByConversation => new Map()),
  ]);
  // PAN-5633: one stat of ~/.codex/auth.json per page, only when a Codex row needs it.
  let nativeAuthMtimeP: Promise<number | null> | undefined;
  const nativeAuthMtime = () => (nativeAuthMtimeP ??= stat(getNativeCodexAuthPath()).then((s) => s.mtimeMs, () => null));
  // The transcript kinds whose last turn can carry a provider error, and how to read it.
  const providerErrorReaders: Partial<Record<HarnessTranscriptKind, (path: string) => Promise<ConversationProviderError | null>>> = {
    'claude-jsonl': readConversationProviderError,
    'codex-rollout-jsonl': async (path) => readCodexConversationProviderError(path, await nativeAuthMtime()),
    'acp-jsonl': readAcpConversationProviderError, // PAN-6057
  };
  return withConcurrencyLimit(
    conversations.map((conv) => async () => {
      let row = conv;
      // PAN-4485: a superseded /clear parent never owns its session; repair a stale active row.
      if (isSupersededConversation(row) && row.status === 'active') {
        markConversationEnded(row.name);
        row = { ...row, status: 'ended', endedAt: new Date().toISOString() };
      }
      // Null: the backend did not answer, so liveness is unknown — keep the
      // row's stored status and repair nothing (PAN-3921).
      const tmuxSessionAlive = liveSessionNames ? liveSessionNames.has(row.tmuxSession) : row.status === 'active';
      let sessionAlive = conversationSessionAliveFromState(row, tmuxSessionAlive);
      if (liveSessionNames && !sessionAlive && row.status === 'ended' && !row.forkStatus && !isSupersededConversation(row) && tmuxSessionAlive) {
        const harnessAlive = await conversationHarnessAlive(row.tmuxSession);
        if (conversationNeedsRunningRepair(row, tmuxSessionAlive, harnessAlive)) {
          markConversationRunning(row.name);
          row = { ...row, status: 'active', endedAt: null };
          sessionAlive = true;
        }
      }
      let isWorking = false;
      let currentTool: string | null = null;
      let stalledSince: string | undefined;
      const convSf = await resolveSessionFile(row);
      if (sessionAlive) {
        const rt = getAgentRuntimeStateSync(row.tmuxSession);
        const transcriptKind = getHarnessBehavior(row.harness).transcriptKind;
        if ((transcriptKind === 'codex-rollout-jsonl' || transcriptKind === 'acp-jsonl') && convSf && existsSync(convSf)) {
          try {
            const summary = await summarizeConversationActivity(convSf, { harness: row.harness });
            isWorking = summary.isWorking;
            currentTool = summary.currentTool;
            stalledSince = summary.stalledSince;
          } catch {
            if (rt && rt.state !== 'uninitialized') {
              isWorking = rt.state === 'active';
              currentTool = rt.currentTool ?? null;
            }
          }
        } else if (rt && rt.state !== 'uninitialized') {
          isWorking = rt.state === 'active';
          currentTool = rt.currentTool ?? null;
        } else if (convSf && existsSync(convSf)) {
          try {
            const summary = await summarizeConversationActivity(convSf, { harness: row.harness });
            isWorking = summary.isWorking;
            currentTool = summary.currentTool;
          } catch {
            // JSONL parse failure — fall back to defaults
          }
        }
      }
      // PAN-4918 D-12: a turn that ended on a usage limit is not running, whatever the activity says.
      if (isWorking && convSf && existsSync(convSf) && await transcriptEndsOnUsageLimit(row.harness, convSf)) {
        isWorking = false;
        currentTool = null;
      }
      const inputTarget = await readConversationInputTarget(row, sessionAlive, convSf);
      let pendingInputCount = 0;
      let pendingInputKinds: PendingInputKind[] = [];
      let pendingAskUserQuestion: PendingAskUserQuestionSnapshot | undefined;
      let lastRecordAt: string | undefined;
      let pendingScan: PendingInputsScan | null = null;
      if (sessionAlive && convSf && existsSync(convSf)) {
        try {
          const scan = await scanPendingInputs(convSf);
          pendingScan = scan;
          lastRecordAt = scan.lastRecordAt;
          const kinds: PendingInputKind[] = [];
          const auqSnapshot = askUserQuestionSnapshotFromScan(scan);
          if (auqSnapshot) {
            kinds.push('askUserQuestion');
            pendingAskUserQuestion = auqSnapshot;
          }
          if (scan.exitPlanModePending) kinds.push('exitPlanMode');
          pendingInputKinds = kinds;
          pendingInputCount = kinds.length;
        } catch {
          // JSONL scan failure — leave as zero/empty; non-fatal
        }
      }
      // PAN-7020: running background Bash tasks, so an idle row can say it is waiting.
      const runningBackgroundTaskCount = sessionAlive && convSf && existsSync(convSf)
        && getHarnessBehavior(row.harness).capabilities.supportsBackgroundTasks
        ? await countRunningBackgroundTasks(convSf).catch(() => 0)
        : 0;
      const compacting = convSf ? isCompacting(convSf) : false;
      const gitInfo = await resolveConversationGitInfo(row.cwd);
      // PAN-4515: a live row is dated by its last turn record. Claude Code touches a
      // running transcript hourly without writing one, so the mtime is only a fallback
      // (no record in the tail, a non-Claude harness, or a row that is not live).
      let lastActivityAt: string | null = lastRecordAt ?? null;
      if (!lastActivityAt && convSf && existsSync(convSf)) {
        try {
          lastActivityAt = new Date((await stat(convSf)).mtimeMs).toISOString();
        } catch {
          // non-fatal — fall back to lastAttachedAt/createdAt downstream
        }
      }
      if (pendingInputCount === 0) {
        const codex = await codexConversationPendingInput(
          row,
          sessionAlive,
          lastActivityAt ?? new Date().toISOString(),
        );
        if (codex.kinds.length > 0) {
          pendingInputKinds = codex.kinds;
          pendingInputCount = codex.kinds.length;
          if (codex.approval) pendingAskUserQuestion = codex.approval;
        }
      }
      let providerError: ConversationProviderError | null = null;
      if (sessionAlive && !isWorking && pendingInputCount === 0 && convSf) {
        const readProviderError = providerErrorReaders[getHarnessBehavior(row.harness).transcriptKind];
        if (readProviderError) providerError = await readProviderError(convSf);
      }
      // PAN-7135: also for a row that is not live, because a session can end right after its last turn.
      const readMark = canBeUnread(row) ? readMarks.get(row.name) : undefined;
      const newsAtMs = readMark
        ? await transcriptNewsAt({ file: convSf, harness: row.harness, sinceMs: readMark.readAtMs, pending: pendingScan })
        : null;
      const ledger = ledgerCosts.get(String(row.id));
      return {
        ...row,
        totalCost: ledger ? ledger.cost : row.totalCost,
        totalTokens: ledger ? ledger.tokens : row.totalTokens,
        sessionAlive,
        isWorking,
        currentTool,
        ...(inputTarget ? { inputTarget } : {}),
        stalledSince,
        isFavorited: favoritedNames.has(row.name),
        compacting,
        contextUsage: null,
        lastActivityAt,
        branch: gitInfo.branch,
        isWorktree: gitInfo.isWorktree,
        pullRequest: resolveEffectivePullRequest(pullRequestLinks.get(row.name) ?? []),
        pullRequestCount: (pullRequestLinks.get(row.name) ?? []).filter((link) => link.dismissedAt === null).length,
        pendingInputCount,
        pendingInputKinds,
        pendingAskUserQuestion,
        transcriptMissing: conversationTranscriptMissing(row, sessionAlive, convSf),
        needsTerminal: await conversationNeedsTerminal(row, sessionAlive, convSf),
        firstMessageUnsent: await conversationFirstMessageUnsent(row, sessionAlive, convSf), // PAN-7006
        runningBackgroundTaskCount,
        newsAtMs, // PAN-7135: withCurrentRows turns it into `unread` and drops it.
        ...(triage.get(row.name) ?? EMPTY_CONVERSATION_TRIAGE),
        ...(schedules.get(row.name) ?? EMPTY_SCHEDULE_SUMMARY),
        ...(row.laneKey ? lanes.get(row.name) ?? {} : {}),
        ...(workedIssues.has(row.name) ? { workedIssues: workedIssues.get(row.name) } : {}),
        providerError,
      };
    }),
    CONVERSATION_LIST_ENRICHMENT_CONCURRENCY,
  );
}
