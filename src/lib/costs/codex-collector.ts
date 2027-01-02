import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { councilIdOfWorker } from '../agents/worker/ids.js';
import { holdsCodexApiKey } from '../codex/api-key-auth.js';
import { parseCodexSessionCostEventsWithMeta } from '../cost-parsers/codex-parser.js';
import { getOverdeckHome } from '../paths.js';
import type { IssueId } from '../overdeck/issues.js';
import { loadAllFileReconcileStates, resolveIncrementalOffset, type FileReconcileStateInput } from './skip-cache.js';
import { codexAgentSessionsDir } from '../runtimes/storage/codex.js';
import { readLaunchEfforts } from '../session-history.js';
import type { EffortLevel } from '@overdeck/contracts';
import type { AccountKey } from './account-key.js';
import { RALLY_ID } from '../issue-id-pattern.js';

export type SkipVerdictEntry = FileReconcileStateInput;

type CollectedCostEvent = {
  ts: Date;
  issueId: IssueId | null;
  agentId: string | null;
  sessionId: string | null;
  sessionType: string | null;
  provider: string | null;
  model: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  requestId: string | null;
  sourceFile: string | null;
  effort: EffortLevel | null;
  accountKey: AccountKey;
};

type CostReconcileExtraRoot =
  | { kind: 'codex-global'; root: string }
  | { kind: 'ohmypi-global'; root: string }
  | { kind: 'ohmypi-legacy-agents'; root: string };

type SkippedCostSession = { file: string; reason: string };
export type CodexCollectBatch = { events: CollectedCostEvent[]; verdicts: SkipVerdictEntry[] };

function walkJsonl(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walkJsonl(full) : entry.name.endsWith('.jsonl') ? [full] : [];
  });
}

function issueIdFromAgentName(name: string): IssueId | null {
  const match = name.match(new RegExp(`(?:agent|planning)-(${RALLY_ID}|(?:[a-z]+-)?\\d+)`, 'i'));
  return (match?.[1]?.toUpperCase() ?? councilIdOfWorker(name)) as IssueId | null;
}

function inferIssueFromPath(path: string | undefined): IssueId | null {
  const match = path?.match(new RegExp(`(?:feature[-/]|workspaces/feature-)(${RALLY_ID}|[a-z]+-\\d+)`, 'i'));
  return match?.[1] ? match[1].toUpperCase() as IssueId : null;
}

export async function collectCodexCostEvents(opts: {
  extraRoots?: string[];
  extraRootSpecs?: CostReconcileExtraRoot[];
  maxEvents?: number;
  maxVerdicts?: number;
  onBatch?: (batch: CodexCollectBatch) => Promise<void>;
  /** Only these agents' codex sessions; agents/ is not listed and global roots are skipped (PAN-6442). */
  agentIds?: readonly string[];
} = {}) {
  const agentsDir = join(getOverdeckHome(), 'agents');
  const names = opts.agentIds ? [...opts.agentIds] : existsSync(agentsDir)
    ? readdirSync(agentsDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name) : [];
  const roots = names.map(agentName => ({ root: codexAgentSessionsDir(join(agentsDir, agentName)),
    agentName, issueId: issueIdFromAgentName(agentName), inferIssueFromCwd: false }));
  if (!opts.agentIds) {
    for (const root of opts.extraRoots ?? []) roots.push({ root, agentName: 'codex-global', issueId: null, inferIssueFromCwd: true });
    for (const extra of opts.extraRootSpecs ?? []) if (extra.kind === 'codex-global') {
      roots.push({ root: extra.root, agentName: 'codex-global', issueId: null, inferIssueFromCwd: true });
    }
  }
  const known = loadAllFileReconcileStates();

  let events: CollectedCostEvent[] = [];
  let verdicts: SkipVerdictEntry[] = [];
  const skipped: SkippedCostSession[] = [];
  const errors: string[] = [];
  let scanned = 0;
  let cacheSkipped = 0;
  const candidates = roots.flatMap(root => walkJsonl(root.root).map(file => ({ file, root })))
    .sort((a, b) => a.file.localeCompare(b.file));
  const maxEvents = opts.maxEvents ?? Number.POSITIVE_INFINITY;
  const maxVerdicts = opts.maxVerdicts ?? (opts.onBatch ? 100 : Number.POSITIVE_INFINITY);
  const effortLookups = new Map<string, (sessionId?: string | null) => EffortLevel | undefined>();
  const effortForRoot = (agentName: string): (sessionId?: string | null) => EffortLevel | undefined => {
    let lookup = effortLookups.get(agentName);
    if (!lookup) {
      lookup = agentName === 'codex-global' ? () => undefined : readLaunchEfforts(agentName);
      effortLookups.set(agentName, lookup);
    }
    return lookup;
  };
  const flush = async () => {
    if (!opts.onBatch || (events.length === 0 && verdicts.length === 0)) return;
    const batch = { events, verdicts };
    events = [];
    verdicts = [];
    await opts.onBatch(batch);
  };
  // PAN-6484: one worker→main round trip per batch, not one per changed file.
  const maybeFlush = async () => {
    if (events.length >= maxEvents || verdicts.length >= maxVerdicts) await flush();
  };
  for (const { file, root } of candidates) {
    scanned++;
    let stat;
    try { stat = statSync(file); }
    catch (cause) {
      // PAN-6484 CodeRabbit: a dangling symlink or a file removed mid-sweep must
      // not abort the whole candidate loop, or every already-buffered file below
      // this one loses its events and verdict to the batching change (maybeFlush
      // defers the flush that used to happen right after each file).
      errors.push(`${file}: ${cause instanceof Error ? cause.message : String(cause)}`);
      continue;
    }
    if (resolveIncrementalOffset(known.get(file) ?? null, stat).unchanged) { cacheSkipped++; continue; }
    let parsed;
    let cwd: string | undefined;
    try { ({ events: parsed, cwd } = parseCodexSessionCostEventsWithMeta(file)); }
    catch (cause) { errors.push(`${file}: ${cause instanceof Error ? cause.message : String(cause)}`); continue; }
    const cursor = { inode: stat.ino, byteOffset: stat.size };
    if (parsed.length === 0) {
      skipped.push({ file, reason: 'no-usage' });
      verdicts.push({ path: file, mtimeMs: stat.mtimeMs, size: stat.size, verdict: 'no-usage', ...cursor });
      await maybeFlush();
      continue;
    }
    const unknown = parsed.some(event => event.model === 'unknown');
    if (unknown) skipped.push({ file, reason: 'unknown-model' });
    const issueId = root.inferIssueFromCwd ? inferIssueFromPath(cwd) ?? 'UNKNOWN' as IssueId : root.issueId;
    const effortFor = effortForRoot(root.agentName);
    // Codex runs on its own ChatGPT sign-in (PAN-6056) or, in an agent's home, on an API key (PAN-8474).
    const accountKey = root.agentName !== 'codex-global' && holdsCodexApiKey(join(agentsDir, root.agentName, 'codex-home-v2', 'auth.json')) ? 'api' : 'codex:native';
    for (const usage of parsed) {
      events.push({ ts: new Date(usage.timestamp), issueId, agentId: root.agentName,
        sessionId: usage.sessionId, sessionType: 'codex', provider: usage.provider, model: usage.model,
        input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
        cost: usage.cost, requestId: usage.requestId, sourceFile: file,
        effort: effortFor(usage.sessionId) ?? null,
        accountKey });
      if (events.length >= maxEvents) await flush();
    }
    verdicts.push({ path: file, mtimeMs: stat.mtimeMs, size: stat.size, verdict: unknown ? 'unknown-model' : 'imported', ...cursor });
    await maybeFlush();
  }
  await flush();
  return { events, verdicts, stats: { scanned, cacheSkipped }, skipped, errors };
}
