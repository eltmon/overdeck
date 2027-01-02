/**
 * PAN-6058: plan-usage account actions from the usage drill-in.
 *
 * - `POST /api/plan-usage/accounts/switch` `{ provider, accountKey }`: pin an
 *   account (`usage.preferred_accounts.<provider>` in config.yaml) so
 *   reset-first routing ranks it first, re-read the pool at once (at most
 *   20 s) and list the live conversations still on the old account.
 *   `accountKey: null` clears the pin ("Use automatic order").
 * - `POST /api/plan-usage/accounts/restart-sessions` `{ names }` (1–50):
 *   restart the named conversations that are idle (at a turn boundary), one
 *   at a time; busy ones are reported and never restarted, and names that
 *   are not live conversations come back as `gone`.
 * - `POST /api/plan-usage/accounts/sign-in` `{ provider, target }`: open a
 *   dashboard terminal running the CLI's own login (native) or CLIProxy's
 *   login (pool). Commands come from a fixed table; no request text reaches
 *   them. The answer sets the one-time `pan_codex_reauth` terminal cookie.
 * - `POST /api/plan-usage/accounts/native-swap` `{ provider, phase }`: the
 *   guided native swap. `begin` remembers the CLI login's identity (memory
 *   only, never returned); `finish` reads it again and answers `changed` plus
 *   the conversations still on the old login. Overdeck never writes a
 *   credential: the CLI's own login (the sign-in terminal) does.
 *
 * Every route here is admin-only: deliberately absent from ROUTE_SCOPES, so
 * agent, phone and connector tokens cannot switch accounts (D-9). A browser
 * must send a trusted Origin; `pan` carries the internal token. A peer
 * dashboard (plan-usage service not running here, no fixture) answers 409
 * (D-2a). In fixture mode every action answers from the fixture and touches
 * nothing real: no config write, no CLIProxy call, no conversation (D-12).
 */
import type { PlanUsageAccount, PlanUsageProvider, PlanUsageSnapshot } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/http';

import { getCliproxyBinary, getCliproxyConfigPath } from '../../../lib/cliproxy.js';
import { getPoolSnapshot } from '../../../lib/cliproxy-routing.js';
import { readClaudeAccountEmail } from '../../../lib/claude-auth.js';
import { readNativeCodexToken } from '../../../lib/plan-usage/codex.js';
import { isSessionAtTurnBoundary } from '../../../lib/agents/liveness.js';
import { sessionOwners } from '../../../lib/overdeck/conversation-clear-chain.js';
import { listLiveConversationSessions } from '../../../lib/overdeck/conversation-liveness.js';
import { resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { restartConversationSession } from '../../../lib/overdeck/conversation-restart-all.js';
import { listActiveConversations } from '../../../lib/overdeck/conversations.js';
import { savePreferredAccount } from '../../../lib/plan-usage/preferred-accounts.js';
import { peerWords } from '../../../lib/trial/shared-things.js';
import { jsonResponse } from '../http-helpers.js';
import { affectedConversations } from '../services/plan-usage-affected.js';
import { maskEmails } from '../services/plan-usage-redact.js';
import { clearCodexResetCreditsOverlay } from '../services/plan-usage-reset-credits.js';
import {
  getPlanUsageSnapshot,
  isPlanUsageFixtureMode,
  isPlanUsageServiceRunning,
  publishPlanUsageOverride,
  redactSnapshotEmails,
  refreshPlanUsage,
  refreshPoolNow,
} from '../services/plan-usage-service.js';
import { trialSignInRefusal } from '../services/trial-sign-in.js';
import { isHeadlessAuthHost, startAuthTerminal } from './codex-auth.js';
import { httpHandler } from './http-handler.js';
import { hasInternalToken, validateOrigin, type HeaderMap } from './origin-validation.js';

/** The longest a switch waits for the pool re-read before answering with the current snapshot. */
export const PLAN_USAGE_SWITCH_WAIT_MS = 20_000;

const CLAUDE_POOL_NOTE = 'Overdeck starts Claude models with the Claude Code sign-in, so the pool order applies to other CLIProxy clients.';

const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
});

/** Internal token, or a trusted browser Origin; null when allowed. */
function refuseOrigin(request: HttpServerRequest.HttpServerRequest): string | null {
  if (hasInternalToken(request.headers as HeaderMap)) return null;
  const check = validateOrigin(request);
  return check.ok ? null : check.error ?? 'Origin not allowed';
}

/** D-2a: only the dashboard that runs the plan-usage service (or a fixture-mode one) acts. */
function refusePeer(): HttpServerResponse.HttpServerResponse | null {
  if (isPlanUsageServiceRunning() || isPlanUsageFixtureMode()) return null;
  return jsonResponse({ error: peerWords('Plan usage runs on the primary dashboard only') }, { status: 409 });
}

function isProvider(value: unknown): value is 'claude' | 'codex' {
  return value === 'claude' || value === 'codex';
}

async function refreshPoolBounded(): Promise<PlanUsageSnapshot | null> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    handle = setTimeout(() => resolve(null), PLAN_USAGE_SWITCH_WAIT_MS);
  });
  try {
    return (await Promise.race([refreshPoolNow(), timeout])) ?? getPlanUsageSnapshot();
  } finally {
    clearTimeout(handle);
  }
}

/** Fixture mode: the switch as the fixture would show it, published as an override. */
function fixtureSwitch(snapshot: PlanUsageSnapshot, provider: 'claude' | 'codex', accountKey: string | null): PlanUsageSnapshot {
  const swap = (entry: PlanUsageProvider): PlanUsageProvider => {
    const target = entry.accounts.find((account) => account.key === accountKey);
    const firstRank = entry.accounts.find((account) => account.routingRank === 1);
    const rank = (account: PlanUsageAccount): number | null => {
      if (!target || !firstRank || target === firstRank) return account.routingRank;
      if (account === target) return 1;
      return account === firstRank ? target.routingRank : account.routingRank;
    };
    return {
      ...entry,
      preferredAccountKey: accountKey,
      activeAccountKey: provider === 'codex' ? accountKey ?? 'codex:native' : entry.activeAccountKey,
      accounts: entry.accounts.map((account) => ({ ...account, routingRank: rank(account) })),
    };
  };
  return publishPlanUsageOverride({
    ...snapshot,
    providers: snapshot.providers.map((entry) => (entry.id === provider ? swap(entry) : entry)),
  });
}

/** The unmasked pool key for a masked snapshot key, from the latest pool reading. */
function unmaskedPoolKey(provider: 'claude' | 'codex', maskedKey: string): string | null {
  const account = getPoolSnapshot()?.accounts.find((entry) =>
    entry.provider === provider && maskEmails(`${provider}:pool:${entry.name}`) === maskedKey);
  return account ? `${provider}:pool:${account.name}` : null;
}

const switchAccountRoute = HttpRouter.add(
  'POST',
  '/api/plan-usage/accounts/switch',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuseOrigin(request);
    if (refused) return jsonResponse({ error: refused }, { status: 403 });
    const body = (yield* readJsonBody) as { provider?: unknown; accountKey?: unknown } | undefined;
    const provider = body?.provider;
    const accountKey = body?.accountKey;
    if (!isProvider(provider) || (accountKey !== null && typeof accountKey !== 'string')) {
      return jsonResponse({ error: 'Expected { provider: "claude" | "codex", accountKey: string | null }' }, { status: 400 });
    }
    const peer = refusePeer();
    if (peer) return peer;
    const current = getPlanUsageSnapshot();
    if (current === null) return jsonResponse({ error: 'Plan usage is still loading' }, { status: 409 });
    const entry = current.providers.find((candidate) => candidate.id === provider);
    const account = accountKey === null ? null : entry?.accounts.find((candidate) => candidate.key === accountKey) ?? null;
    if (accountKey !== null && account === null) return jsonResponse({ error: 'No such account' }, { status: 404 });

    if (isPlanUsageFixtureMode()) {
      const snapshot = fixtureSwitch(current, provider, accountKey);
      return jsonResponse({ snapshot, changed: true, stillOnOld: [], note: null });
    }

    if (account !== null && entry?.activeAccountKey === account.key && entry.preferredAccountKey === account.key) {
      return jsonResponse({ snapshot: redactSnapshotEmails(current), changed: false, stillOnOld: [], note: null });
    }
    let saveKey: string | null = null;
    if (account !== null && account.isNative) {
      // Claude's native login has no pool copy to rank: clearing the pin is what selects it.
      saveKey = provider === 'claude' ? null : 'codex:native';
    } else if (account !== null) {
      // A pool row being re-read publishes `fetching`; its last reading still counts.
      const usable = account.status === 'ok' || (account.status === 'fetching' && account.windows.length > 0);
      if (!usable) {
        return jsonResponse({ error: account.error ?? 'This account cannot take traffic now' }, { status: 409 });
      }
      saveKey = unmaskedPoolKey(provider, account.key);
      if (saveKey === null) return jsonResponse({ error: 'Account list changed; refresh and try again' }, { status: 409 });
    }
    yield* Effect.promise(() => savePreferredAccount(provider, saveKey));
    const snapshot = yield* Effect.promise(() => refreshPoolBounded());
    const stillOnOld = yield* Effect.promise(() => affectedConversations(provider, 'pool'));
    const note = provider === 'claude' && accountKey !== null && !accountKey.endsWith(':native') ? CLAUDE_POOL_NOTE : null;
    return jsonResponse({ snapshot: snapshot ? redactSnapshotEmails(snapshot) : null, changed: true, stillOnOld, note });
  })),
);

/** A path for a single-quoted shell word; null when it holds a quote (never expected). */
function quoted(path: string): string | null {
  return path.includes("'") ? null : `'${path}'`;
}

/** The fixed sign-in command for a provider and target; null when a path cannot be quoted. */
export function signInCommand(provider: 'claude' | 'codex', target: 'native' | 'pool', headless: boolean): string | null {
  if (target === 'native') {
    if (provider === 'claude') return 'claude auth login --claudeai';
    return headless ? 'codex login --device-auth' : 'codex login';
  }
  const binary = quoted(getCliproxyBinary());
  const config = quoted(getCliproxyConfigPath());
  if (binary === null || config === null) return null;
  const login = provider === 'claude' ? '-claude-login' : headless ? '-codex-device-login' : '-codex-login';
  return `${binary} -config ${config} ${login} -no-browser`;
}

const signInRoute = HttpRouter.add(
  'POST',
  '/api/plan-usage/accounts/sign-in',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuseOrigin(request);
    if (refused) return jsonResponse({ error: refused }, { status: 403 });
    const body = (yield* readJsonBody) as { provider?: unknown; target?: unknown } | undefined;
    const provider = body?.provider;
    const target = body?.target;
    if (!isProvider(provider) || (target !== 'native' && target !== 'pool')) {
      return jsonResponse({ error: 'Expected { provider: "claude" | "codex", target: "native" | "pool" }' }, { status: 400 });
    }
    if (isPlanUsageFixtureMode()) return jsonResponse({ error: 'Sign-in is not available in fixture mode' }, { status: 409 });
    const peer = refusePeer();
    if (peer) return peer;
    const inTrial = target === 'native' ? yield* Effect.promise(() => trialSignInRefusal(provider, provider)) : null;
    if (inTrial !== null) return jsonResponse({ error: inTrial }, { status: 409 });
    const command = signInCommand(provider, target, isHeadlessAuthHost());
    if (command === null) return jsonResponse({ error: 'CLIProxy path cannot be quoted' }, { status: 500 });
    const { sessionName, cookie } = yield* Effect.promise(() => startAuthTerminal(command));
    return jsonResponse({ sessionName }, { headers: { 'Set-Cookie': cookie } });
  })),
);

/** How long a native-swap `begin` stays valid for its `finish`. */
export const NATIVE_SWAP_MAX_AGE_MS = 60 * 60_000;

/** The login each provider had at `begin`; memory only, never returned. */
const swapBaselines = new Map<'claude' | 'codex', { identity: string | null; at: number }>();

/** Test seam: forget every swap baseline. */
export function resetNativeSwapsForTests(): void {
  swapBaselines.clear();
}

/** The native CLI login's identity: Claude's email; Codex's account id or email ('api-key' in API-key mode). */
async function nativeIdentity(provider: 'claude' | 'codex'): Promise<string | null> {
  try {
    if (provider === 'claude') return await readClaudeAccountEmail();
    const token = await readNativeCodexToken();
    if (token === null) return null;
    return token.mode === 'api-key' ? 'api-key' : token.accountId ?? token.email;
  } catch {
    return null;
  }
}

const nativeSwapRoute = HttpRouter.add(
  'POST',
  '/api/plan-usage/accounts/native-swap',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuseOrigin(request);
    if (refused) return jsonResponse({ error: refused }, { status: 403 });
    const body = (yield* readJsonBody) as { provider?: unknown; phase?: unknown } | undefined;
    const provider = body?.provider;
    const phase = body?.phase;
    if (!isProvider(provider) || (phase !== 'begin' && phase !== 'finish')) {
      return jsonResponse({ error: 'Expected { provider: "claude" | "codex", phase: "begin" | "finish" }' }, { status: 400 });
    }
    if (isPlanUsageFixtureMode()) return jsonResponse({ error: 'Account swap is not available in fixture mode' }, { status: 409 });
    const peer = refusePeer();
    if (peer) return peer;
    if (phase === 'begin') {
      swapBaselines.set(provider, { identity: yield* Effect.promise(() => nativeIdentity(provider)), at: Date.now() });
      return jsonResponse({ ok: true });
    }
    const baseline = swapBaselines.get(provider);
    if (!baseline || Date.now() - baseline.at > NATIVE_SWAP_MAX_AGE_MS) {
      return jsonResponse({ error: 'Start the swap first' }, { status: 409 });
    }
    const identity = yield* Effect.promise(() => nativeIdentity(provider));
    const changed = identity !== null && identity !== baseline.identity;
    if (!changed) return jsonResponse({ changed: false, stillOnOld: [] });
    swapBaselines.delete(provider);
    // The banked Codex count belonged to the old login.
    if (provider === 'codex') clearCodexResetCreditsOverlay();
    void refreshPlanUsage({ manual: true }).catch(() => undefined);
    const stillOnOld = yield* Effect.promise(() => affectedConversations(provider, 'native'));
    return jsonResponse({ changed: true, stillOnOld });
  })),
);

const MAX_RESTART_NAMES = 50;

const restartSessionsRoute = HttpRouter.add(
  'POST',
  '/api/plan-usage/accounts/restart-sessions',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuseOrigin(request);
    if (refused) return jsonResponse({ error: refused }, { status: 403 });
    const body = (yield* readJsonBody) as { names?: unknown } | undefined;
    const names = body?.names;
    if (!Array.isArray(names) || names.length === 0 || names.length > MAX_RESTART_NAMES
      || !names.every((name): name is string => typeof name === 'string' && name !== '')) {
      return jsonResponse({ error: `Expected { names: string[] } with 1 to ${MAX_RESTART_NAMES} names` }, { status: 400 });
    }
    const peer = refusePeer();
    if (peer) return peer;
    if (isPlanUsageFixtureMode()) {
      return jsonResponse({ restarted: [], busy: [], gone: [], failed: [], note: 'Fixture mode: no conversation restarted' });
    }
    const live = yield* Effect.promise(() => listLiveConversationSessions());
    if (live === null) return jsonResponse({ error: 'Terminal backend did not answer; no conversation restarted' }, { status: 503 });
    const wanted = new Set(names);
    // One restart per live session, through its owner (PAN-4485); a superseded or dead row is gone.
    const owners = sessionOwners(listActiveConversations().filter((conv) =>
      !conv.archivedAt && live.has(conv.tmuxSession)));
    const byName = new Map(owners.filter((conv) => wanted.has(conv.name)).map((conv) => [conv.name, conv] as const));
    const result = { restarted: [] as string[], busy: [] as string[], gone: [] as string[], failed: [] as string[] };
    for (const name of new Set(names)) {
      const conv = byName.get(name);
      if (!conv) {
        result.gone.push(name);
      } else if (!isSessionAtTurnBoundary(conv.tmuxSession)) {
        result.busy.push(name);
      } else {
        const status = yield* Effect.promise(() => restartConversationSession(conv, { resolveSessionFile }));
        result[status].push(name);
      }
    }
    return jsonResponse(result);
  })),
);

export const planUsageAccountsRouteLayer = Layer.mergeAll(switchAccountRoute, restartSessionsRoute, signInRoute, nativeSwapRoute);
