/**
 * Costs of Pi-family sessions from `agents/<id>/sessions/` (PAN-8267). The
 * periodic sweep of the dashboard reads them here, so that a conversation gets
 * its costs also when no native agent runs. `CostWriter.reconcile` reads the
 * same files; both make their rows with `ohmypiSessionCostEvents`, so the second
 * reader adds nothing.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { CostBasis, EffortLevel } from '@overdeck/contracts';

import { councilIdOfWorker } from '../agents/worker/ids.js';
import { parseOhmypiSessionCostResultSync, type OhmypiCostEventUsage } from '../cost-parsers/ohmypi-parser.js';
import type { IssueId } from '../overdeck/issues.js';
import { getOverdeckHome } from '../paths.js';
import { readLaunchEfforts } from '../session-history.js';
import { loadAllFileReconcileStates, resolveIncrementalOffset, type FileReconcileStateInput } from './skip-cache.js';

/** `CostEvent` of overdeck/cost.ts, which imports this file. */
export interface OhmypiCostEvent {
  ts: Date;
  issueId: IssueId | null;
  agentId: string;
  sessionId: string;
  sessionType: 'ohmypi';
  provider: string | null;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  requestId: string;
  sourceFile: string;
  warnings?: NonNullable<OhmypiCostEventUsage['warnings']>;
  effort: EffortLevel | null;
  accountKey: 'unknown';
  costBasis: CostBasis | null;
}

export type OhmypiCollectBatch = { events: OhmypiCostEvent[]; verdicts: FileReconcileStateInput[] };
type ParsedSession = ReturnType<typeof parseOhmypiSessionCostResultSync>;

export function issueIdFromAgentName(agentName: string): IssueId | null {
  const match = agentName.match(/(?:^|-)((?:pan|min|aud|krux|cli)-\d+)(?:-|$)/i);
  return (match?.[1]?.toUpperCase() ?? councilIdOfWorker(agentName)) as IssueId | null;
}

function inferPiProvider(model: string, provider: string | null): string | null {
  if (provider) return provider;
  const lower = model.toLowerCase();
  if (lower.includes('kimi') || lower.startsWith('minimax')) return 'custom';
  if (lower.includes('claude')) return 'anthropic';
  if (lower.includes('gpt')) return 'openai';
  if (lower.includes('gemini')) return 'google';
  return null;
}

/** The ledger rows of one parsed transcript. */
export function ohmypiSessionCostEvents(parsed: ParsedSession, source: {
  file: string;
  agentName: string;
  issueId: IssueId | null;
  effortFor: (sessionId?: string | null) => EffortLevel | undefined;
}): OhmypiCostEvent[] {
  return (parsed.usageEvents ?? []).map((usage) => {
    const warnings = usage.warnings?.length ? usage.warnings : (parsed.unpricedModels ?? [])
      .filter((warning) => warning.model === usage.model && warning.provider === usage.provider)
      .map((warning) => ({ type: 'unpriced-model' as const, ...warning }));
    return {
      ts: new Date(usage.timestamp),
      issueId: source.issueId,
      agentId: source.agentName,
      sessionId: usage.sessionId,
      sessionType: 'ohmypi',
      provider: inferPiProvider(usage.model, usage.provider),
      model: usage.model,
      input: usage.input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      cost: usage.cost,
      requestId: usage.requestId,
      sourceFile: source.file,
      warnings: warnings.length > 0 ? warnings : undefined,
      effort: source.effortFor(usage.sessionId) ?? null,
      accountKey: 'unknown',
      costBasis: usage.costBasis ?? null,
    };
  });
}

function walkJsonl(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walkJsonl(full) : entry.name.endsWith('.jsonl') ? [full] : [];
  });
}

export async function collectOhmypiCostEvents(opts: {
  maxEvents?: number;
  maxVerdicts?: number;
  onBatch?: (batch: OhmypiCollectBatch) => Promise<void>;
  /** Only these agents' sessions; agents/ is not listed. */
  agentIds?: readonly string[];
} = {}) {
  const agentsDir = join(getOverdeckHome(), 'agents');
  const agentNames = opts.agentIds ? [...opts.agentIds] : existsSync(agentsDir)
    ? readdirSync(agentsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) : [];
  const known = loadAllFileReconcileStates();
  const maxEvents = opts.maxEvents ?? Number.POSITIVE_INFINITY;
  const maxVerdicts = opts.maxVerdicts ?? (opts.onBatch ? 100 : Number.POSITIVE_INFINITY);

  let events: OhmypiCostEvent[] = [];
  let verdicts: FileReconcileStateInput[] = [];
  const skipped: Array<{ file: string; reason: string }> = [];
  const errors: string[] = [];
  let scanned = 0;
  let cacheSkipped = 0;
  const flush = async () => {
    if (!opts.onBatch || (events.length === 0 && verdicts.length === 0)) return;
    const batch = { events, verdicts };
    events = [];
    verdicts = [];
    await opts.onBatch(batch);
  };

  for (const agentName of agentNames) {
    let effortFor: ReturnType<typeof readLaunchEfforts> | undefined;
    for (const file of walkJsonl(join(agentsDir, agentName, 'sessions'))) {
      scanned++;
      let stat;
      let parsed: ParsedSession;
      try {
        stat = statSync(file);
        if (resolveIncrementalOffset(known.get(file) ?? null, stat).unchanged) { cacheSkipped++; continue; }
        parsed = parseOhmypiSessionCostResultSync(file);
      } catch (cause) {
        errors.push(`${file}: ${cause instanceof Error ? cause.message : String(cause)}`);
        continue;
      }
      if (!parsed.ok) {
        // No verdict, so that the next sweep tries again.
        skipped.push({ file, reason: parsed.reason ?? 'unreadable' });
        continue;
      }
      effortFor ??= readLaunchEfforts(agentName);
      const found = ohmypiSessionCostEvents(parsed, { file, agentName, issueId: issueIdFromAgentName(agentName), effortFor });
      const verdict = found.length === 0 ? 'no-usage' : parsed.unpricedModels?.length ? 'unpriced-model' : 'imported';
      if (verdict !== 'imported') skipped.push({ file, reason: verdict });
      for (const event of found) {
        events.push(event);
        if (events.length >= maxEvents) await flush();
      }
      // After the last event, so that no batch has the verdict of a file whose events are still to come.
      verdicts.push({ path: file, mtimeMs: stat.mtimeMs, size: stat.size, verdict, inode: stat.ino, byteOffset: stat.size });
      if (verdicts.length >= maxVerdicts) await flush();
    }
  }
  await flush();
  return { events, verdicts, stats: { scanned, cacheSkipped }, skipped, errors };
}
