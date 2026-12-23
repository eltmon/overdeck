/**
 * PAN-6975: the hooks a Codex conversation's operator still has to review.
 *
 * Codex's native CLI stops on a full-screen "Hooks need review" prompt when a
 * hook is new (`untrusted`) or changed since it was trusted (`modified`). That
 * prompt is not an app-server request, so nothing else shows it. The host asks
 * the app-server `hooks/list` on its first `status` read and before each turn, keeps the
 * hooks that need review, and reports them in its `status` op. The dashboard
 * turns them into one pending input with two answers (op `hooks-review`):
 *
 *  - `trust` records each shown hook's hash: in this conversation's CODEX_HOME
 *    through `config/batchWrite` (Codex reloads it into the loaded threads),
 *    and in the operator's `~/.codex/config.toml`, so later conversations
 *    inherit it. Only the hashes the operator was shown are written. A hook
 *    that changed since then still does not match, so it stays untrusted.
 *  - `skip` hides that exact set of hooks until the host restarts. The hooks
 *    stay untrusted and do not run.
 *
 * Overdeck never answers either way by itself. The dashboard route accepts
 * these answers only from the operator, never from an agent token.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { codexDefaultHome } from '../runtimes/storage/codex.js';
import { writeCodexHookTrust, type CodexHookTrust } from './hook-trust.js';

export interface CodexHookReviewEntry {
  key: string;
  eventName: string;
  source: string;
  sourcePath: string;
  command: string | null;
  currentHash: string;
  trustStatus: 'untrusted' | 'modified';
}

export interface CodexHooksReview {
  /** Digest of the shown hooks' keys and hashes; an answer must name it. */
  id: string;
  hooks: CodexHookReviewEntry[];
}

type JsonRecord = Record<string, unknown>;

interface HookOpResult {
  status: number;
  body: JsonRecord;
}

interface HookRpc {
  request(method: string, params: unknown): Promise<unknown>;
}

function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Hooks in a `hooks/list` result that are `untrusted` or `modified`, enabled and not managed. */
export function hooksNeedingReview(response: unknown): CodexHookReviewEntry[] {
  const seen = new Set<string>();
  const out: CodexHookReviewEntry[] = [];
  for (const entry of asArray(asRecord(response)['data'])) {
    for (const raw of asArray(asRecord(entry)['hooks'])) {
      const hook = asRecord(raw);
      const status = hook['trustStatus'];
      if (status !== 'untrusted' && status !== 'modified') continue;
      if (hook['isManaged'] === true || hook['enabled'] === false) continue;
      const key = hook['key'];
      const currentHash = hook['currentHash'];
      if (typeof key !== 'string' || !key || typeof currentHash !== 'string' || !currentHash || seen.has(key)) continue;
      seen.add(key);
      out.push({
        key,
        eventName: typeof hook['eventName'] === 'string' ? hook['eventName'] : 'unknown',
        source: typeof hook['source'] === 'string' ? hook['source'] : 'unknown',
        sourcePath: typeof hook['sourcePath'] === 'string' ? hook['sourcePath'] : '',
        command: typeof hook['command'] === 'string' ? hook['command'] : null,
        currentHash,
        trustStatus: status,
      });
    }
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

export function hooksReviewId(hooks: readonly CodexHookReviewEntry[]): string {
  const digest = createHash('sha256');
  for (const hook of hooks) digest.update(`${hook.key}\0${hook.currentHash}\n`);
  return digest.digest('hex').slice(0, 16);
}

/** The pending-input question text: each hook's source, event, file and command. */
export function formatCodexHooksReviewQuestion(review: CodexHooksReview): string {
  const count = review.hooks.length;
  const lines = [
    `${count} Codex ${count === 1 ? 'hook needs' : 'hooks need'} review. Hooks run outside the sandbox once you trust them. Until then they do not run.`,
  ];
  for (const hook of review.hooks) {
    const state = hook.trustStatus === 'modified' ? 'changed since you trusted it' : 'new';
    lines.push('', `• ${hook.source} ${hook.eventName} hook (${state}) in ${hook.sourcePath || hook.key}`);
    if (hook.command) lines.push(`  ${hook.command}`);
  }
  return lines.join('\n');
}

export interface CodexHostHookReviewOptions {
  /** The app-server manager; a manager without `request` has no hook review. */
  rpc: () => unknown;
  cwd: () => string;
  /** This conversation's CODEX_HOME, when it has its own. */
  codexHome: () => string | undefined;
  operatorConfigPath?: () => string;
  writeOperatorTrust?: (configPath: string, trust: readonly CodexHookTrust[]) => Promise<void>;
  appendEvent?: (type: string, data: JsonRecord) => Promise<void>;
  now?: () => number;
}

/** How long a failed `hooks/list` read waits before a `status` read tries again. */
export const HOOKS_LIST_RETRY_MS = 30_000;

export class CodexHostHookReview {
  private review: CodexHooksReview | undefined;
  private readonly skipped = new Set<string>();
  private refreshing: Promise<void> | undefined;
  /** Bumped by each answer, so a `hooks/list` read that started before it cannot restore the answered review. */
  private answers = 0;
  private loadStarted = false;
  /** When the last `hooks/list` read failed; undefined after a success. */
  private failedAt: number | undefined;

  constructor(private readonly options: CodexHostHookReviewOptions) {}

  /** The review to show. The first call starts the first `hooks/list` read; a failed read is retried at most every 30 s. */
  current(): CodexHooksReview | undefined {
    const now = this.options.now?.() ?? Date.now();
    if (!this.loadStarted || (this.failedAt !== undefined && now - this.failedAt >= HOOKS_LIST_RETRY_MS)) void this.refresh();
    return this.review;
  }

  /** Re-read `hooks/list`. Never rejects: a failed read keeps the last review. */
  refresh(): Promise<void> {
    this.loadStarted = true;
    this.refreshing ??= this.load()
      .then(() => { this.failedAt = undefined; }, () => { this.failedAt = this.options.now?.() ?? Date.now(); })
      .finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private rpc(): HookRpc | undefined {
    const rpc = this.options.rpc() as Partial<HookRpc> | undefined;
    return rpc && typeof rpc.request === 'function' ? rpc as HookRpc : undefined;
  }

  private async load(): Promise<void> {
    const rpc = this.rpc();
    if (!rpc) return;
    const answers = this.answers;
    const hooks = hooksNeedingReview(await rpc.request('hooks/list', { cwds: [this.options.cwd()] }));
    if (answers !== this.answers) return;
    const id = hooks.length > 0 ? hooksReviewId(hooks) : undefined;
    this.review = id && !this.skipped.has(id) ? { id, hooks } : undefined;
  }

  /** Op `hooks-review`: `{ decision: 'trust' | 'skip', reviewId }`. */
  async answer(body: JsonRecord): Promise<HookOpResult> {
    const decision = body['decision'];
    if (decision !== 'trust' && decision !== 'skip') return { status: 400, body: { error: "decision must be 'trust' or 'skip'" } };
    const review = this.review;
    if (!review || body['reviewId'] !== review.id) {
      return { status: 409, body: { error: 'The Codex hooks changed; refresh pending input before responding' } };
    }
    this.answers += 1;
    if (decision === 'skip') {
      this.skipped.add(review.id);
      this.review = undefined;
      await this.options.appendEvent?.('op/hooks-review', { decision, hooks: review.hooks.length });
      return { status: 200, body: { ok: true, decision } };
    }
    const rpc = this.rpc();
    if (!rpc) return { status: 409, body: { error: 'This Codex app-server cannot record hook trust' } };
    const trust = review.hooks.map(hook => ({ key: hook.key, hash: hook.currentHash }));
    await rpc.request('config/batchWrite', {
      edits: [{ keyPath: 'hooks.state', mergeStrategy: 'upsert', value: Object.fromEntries(trust.map(t => [t.key, { trusted_hash: t.hash }])) }],
      reloadUserConfig: true,
    });
    this.review = undefined;
    const operatorConfig = this.options.operatorConfigPath?.() ?? join(codexDefaultHome(), 'config.toml');
    const agentHome = this.options.codexHome();
    let operatorConfigError: string | undefined;
    if (!agentHome || join(agentHome, 'config.toml') !== operatorConfig) {
      try {
        await (this.options.writeOperatorTrust ?? writeCodexHookTrust)(operatorConfig, trust);
      } catch (error) {
        operatorConfigError = error instanceof Error ? error.message : String(error);
      }
    }
    await this.options.appendEvent?.('op/hooks-review', { decision, hooks: trust.length, ...(operatorConfigError ? { operatorConfigError } : {}) });
    this.refreshing = undefined;
    void this.refresh();
    return { status: 200, body: { ok: true, decision, trusted: trust.length, ...(operatorConfigError ? { operatorConfigError } : {}) } };
  }
}
