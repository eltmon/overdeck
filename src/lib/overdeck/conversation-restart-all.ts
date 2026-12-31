import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { jsonResponse } from '../../dashboard/server/http-helpers.js';
import { markRespawnPending } from '../../dashboard/server/services/pending-respawn.js';
import { launchModelId } from '../model-validation.js';
import type { RuntimeName } from '../runtimes/types.js';
import { sessionOwners } from './conversation-clear-chain.js';
import { resolveConversationDeliveryMethod } from './conversation-delivery.js';
import { conversationLaunchContext } from './conversation-launch-context.js';
import { closeConversationPane, listLiveConversationSessions } from './conversation-liveness.js';
import {
  resolveAllowedHarness,
  spawnConversationSession,
  stopConversationRuntime,
  waitForConversationRuntimeReady,
} from './conversation-runtime.js';
import { listConversations, markConversationActive, setConversationHarness, type LegacyConversation as Conversation } from './conversations.js';
import { clearConversationStop } from './conversation-stop-marks.js';
import { conversationStarts } from './keyed-turns.js';
import { deliverMandatoryKimiResumeContext } from './resume-contract-delivery.js';

/**
 * Restart one live conversation: close its pane, respawn it (resuming the
 * session when its transcript exists), wait for harness readiness, deliver
 * kimi's resume context, and mark it active. PAN-6058 extracted it from the
 * restart-all loop so the plan-usage restart route restarts only the idle
 * conversations an account switch left on the old account.
 */
export async function restartConversationSession(
  conv: Conversation,
  deps: { resolveSessionFile: (conv: Conversation) => Promise<string | null> },
): Promise<'restarted' | 'failed'> {
  if (conv.awaitingStart) return 'failed'; // PAN-8169: its first start is still running; a second session would race it
  // PAN-8376: a resume of this session starts it too, so only one of the two runs at a time.
  return conversationStarts.run(conv.tmuxSession, () => restartSession(conv, deps));
}

async function restartSession(
  conv: Conversation,
  deps: { resolveSessionFile: (conv: Conversation) => Promise<string | null> },
): Promise<'restarted' | 'failed'> {
  // PAN-7431: resolved before the pane closes, so a refused harness leaves the live session alone.
  let harness: RuntimeName;
  const model = conv.model ? launchModelId(conv.model) : undefined; // PAN-8044: the row keeps its stored id
  try {
    harness = await resolveAllowedHarness(conv.harness, model);
  } catch (err: unknown) {
    console.error(`[conversations] Not restarting ${conv.name}; its session keeps running:`, err instanceof Error ? err.message : String(err));
    return 'failed';
  }
  const respawn = markRespawnPending(conv.tmuxSession);
  try {
    await closeConversationPane(conv.tmuxSession);
    const oldSessionId = conv.claudeSessionId;
    const sessionFileForResume = await deps.resolveSessionFile(conv);
    const canResume = !!oldSessionId && !!sessionFileForResume && existsSync(sessionFileForResume);
    await spawnConversationSession(conv.tmuxSession, conv.cwd, oldSessionId ?? randomUUID(), model, conv.effort ?? undefined, conv.issueId ?? undefined, canResume, harness, false, conversationLaunchContext(conv));
    if (harness === 'acp' || harness === 'opencode' || harness === 'grok' || harness === 'antigravity' || harness === 'kimi-code' || harness === 'muse' || harness === 'prime-agent') {
      await waitForConversationRuntimeReady(conv.tmuxSession, harness, 'respawn');
    }
    if (harness === 'kimi-code' && !conv.bareContext) {
      await deliverMandatoryKimiResumeContext(
        conv.tmuxSession, conv.cwd, resolveConversationDeliveryMethod(conv),
      );
    }
    setConversationHarness(conv.name, harness);
    markConversationActive(conv.name);
    clearConversationStop(conv.name); // PAN-5673: restarted, so no longer stopped on purpose
    return 'restarted';
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[conversations] Failed to restart ${conv.name}:`, msg);
    // PAN-1837 review fix: kimi-code needs the same teardown-on-failure as
    // acp — a failed capture must not leave a running tmux session with no
    // owned native identity presented as a healthy conversation.
    if (harness === 'acp' || harness === 'kimi-code' || harness === 'opencode' || harness === 'grok' || harness === 'antigravity' || harness === 'muse' || harness === 'prime-agent') await stopConversationRuntime(conv, conv.name);
    return 'failed';
  } finally {
    respawn.done();
  }
}

export async function handleConversationRestartAll(
  deps: { resolveSessionFile: (conv: Conversation) => Promise<string | null> },
): Promise<ReturnType<typeof jsonResponse>> {
  try {
    const allConvs = listConversations();
    const liveSessionNames = await listLiveConversationSessions();
    if (!liveSessionNames) return jsonResponse({ error: 'Terminal backend did not answer; no conversation restarted' }, { status: 503 });
    // PAN-4485: one restart per live session, through its owner
    const convs = sessionOwners(allConvs.filter((c) => !c.awaitingStart && liveSessionNames.has(c.tmuxSession)));
    const results: { name: string; model: string | null; status: string }[] = [];
    for (const conv of convs) {
      const status = await restartConversationSession(conv, deps);
      results.push({ name: conv.name, model: conv.model, status });
    }
    console.log(`[conversations] Restarted ${results.filter(r => r.status === 'restarted').length}/${convs.length} conversations`);
    return jsonResponse({ restarted: results.length, results });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[conversations] restart conversations failed:', msg);
    return jsonResponse({ error: 'Internal server error' }, { status: 500 });
  }
}
