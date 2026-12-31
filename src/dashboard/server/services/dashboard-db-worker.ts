import { getCostsByIssueSnapshot } from './dashboard-cost-snapshot.js';
import { listDeliveryCostRowsJob } from './delivery-cost-rows-job.js';
import { readTranscriptActivity } from '../../../lib/cloister/transcript-activity.js';
import { getAgentCostStats } from '../../../lib/overdeck/cost-sync.js';
import { readRoleContext } from '../../../lib/overdeck/role-context.js';
import { readTokenRateRows } from '../../../lib/overdeck/token-rate-rows.js';
import { reclassifyUnknownCostEvents } from '../../../lib/costs/attribution.js';
import {
  closeChunkSearchHandles,
  filterLiveConversationSessionsJob,
  getConversationSearchStatsJob,
  indexConversationFileJob,
  pruneConversationSearchSessionsJob,
  removeConversationSearchFileJob,
  searchConversationBm25Job,
  searchConversationVectorJob,
  upgradeConversationSearchIndexJob,
  type ChunkSearchDbRef,
} from '../../../lib/conversation-search/chunk-search-jobs.js';
import { parseMuseConversationMessages } from './muse-conversation-parser.js';
import { parsePrimeAgentConversationMessages } from './prime-agent-conversation-parser.js';
import { parentPort } from 'node:worker_threads';
import { ensureCostIssueDayRollup } from '../../../lib/overdeck/cost-issue-day-rollup.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../lib/overdeck/infra.js';
import {
  aggregateDiscoveredSessionCost,
  aggregateDiscoveredSessionCostBy,
  countDiscoveredSessions,
  findDiscoveredSessions,
  getDiscoveredSessionById,
  getDiscoveredStats,
} from '../../../lib/overdeck/discovered-sessions.js';
import { getConversationByName, getConversationLedgerCosts } from '../../../lib/overdeck/conversations.js';
import { getSetting, setSetting } from '../../../lib/overdeck/control-settings.js';
import type { ConversationFilter } from '../../../lib/overdeck/discovered-sessions.js';
import { getSessionsFeedFacets, listSessionsFeed } from '../../../lib/overdeck/sessions-feed.js';
import type { SessionsFeedFilter } from '../../../lib/overdeck/sessions-feed.js';
import { searchSessions } from '../../../lib/conversations/search.js';
import type { SearchQuery } from '../../../lib/conversations/search.js';
import { discoverScanFiles, scan } from '../../../lib/conversations/scanner.js';
import type { ScanOptions } from '../../../lib/conversations/scanner.js';
import { enrichSessions, CostThresholdError } from '../../../lib/conversations/enrichment/index.js';
import type { EnrichOptions } from '../../../lib/conversations/enrichment/index.js';
import { embedSessions } from '../../../lib/conversations/embeddings/index.js';
import type { EmbedSessionsOptions } from '../../../lib/conversations/embeddings/index.js';
import { collectCodexCostEvents } from '../../../lib/overdeck/cost.js';
import { collectOhmypiCostEvents } from '../../../lib/costs/ohmypi-collector.js';
import { correctClaudeCosts } from '../../../lib/costs/claude-cost-correction.js';
import { makeUpClaudeCosts } from '../../../lib/costs/claude-cost-makeup.js';
import { correctDoubleCounts } from '../../../lib/costs/double-count-correction.js';
import { collectPiCostEvents } from '../../../lib/costs/reconciler.js';
import { parseAcpConversationMessages } from './acp-conversation-parser.js';
import { parseCodexConversationMessages } from './codex-conversation-parser.js';
import { parseKimiConversationMessages } from './kimi-conversation-parser.js';
import { parseOhmypiConversationMessages } from './ohmypi-conversation-parser.js';
import { parsePiConversationMessages } from './pi-conversation-parser.js';
import { readCachedClaudeTranscript } from './conversation/claude-transcript-reader.js';
import { conversationQuestionsJob } from './conversation/questions-job.js';
import { transcriptOutlineJob } from './conversation/transcript-index.js';
import { parseEntireConversation } from './conversation-service.js';
import type { ParseResult } from './conversation-service.js';
import type { CostReconcileSweep, DashboardDbOperation } from './dashboard-db-task.js';
import { createUsageLedger, usageLedgerKeptFile } from './usage-ledger.js';

type TranscriptParserName = 'pi' | 'ohmypi' | 'codex' | 'acp' | 'kimi' | 'muse' | 'prime-agent' | 'claude-initial' | 'claude-window';
type TranscriptParser = (sessionFile: string) => Promise<ParseResult>;

const transcriptParsers: Record<TranscriptParserName, TranscriptParser> = {
  pi: parsePiConversationMessages,
  ohmypi: parseOhmypiConversationMessages,
  codex: parseCodexConversationMessages,
  acp: parseAcpConversationMessages,
  kimi: parseKimiConversationMessages,
  muse: parseMuseConversationMessages,
  'prime-agent': parsePrimeAgentConversationMessages,
  // The whole transcript, for a shared session's history; every other view reads 'claude-window'.
  'claude-initial': sessionFile => parseEntireConversation(sessionFile, { flushPendingToolUse: false }),
  'claude-window': readCachedClaudeTranscript,
};

interface DashboardDbRequest {
  id: string;
  operation: DashboardDbOperation;
  payload: unknown;
}

interface DashboardDbControl {
  control: 'shutdown';
}

interface DashboardDbAck {
  id: string;
  ack: number;
}

const progressAcks = new Map<string, () => void>();
let progressSequence = 0;

function aggregateDiscoveredSessionCostByPayload(payload: unknown) {
  if (typeof payload === 'string') {
    return aggregateDiscoveredSessionCostBy(payload as 'workspace' | 'model' | 'day' | 'month');
  }
  const input = payload as { groupBy?: 'workspace' | 'model' | 'day' | 'month'; filter?: ConversationFilter } | undefined;
  return aggregateDiscoveredSessionCostBy(input?.groupBy ?? 'workspace', input?.filter ?? {});
}

async function runJob(
  id: string,
  operation: DashboardDbOperation,
  payload: unknown,
): Promise<unknown> {
  const emitProgress = (progress: unknown): Promise<void> => {
    const progressSeq = ++progressSequence;
    return new Promise(resolve => {
      progressAcks.set(`${id}:${progressSeq}`, resolve);
      parentPort?.postMessage({ id, progress, progressSeq });
    });
  };

  switch (operation) {
    case 'getAgentCostStats':
      return getAgentCostStats(payload as { agentIds: string[]; nowMs: number });
    case 'getCostsByIssueSnapshot':
      return getCostsByIssueSnapshot();
    case 'getConversationSearchStats':
      return getConversationSearchStatsJob(payload as ChunkSearchDbRef);
    case 'getConversationLedgerCosts':
      return [...getConversationLedgerCosts()];
    case 'getDiscoveredStats':
      return getDiscoveredStats();
    case 'listDiscoveredSessions': {
      const filter = payload as ConversationFilter;
      return {
        sessions: findDiscoveredSessions(filter),
        total: countDiscoveredSessions({ ...filter, limit: undefined, offset: undefined }),
      };
    }
    case 'listSessionsFeed':
      return listSessionsFeed(payload as SessionsFeedFilter);
    case 'getSessionsFeedFacets':
      return getSessionsFeedFacets(payload as SessionsFeedFilter);
    case 'getDiscoveredSessionById':
      return getDiscoveredSessionById(payload as number);
    case 'aggregateDiscoveredSessionCost':
      return aggregateDiscoveredSessionCost(payload as ConversationFilter);
    case 'aggregateDiscoveredSessionCostBy':
      return aggregateDiscoveredSessionCostByPayload(payload);
    case 'searchSessions':
    case 'searchSessionsSemantic':
      return searchSessions(payload as SearchQuery);
    case 'scanConversations':
      return scan({ ...(payload as ScanOptions), onProgress: emitProgress });
    case 'discoverConversationFiles':
      return discoverScanFiles(payload as Pick<ScanOptions, 'mode' | 'dirs' | 'watchDirs'>);
    case 'enrichSessions':
      return enrichSessions({ ...(payload as EnrichOptions), onProgress: emitProgress });
    case 'embedSessions':
      return embedSessions({ ...(payload as EmbedSessionsOptions), autoInstall: true, onProgress: emitProgress });
    case 'getConversationByName':
      return getConversationByName(payload as string);
    case 'parseTranscriptSnapshot': {
      const input = payload as { sessionFile: string; parser: string };
      const parser = transcriptParsers[input.parser as TranscriptParserName];
      if (!parser) throw new Error(`Unknown transcript parser: ${input.parser}`);
      return parser(input.sessionFile);
    }
    case 'getSetting':
      return getSetting(payload as string);
    case 'setSetting': {
      const input = payload as { key: string; value: string };
      setSetting(input.key, input.value);
      return null;
    }
    case 'getArtifactBySlug': {
      const { getArtifactBySlugJob } = await import('./artifact-index-jobs.js');
      return getArtifactBySlugJob(payload as string);
    }
    case 'listArtifactsForWorkspaceOrIssue': {
      const { listArtifactsForWorkspaceOrIssueJob } = await import('./artifact-index-jobs.js');
      return listArtifactsForWorkspaceOrIssueJob(payload as string);
    }
    case 'unshareArtifactBySlug': {
      const { unshareArtifactBySlugJob } = await import('./artifact-index-jobs.js');
      return unshareArtifactBySlugJob(payload as string);
    }
    case 'costReconcileSweep': {
      const sweep = payload as CostReconcileSweep;
      if (sweep.source === 'claude-correction') return correctClaudeCosts({ maxMs: sweep.maxMs });
      if (sweep.source === 'claude-makeup') return makeUpClaudeCosts({ maxMs: sweep.maxMs });
      if (sweep.source === 'claude-double-count') return correctDoubleCounts({ maxMs: sweep.maxMs });
      const options = { maxEvents: sweep.maxEvents, maxVerdicts: sweep.maxVerdicts, agentIds: sweep.agentIds };
      if (sweep.source === 'ohmypi') return collectOhmypiCostEvents({ ...options, onBatch: emitProgress });
      return sweep.source === 'pi'
        ? collectPiCostEvents({ ...options, onBatch: emitProgress })
        : collectCodexCostEvents({ ...options, onBatch: emitProgress });
    }
    case 'reclassifyUnknownCostEvents':
      return reclassifyUnknownCostEvents();
    case 'searchConversationBm25':
      return searchConversationBm25Job(payload as Parameters<typeof searchConversationBm25Job>[0]);
    case 'searchConversationVector':
      return searchConversationVectorJob(payload as Parameters<typeof searchConversationVectorJob>[0]);
    case 'filterLiveConversationSessions':
      return filterLiveConversationSessionsJob(payload as Parameters<typeof filterLiveConversationSessionsJob>[0]);
    case 'upgradeConversationSearchIndex':
      return upgradeConversationSearchIndexJob(payload as Parameters<typeof upgradeConversationSearchIndexJob>[0]);
    case 'indexConversationFile':
      return indexConversationFileJob(payload as Parameters<typeof indexConversationFileJob>[0]);
    case 'pruneConversationSearchSessions':
      return pruneConversationSearchSessionsJob(payload as Parameters<typeof pruneConversationSearchSessionsJob>[0]);
    case 'removeConversationSearchFile':
      return removeConversationSearchFileJob(payload as Parameters<typeof removeConversationSearchFileJob>[0]);
    case 'listDeliveryCostRows':
      return listDeliveryCostRowsJob(payload as Parameters<typeof listDeliveryCostRowsJob>[0]);
    case 'ensureCostIssueDayRollup':
      return ensureCostIssueDayRollup(getOverdeckDatabase());
    case 'readTranscriptActivity':
      return readTranscriptActivity(payload as Parameters<typeof readTranscriptActivity>[0]);
    case 'readTokenRateRows':
      return readTokenRateRows(payload as Parameters<typeof readTokenRateRows>[0]);
    case 'readRoleContext':
      return readRoleContext(payload as number);
    case 'transcriptOutline':
      return transcriptOutlineJob(payload as Parameters<typeof transcriptOutlineJob>[0]);
    case 'conversationQuestions':
      return conversationQuestionsJob(payload as Parameters<typeof conversationQuestionsJob>[0]);
    case 'rebuildUsageLedger':
      return createUsageLedger({ keptFile: usageLedgerKeptFile() }).catchUp();
    default: {
      // The type check fails here when an operation of the task has no case; a job must never answer "ok" undone.
      const unknown: never = operation;
      throw new Error(`Unknown dashboard database job: ${String(unknown)}`);
    }
  }
}

const queue: DashboardDbRequest[] = [];
let activeJobs = 0;
const MAX_CONCURRENT_JOBS_PER_LANE = 1;

async function execute(message: DashboardDbRequest): Promise<void> {
  const startedAt = Date.now();
  try {
    const result = await runJob(message.id, message.operation, message.payload);
    const bytes = message.operation === 'parseTranscriptSnapshot'
      ? (result as ParseResult).byteOffset
      : undefined;
    parentPort?.postMessage({ id: message.id, ok: true, result, startedAt, finishedAt: Date.now(), bytes });
  } catch (err) {
    parentPort?.postMessage({
      id: message.id,
      ok: false,
      startedAt,
      finishedAt: Date.now(),
      error: {
        name: err instanceof Error ? err.name : 'Error',
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
        estimatedCost: err instanceof CostThresholdError ? err.estimatedCost : undefined,
        threshold: err instanceof CostThresholdError ? err.threshold : undefined,
        sessionCount: err instanceof CostThresholdError ? err.sessionCount : undefined,
        code: (err as NodeJS.ErrnoException | undefined)?.code,
      },
    });
  }
}

function drainQueue(): void {
  while (activeJobs < MAX_CONCURRENT_JOBS_PER_LANE) {
    const next = queue.shift();
    if (!next) return;
    activeJobs++;
    void execute(next).finally(() => {
      activeJobs--;
      drainQueue();
    });
  }
}

parentPort?.on('message', (message: DashboardDbRequest | DashboardDbAck | DashboardDbControl) => {
  if ('control' in message) {
    // PAN-6437: idle reap. Exit only when nothing is queued or running; the main
    // thread terminates a worker that does not exit within 2 s.
    if (message.control === 'shutdown' && activeJobs === 0 && queue.length === 0) {
      try { closeChunkSearchHandles(); } catch { /* best effort */ }
      try { closeOverdeckDatabase(); } catch { /* best effort */ }
      process.exit(0);
    }
    return;
  }
  if ('ack' in message) {
    const resolve = progressAcks.get(`${message.id}:${message.ack}`);
    progressAcks.delete(`${message.id}:${message.ack}`);
    resolve?.();
    return;
  }
  queue.push(message);
  drainQueue();
});
