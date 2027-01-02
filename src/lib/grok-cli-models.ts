/**
 * The models the signed-in Grok Build CLI offers (PAN-8565). ACP `initialize`
 * lists them in `_meta.modelState.availableModels`. A model Overdeck does not
 * know, such as a new beta, is offered under the CLI's own id and name, so
 * Overdeck invents neither.
 */
import { execFile, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { EFFORT_LEVELS, type EffortLevel } from '@overdeck/contracts';

/**
 * `grok agent stdio` is Grok Build's persistent ACP agent. `--no-leader` keeps
 * one dedicated agent process per Overdeck agent even when the operator's
 * ~/.grok/config.toml enables leader mode; `--always-approve` covers Grok
 * subagents, whose permission asks never reach the ACP client.
 *
 * Here and not in `acp/grok.ts`: the Settings catalog imports this module and
 * must not pull the ACP runtime into the dashboard server's type check.
 */
export function grokAgentStdioCommand(binary: string | undefined, environment: NodeJS.ProcessEnv = process.env) {
  // An API key takes precedence over the browser sign-in in Grok Build, so an
  // inherited XAI_API_KEY would silently move the agent onto API billing.
  const env = { ...environment };
  delete env.XAI_API_KEY;
  return { command: binary || 'grok', args: ['agent', '--always-approve', '--no-leader', 'stdio'], env };
}

export interface GrokCliModel {
  /** The CLI's own id, without the `grok/` prefix. */
  id: string;
  name: string;
  contextWindow?: number;
  /** Absent when the CLI does not say. */
  effortLevels?: EffortLevel[];
}

interface CliModelEntry {
  modelId?: unknown;
  name?: unknown;
  _meta?: { totalContextTokens?: unknown; supportsReasoningEffort?: unknown; reasoningEfforts?: Array<{ value?: unknown }> };
}

export function parseGrokCliModels(initializeResult: unknown): GrokCliModel[] {
  const state = (initializeResult as { _meta?: { modelState?: { availableModels?: CliModelEntry[] } } } | undefined)?._meta?.modelState;
  return (state?.availableModels ?? []).flatMap((entry) => {
    // The shape `translateGrokAcpModelId` accepts at launch.
    if (typeof entry.modelId !== 'string' || !/^[a-z0-9][a-z0-9.-]*$/.test(entry.modelId)) return [];
    const context = entry._meta?.totalContextTokens;
    const offered = entry._meta?.reasoningEfforts?.map((effort) => effort.value);
    const effortLevels = entry._meta?.supportsReasoningEffort === false
      ? []
      : offered && EFFORT_LEVELS.filter((level) => offered.includes(level));
    return [{
      id: entry.modelId,
      name: typeof entry.name === 'string' && entry.name ? entry.name : entry.modelId,
      ...(typeof context === 'number' ? { contextWindow: context } : {}),
      ...(effortLevels ? { effortLevels } : {}),
    }];
  });
}

const QUERY_TIMEOUT_MS = 10_000;

/** The first line of `grok --version`, which says whether the CLI is 1.x or 2.x; null when it cannot be read. */
export async function readGrokCliVersion(binary: string): Promise<string | null> {
  try {
    const { stdout } = await promisify(execFile)(binary, ['--version'], { timeout: QUERY_TIMEOUT_MS, encoding: 'utf8' });
    return stdout.trim().split('\n')[0] || null;
  } catch {
    return null;
  }
}

/** One ACP `initialize` exchange with `grok agent stdio`: no session, no prompt. */
export function queryGrokInitialize(binary: string): Promise<unknown> {
  const { command, args, env } = grokAgentStdioCommand(binary);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: tmpdir(), env, stdio: ['pipe', 'pipe', 'ignore'] });
    let buffer = '';
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      child.kill();
      settle();
    };
    const timer = setTimeout(() => finish(() => reject(new Error('grok did not answer initialize in time'))), QUERY_TIMEOUT_MS);
    child.on('error', (error) => finish(() => reject(error)));
    child.on('exit', () => finish(() => reject(new Error('grok exited before it answered initialize'))));
    child.stdin.on('error', () => undefined); // The exit handler reports it.
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        let message: { id?: unknown; result?: unknown };
        try { message = JSON.parse(line) as typeof message; } catch { continue; }
        if (message.id === 1 && message.result !== undefined) finish(() => resolve(message.result));
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } } })}\n`);
  });
}

const LIST_TTL_MS = 5 * 60_000;
/** Shorter, so that a broken CLI does not hold every picker load for the full timeout. */
const FAILURE_TTL_MS = 60_000;

let cached: { binary: string; expiresAt: number; models: GrokCliModel[] } | undefined;
let pending: Promise<GrokCliModel[]> | undefined;

/** The CLI's model list, cached; `[]` when it cannot be read. */
export async function discoverGrokCliModels(binary: string, query = queryGrokInitialize): Promise<GrokCliModel[]> {
  if (cached && cached.binary === binary && cached.expiresAt > Date.now()) return cached.models;
  pending ??= query(binary)
    .then((result) => ({ models: parseGrokCliModels(result), ttl: LIST_TTL_MS }))
    .catch((error: unknown) => {
      console.warn('[settings] Grok Build model list failed:', error instanceof Error ? error.message : String(error));
      return { models: [] as GrokCliModel[], ttl: FAILURE_TTL_MS };
    })
    .then(({ models, ttl }) => {
      cached = { binary, expiresAt: Date.now() + ttl, models };
      pending = undefined;
      return models;
    });
  return pending;
}

export function forgetGrokCliModels(): void {
  cached = undefined;
  pending = undefined;
}
