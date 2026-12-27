/**
 * Shared ACP turn-usage cost sweep (PAN-5078 D9, extracted for PAN-5587): the
 * `turn_completed` entries the ACP host wrote into
 * `$OVERDECK_HOME/agents/<id>/acp-session.jsonl`, parsed into cost events for the
 * CostWriter `record()` door, which deduplicates by requestId. Each caller selects
 * its own entries with `matches` and prices them with `price`; the walk, the
 * parsing and the event shape are the same for every ACP vendor.
 *
 * PAN-6442: each vendor keeps its own byte-offset cursor for the shared file,
 * keyed `${sessionType}:${file}`, so an unchanged file is skipped and a grown
 * one is read from where that vendor's last sweep stopped. The caller persists
 * the returned verdicts. `agentIds` limits the walk to those agent directories.
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type { EffortLevel } from '@overdeck/contracts';
import { isAccountKey, type AccountKey } from './account-key.js';
import { councilIdOfWorker } from '../agents/worker/ids.js';
import type { AcpTurnUsage } from '../acp/transcript.js';
import type { IssueId } from '../overdeck/issues.js';
import { acpTranscriptPath } from '../runtimes/storage/acp.js';
import { readLaunchEfforts } from '../session-history.js';
import {
  lookupFileReconcileState,
  resolveIncrementalOffset,
  type FileReconcileStateInput,
} from './skip-cache.js';
import { streamCompleteLines } from './transcript-line-stream.js';
import { readCursorPrefixHash, verifiedTailOffset } from './cursor-prefix.js';

export interface AcpCollectedCostEvent<SessionType extends string, Provider extends string> {
  ts: Date;
  issueId: IssueId | null;
  agentId: string;
  sessionId: string;
  sessionType: SessionType;
  provider: Provider;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  requestId: string;
  sourceFile: string;
  effort: EffortLevel | null;
  accountKey: AccountKey;
}

export interface AcpTurnUsageCollection<SessionType extends string, Provider extends string> {
  events: AcpCollectedCostEvent<SessionType, Provider>[];
  skipped: Array<{ file: string; reason: string }>;
  errors: string[];
  scanned: number;
  cacheSkipped: number;
  /** One state per read file, keyed `${sessionType}:${file}`; the caller persists them. */
  verdicts: FileReconcileStateInput[];
}

export interface AcpTurnUsageCollectorOptions<SessionType extends string, Provider extends string> {
  readonly home: string;
  /** Selects the usage entries this collector owns. */
  readonly matches: (usage: AcpTurnUsage) => boolean;
  readonly sessionType: SessionType;
  /** Prefix of the `<prefix>:<sessionId>:<promptId>` request id the writer dedupes on. */
  readonly requestIdPrefix: string;
  readonly provider: Provider;
  readonly price: (usage: AcpTurnUsage) => number;
  /** When set, only these directories under `agents/` are read (the `agents/` listing is skipped). */
  readonly agentIds?: readonly string[];
}

interface TurnCompletedEntry {
  timestamp?: unknown;
  event?: unknown;
  sessionId?: unknown;
  promptId?: unknown;
  usage?: AcpTurnUsage;
}

function issueIdFromAgentName(name: string): IssueId | null {
  const match = name.match(/(?:agent|planning)-((?:[a-z]+-)?\d+)/i);
  return (match?.[1]?.toUpperCase() ?? councilIdOfWorker(name)) as IssueId | null;
}

export async function collectAcpTurnUsageCostEvents<SessionType extends string, Provider extends string>(
  options: AcpTurnUsageCollectorOptions<SessionType, Provider>,
): Promise<AcpTurnUsageCollection<SessionType, Provider>> {
  const agentsRoot = join(options.home, 'agents');
  const events: AcpCollectedCostEvent<SessionType, Provider>[] = [];
  const skipped: Array<{ file: string; reason: string }> = [];
  const errors: string[] = [];
  const verdicts: FileReconcileStateInput[] = [];
  let scanned = 0;
  let cacheSkipped = 0;
  const collection = () => ({ events, skipped, errors, scanned, cacheSkipped, verdicts });

  let agentIds: string[];
  if (options.agentIds) {
    agentIds = [...options.agentIds];
  } else {
    try {
      agentIds = (await readdir(agentsRoot, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return collection();
      throw error;
    }
  }

  for (const agentId of agentIds) {
    const file = acpTranscriptPath(agentId, agentsRoot);
    let effortFor: ReturnType<typeof readLaunchEfforts> | undefined;
    let matched = 0;
    const onLine = (line: string): void => {
      if (!line.trim()) return;
      let entry: TurnCompletedEntry;
      try {
        entry = JSON.parse(line) as TurnCompletedEntry;
      } catch {
        return;
      }
      const usage = entry.usage;
      if (entry.event !== 'turn_completed' || !usage || typeof usage.model !== 'string' || !options.matches(usage)) return;
      if (typeof entry.sessionId !== 'string' || !entry.sessionId || typeof entry.promptId !== 'string' || !entry.promptId) {
        skipped.push({ file, reason: 'no-request-id' });
        return;
      }
      effortFor ??= readLaunchEfforts(agentId);
      matched++;
      events.push({
        ts: new Date(typeof entry.timestamp === 'string' ? entry.timestamp : 0),
        issueId: issueIdFromAgentName(agentId),
        agentId,
        sessionId: entry.sessionId,
        sessionType: options.sessionType,
        provider: options.provider,
        model: usage.model,
        input: usage.inputTokens,
        output: usage.outputTokens,
        cacheRead: usage.cacheReadTokens,
        cacheWrite: usage.cacheWriteTokens,
        cost: options.price(usage),
        requestId: `${options.requestIdPrefix}:${entry.sessionId}:${entry.promptId}`,
        sourceFile: file,
        effort: effortFor(entry.sessionId) ?? null,
        // Stamped by the ACP host from the launch credential (PAN-6434 D10); older entries have none.
        accountKey: isAccountKey(usage.accountKey) ? usage.accountKey : 'unknown',
      });
    };

    try {
      const st = await stat(file);
      scanned++;
      const key = `${options.sessionType}:${file}`;
      const prev = lookupFileReconcileState(key);
      const plan = resolveIncrementalOffset(prev, st);
      if (plan.unchanged) {
        cacheSkipped++;
        continue;
      }
      const startOffset = await verifiedTailOffset(file, prev, plan.startOffset);
      const read = await streamCompleteLines(file, onLine, { startOffset, endExclusive: st.size });
      verdicts.push({
        path: key,
        mtimeMs: st.mtimeMs,
        size: st.size,
        verdict: matched > 0 || prev?.verdict === 'imported' ? 'imported' : 'no-usage',
        inode: st.ino,
        byteOffset: read.endOffset,
        prefixHash: await readCursorPrefixHash(file, read.endOffset),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return collection();
}
