import type { RuntimeName } from '../../lib/runtimes/types.js';
import type { AgentRole } from '@overdeck/contracts';
import { readAncestorAgentIds, verdictCallerFromEnv } from '../../lib/cloister/verdict-caller.js';
import { senderFromEnv } from '../../lib/terminal-backends/prompt-guard.js';

/**
 * Drive a conversation fork/handoff through the dashboard server.
 *
 * PAN-1568: the CLI must NOT fork in-process. Spawning a forked conversation's
 * tmux session is owned by the server (`spawnConversationSession` pulls in the
 * PTY supervisor, channels MCP, provider-env resolution, permission flags,
 * etc.), and the conversation-lifecycle service running inside the server is
 * what keeps the session registered. The old in-process `createSummaryFork`
 * path authored the doc and wrote the conversation row but never spawned, so
 * every CLI fork/handoff was born dead — the lifecycle reaper marked it
 * `ended` within one poll.
 *
 * The server route `POST /api/conversations/:name/summary-fork` is the single
 * owner of the full pipeline: it authors (for handoff), creates the row, and
 * spawns via `runForkPipeline`. This helper POSTs to that route and then polls
 * the new conversation until the fork pipeline finishes (forkStatus cleared) or
 * fails — preserving the CLI's synchronous "here are the final details" UX.
 */

export interface ForkViaServerOptions {
  forkMode: 'plain' | 'summary' | 'handoff';
  /** local-only heuristic summary (no LLM) — the "fast summary" mode. */
  localSummaryOnly?: boolean;
  includeThinkingInSummary?: boolean;
  model?: string;
  effort?: string;
  summaryModel?: string;
  cwd?: string;
  harness?: RuntimeName;
  summaryHarness?: RuntimeName;
  title?: string;
  focus?: string;
  issueId?: string;
  /** Pane role for the new conversation (PAN-3921); the server defaults to `conversation`. */
  role?: AgentRole;
  projectKey?: string;
  handoffAuthor?: 'source' | 'external';
  handoffAuthorModel?: string;
  handoffAuthorHarness?: RuntimeName;
  /** Operator only: let --cwd be a project's primary checkout (PAN-4338). */
  allowPrimary?: boolean;
  /** Turn on, for the new conversation only (PAN-4499). */
  skills?: string[];
  packs?: string[];
  /** Launch without sending the kickoff (PAN-4499). */
  hold?: boolean;
  /** PAN-4565: no summary, no author, no parent link. */
  fresh?: boolean;
  /** Who is asking; defaults to the caller's own environment. */
  callerKind?: 'operator' | 'agent';
  /** PAN-6087: called once when the server has created the conversation, before polling. Never sent. */
  onCreated?: (conv: ForkResultConv) => void;
}

/** Which model writes the handoff document, and why (PAN-7121). */
export interface HandoffAuthorAnswer { model: string; from: 'request' | 'setting' | 'source-conversation' }

export interface ForkResultConv {
  id: number;
  name: string;
  tmuxSession: string;
  model?: string | null;
  effort?: string | null;
  harness?: string | null;
  forkStatus?: string | null;
  forkError?: string | null;
  timedOut?: boolean;
  forkFallbackReason?: string | null;
  handoffDocPath?: string | null;
  sessionAlive?: boolean;
  status?: string;
  issueId?: string | null;
  projectKey?: string | null;
  /** Only the POST answer carries it; forkConversationViaServer adds it after polling. */
  handoffAuthorModel?: HandoffAuthorAnswer;
  /** PAN-7121: the server removed the failed handoff's row. */
  removed?: boolean;
}

export class ForkServerError extends Error {}

export function isForkResultInProgress(conv: ForkResultConv): boolean {
  return conv.timedOut === true || (conv.forkStatus !== null && conv.forkStatus !== undefined && conv.forkStatus !== 'failed');
}

/**
 * Loopback base URL for the dashboard API. Mirrors the resolution used by other
 * CLI→server callers (`src/lib/agent-runtime.ts`): prefer an explicit override,
 * otherwise hit the local API on 127.0.0.1 over plain HTTP. We deliberately do
 * NOT fall back to `DASHBOARD_URL` (which can be the Traefik `https://overdeck.localhost`
 * origin) — a self-signed TLS hop would just make a loopback call fail.
 */
export function dashboardBaseUrl(): string {
  return (process.env['OVERDECK_DASHBOARD_URL'] || 'http://127.0.0.1:3011').replace(/\/$/, '');
}

/**
 * Poll a conversation until its fork pipeline finishes (forkStatus cleared) or
 * fails, or the deadline passes. Shared by a fresh fork/handoff and
 * `pan handoff start` (PAN-4499), which both need the same synchronous
 * "here are the final details" UX.
 */
export async function waitForForkPipeline(
  base: string,
  conv: ForkResultConv,
  { timeoutMs, pollMs }: { timeoutMs: number; pollMs: number },
): Promise<ForkResultConv> {
  const deadline = Date.now() + timeoutMs;
  let latest = conv;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    try {
      // PAN-7121 D11: poll by name; a removed row's numeric id can be reused.
      const g = await fetch(`${base}/api/conversations/${encodeURIComponent(conv.name)}`);
      if (g.status === 410 || g.status === 404) {
        const reason = g.status === 410 ? ((await g.json().catch(() => ({}))) as { error?: string }).error : undefined;
        return {
          ...latest,
          forkStatus: 'failed',
          forkError: reason ?? 'the new conversation no longer exists; see the dashboard log',
          removed: true,
          timedOut: false,
        };
      }
      if (!g.ok) continue;
      latest = (await g.json()) as ForkResultConv;
    } catch {
      continue;
    }
    const fs = latest.forkStatus;
    if (fs === null || fs === undefined || fs === 'failed') break;
  }
  const fs = latest.forkStatus;
  return {
    ...latest,
    timedOut: fs !== null && fs !== undefined && fs !== 'failed',
  };
}

export async function forkConversationViaServer(
  sourceName: string,
  opts: ForkViaServerOptions,
  { timeoutMs = 240_000, pollMs = 2_000 }: { timeoutMs?: number; pollMs?: number } = {},
): Promise<ForkResultConv> {
  const base = dashboardBaseUrl();
  const url = `${base}/api/conversations/${encodeURIComponent(sourceName)}/summary-fork`;

  const body: Record<string, unknown> = { forkMode: opts.forkMode };
  if (opts.localSummaryOnly) body['localSummaryOnly'] = true;
  if (opts.includeThinkingInSummary) body['includeThinkingInSummary'] = true;
  if (opts.model) body['model'] = opts.model;
  if (opts.effort) body['effort'] = opts.effort;
  if (opts.summaryModel) body['summaryModel'] = opts.summaryModel;
  if (opts.cwd) body['cwd'] = opts.cwd;
  if (opts.harness) body['harness'] = opts.harness;
  if (opts.summaryHarness) body['summaryHarness'] = opts.summaryHarness;
  if (opts.title) body['title'] = opts.title;
  if (opts.focus) body['focus'] = opts.focus;
  if (opts.issueId) body['issueId'] = opts.issueId;
  if (opts.role) body['role'] = opts.role;
  if (opts.projectKey) body['projectKey'] = opts.projectKey;
  if (opts.handoffAuthor) body['handoffAuthor'] = opts.handoffAuthor;
  if (opts.handoffAuthorModel) body['handoffAuthorModel'] = opts.handoffAuthorModel;
  if (opts.handoffAuthorHarness) body['handoffAuthorHarness'] = opts.handoffAuthorHarness;
  body['callerKind'] = opts.callerKind ?? verdictCallerFromEnv(process.env, readAncestorAgentIds).kind;
  if (opts.allowPrimary) body['allowPrimary'] = true;
  if (opts.skills?.length) body['skills'] = opts.skills;
  if (opts.packs?.length) body['packs'] = opts.packs;
  if (opts.hold) body['hold'] = true;
  if (opts.fresh) body['fresh'] = true;

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      // The server enforces a same-origin CSRF check on mutating requests. Send
      // an Origin matching the loopback API base, which is always in the
      // server's trusted-origin set (see routes/origin-validation.ts).
      // PAN-5849: who is asking, so the server records started_by (agent from a managed pane).
      headers: { 'content-type': 'application/json', origin: base, 'x-overdeck-sender': senderFromEnv().id },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new ForkServerError(
      `Could not reach the Overdeck dashboard at ${base}. Forks and handoffs are spawned by the dashboard server — start it with \`pan up\`. (${(err as Error).message})`,
    );
  }

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const j = (await res.json()) as { error?: string };
      if (j?.error) detail = j.error;
    } catch {
      /* non-JSON body — keep the status code */
    }
    throw new ForkServerError(`Fork request rejected: ${detail}`);
  }

  const created = (await res.json()) as { conversation?: ForkResultConv; handoffAuthorModel?: HandoffAuthorAnswer };
  const conv = created.conversation;
  if (!conv?.id) throw new ForkServerError('Dashboard did not return a conversation');
  opts.onCreated?.(conv);

  // The server runs the fork pipeline (author + spawn) asynchronously.
  return {
    ...(await waitForForkPipeline(base, conv, { timeoutMs, pollMs })),
    ...(created.handoffAuthorModel ? { handoffAuthorModel: created.handoffAuthorModel } : {}),
  };
}
