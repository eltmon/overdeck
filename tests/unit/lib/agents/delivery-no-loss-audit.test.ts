/**
 * Delivery no-loss audit (PAN-3846, W7).
 *
 * Deletion gate for the four delivery-recovery patrols (W6): this fixture
 * enumerates every message-delivery call site and every delivery-recovery
 * affordance the pre-Phase-1 surface provided, and proves each has a home in
 * the confirmed-turn surface. It must pass BEFORE the patrol deletions land.
 *
 * 1. Call-site inventory: every `messageAgent(` / `deliverAgentMessage(` /
 *    `resumeAgent(` line under src/lib/cloister, src/cli, src/dashboard/server
 *    (tests excluded), snapshotted below. The test re-scans the tree at run
 *    time (fs, no shell) and fails on any call site not in the snapshot, so
 *    the list stays current — a new delivery path cannot slip in unaudited.
 * 2. Scenario fixtures: the confirmed-turn outcomes every caller relies on.
 * 3. Parked-issue fixture: a confirmed delivery clears the
 *    feedback_delivery_needs_you escalation the retired patrol used to clear.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const SRC_ROOT = resolve(__dirname, '../../../../src');
const SCAN_ROOTS = ['lib/cloister', 'cli', 'dashboard/server'];
const CALL_SITE_RE = /messageAgent\(|deliverAgentMessage\(|resumeAgent\(/;

/** Snapshot produced with:
 * grep -rn "messageAgent(\|deliverAgentMessage(\|resumeAgent(" src/lib/cloister src/cli src/dashboard/server --include=*.ts | grep -v __tests__
 * normalized to `path|trimmed line`. Regenerated after the PAN-3917 cut. */
const KNOWN_CALL_SITES = new Set([
  'cli/commands/recover.ts|const result = await resumeAgent(agentId, undefined, {',
  'cli/commands/resume.ts|const result = await resumeAgent(id, undefined, { allowHost: options.host === true, compact: options.compact === true });',
  'cli/commands/tell.ts|const outcome = await messageAgent(agentId, message, \'pan-tell\', {',
  'cli/commands/unpause.ts|const result = await resumeAgent(agentId);',
  'dashboard/server/pending-feedback.ts|* dies after writing feedback and before messageAgent() completes, startup',
  'dashboard/server/routes/agents/lifecycle-restart.ts|console.log(`[agents/resume] ${id} dispatching resumeAgent() with opts=${JSON.stringify(resumeOpts)}`);',
  'dashboard/server/routes/agents/lifecycle-restart.ts|const result = yield* Effect.promise(() => origin.run(() => resumeAgent(id, message, resumeOpts)));',
  'dashboard/server/routes/agents/lifecycle-stop.ts|.then(({ resumeAgent }) => resumeAgent(id))',
  // PAN-4292: a dashboard steer passes { steer: true }. PAN-7868: a leading /<skill> goes out in the
  // harness's own form; when that cannot be decided, the message goes out as typed.
  'dashboard/server/routes/agents/messaging.ts|const outcome = await messageAgent(id, await inAgentSkillForm(id, message), label, { ...(options.steer ? { steer: true } : {}), sender: options.from.sender });',
  'dashboard/server/routes/agents/messaging.ts|const outcome = yield* Effect.promise(() => messageAgent(id, pokeMsg, \'internal\', { sender: from.caller.sender }));',
  // PAN-3960: a live planner's user message goes through the backend-aware
  // delivery door (it was a raw tmux sendKeys, which cannot reach a Herdr pane).
  'dashboard/server/routes/misc/planning.ts|const delivery = await deliverAgentMessage(sessionName, message, \'planning user message\');',
  // PAN-4383: the answer route delivers a transcript AskUserQuestion answer and,
  // for a `pan ask` decision, an operator-decision answer (appended to the
  // journal only when this delivery returns ok).
  'dashboard/server/routes/agents/permissions.ts|const result = await deliverAgentMessage(id, message, \'operator-decision-answer\');',
  // PAN-5111: keeps the result so the push history notes the answer only after a confirmed delivery.
  'dashboard/server/routes/agents/permissions.ts|const delivery = await deliverAgentMessage(id, message, \'ask-user-question-answer\');',
  'dashboard/server/routes/linear-mcp-auth.ts|yield* Effect.promise(() => messageAgent(',
  'dashboard/server/routes/specialists/legacy-routes.ts|await messageAgent(workAgentId, rebaseMsg);',
  'dashboard/server/routes/workspaces.ts|await messageAgent(agentId, message);',
  'dashboard/server/routes/workspaces/merge-strike.ts|assertDelivered(agentId, await messageAgent(agentId, rebaseMsg));',
  'dashboard/server/services/agent-spawner.ts|await messageAgent(agentId, msg);',
  // PAN-7201: the operator's answer to an agent's question; a failed delivery opens the question again.
  'dashboard/server/services/agent-questions.ts|const result = await deliverAgentMessage(asker.id, message, \'agent-question-answer\', undefined, { sender: senderFromEnv({}) });',
  // PAN-7797: the result of a sign-in that the agent does not wait for; a failed delivery is logged, and sign_in_wait still answers it.
  'dashboard/server/services/sign-ins.ts|await messageAgent(request.agentId, text, \'sign-in\', { dedupKey: request.id });',
  // PAN-6363: bot task report/expiry delivered to the sending agent; any outcome but delivered is held and retried.
  'dashboard/server/services/bot-tasks.ts|const outcome = await deps.messageAgent(task.senderId, message, BOT_TASK_REPORT_CALLER);',
  // PAN-5342: Resume all on the shutdown offer resumes each agent the drain
  // stopped; a refused or failed resume stays listed as failed in the offer.
  // PAN-5803: agents offered after a backend or unclean restart resume with cause system.
  'dashboard/server/services/backend-restart-recovery.ts|resumeAgent: async (agentId, message, opts) => (await import(\'../../../lib/agents/resume.js\')).resumeAgent(agentId, message, opts),',
  'dashboard/server/services/backend-restart-recovery.ts|const result = await deps.resumeAgent(agentId, undefined, { resumeCause: current.cause === \'shutdown\' ? \'operator\' : \'system\' });',
  // PAN-6352: the account-switch move resumes a stopped stranded agent with no message (FR-9).
  'dashboard/server/services/claude-account-sessions.ts|resumeAgent: async (agentId) => (await import(\'../../../lib/agents/resume.js\')).resumeAgent(agentId),',
  'dashboard/server/services/claude-account-sessions.ts|const resumed = await deps.resumeAgent(row.key);',
  // PAN-6360 D-3: the continue note to a conversation moved after a refusal; a failed
  // delivery is logged, and the refused turn's message is already in the resumed history.
  'dashboard/server/services/claude-account-sessions.ts|const delivery = await deliverAgentMessage(conv.tmuxSession, message, \'claude-account-refusal-redrive\', resolveConversationDeliveryMethod(conv));',
  // PAN-5856: the continue message after the usage-limit menu is answered; success only
  // when delivered, and only a refusal before typing is retried (never a possible duplicate).
  'dashboard/server/services/usage-limit-hold.ts|const outcome = await messageAgent(agentId, text, \'usage-limit-resume\');',
  // PAN-7866: one checkpoint request per deadline; a failed delivery is stored on the reservation and tried three times.
  'lib/cloister/budget-checkpoint.ts|deliverAgentMessage(agentId, message, \'deacon-lite:requestBudgetCheckpoints\'));',
  // PAN-3965: the generic CI-failure message reads the delivery outcome; a CI
  // test-gate failure goes through the verification door (verification-escalation).
  'lib/cloister/ci-failure-feedback.ts|const outcome = await messageAgent(agentId, message, \'internal\', {});',
  // PAN-5354: deacon-lite resumes a crashed work agent once its gates pass; a
  // refused or failed resume raises one Needs-you item and is not retried.
  'lib/cloister/crashed-work-resume.ts|resumeAgent: async (agentId) => (await import(\'../agents/resume.js\')).resumeAgent(agentId, undefined, { resumeCause: \'system\' }),',
  'lib/cloister/crashed-work-resume.ts|result = await deps.resumeAgent(agent.id);',
  'lib/cloister/deacon-api-recovery.ts|await deliverAgentMessage(pane.agentId, CONTINUE_MSG, \'deacon-lite:checkApiErrorAgents\');',
  // PAN-6963: checkStuckWorkAgents moved out of deacon-lite.ts; its nudge is advisory and hourly.
  'lib/cloister/stuck-work-nudge.ts|await deliverAgentMessage(agent.id, message, \'deacon-lite:checkStuckWorkAgents\');',
  // PAN-7335: one advisory reminder to a reviewer that stopped without a verdict; it is journaled first, and a failed send is logged.
  'lib/cloister/reviewer-reminder.ts|send: (agentId, message) => deliverAgentMessage(agentId, message, \'deacon-lite:remindReviewersWithoutVerdict\'),',
  // PAN-5667: the Flywheel watchdog nudges a stalled loop with /pan-flywheel. A
  // failed delivery is logged to the activity feed and deacon.log, and the same
  // stall is nudged again 20 minutes later.
  'lib/cloister/flywheel-watchdog.ts|const delivery = await deliverAgentMessage(FLYWHEEL_CONVERSATION_SESSION, FLYWHEEL_SKILL_COMMAND, CALLER);',
  // PAN-6956: the startable-item watch tells a ticking Flywheel loop about an
  // order-book item it left unstarted for 30 minutes. A failed delivery is
  // logged to deacon.log and not retried; the next tick's miss raises a
  // needs-you row instead.
  'lib/cloister/closed-issue-stop.ts|const delivery = await deliverAgentMessage(session, message, \'closed-issue-reaper\');',
  'lib/cloister/flywheel-startable-watch.ts|const delivery = await deliverAgentMessage(FLYWHEEL_CONVERSATION_SESSION, message, CALLER);',
  // PAN-7274: the Flywheel hears about feedback that reached nobody before the
  // operator does. A failed delivery is logged and not retried: the operator's
  // needs-you row follows 10 minutes later either way.
  'lib/cloister/undelivered-feedback-patrol.ts|const delivery = await deliverAgentMessage(FLYWHEEL_CONVERSATION_SESSION, message, CALLER);',
  'lib/cloister/deacon-swarm-completion.ts|await messageAgent(',
  'lib/cloister/deacon-swarm.ts|sendStallEvent: (agentId, message) => messageAgent(agentId, message, \'deacon:swarm-stall\'),',
  // PAN-7272: tells the author of a merge that main is red; undelivered, the merge is still named in the Needs you entry.
  "dashboard/server/services/red-main.ts|return (await (await messaging).messageAgent(session, message, 'red-main')).delivered;",
  // PAN-7222: tells the live conversation in a worktree why its pull request gets no review; undelivered, it is a PR comment and a Needs you.
  "lib/cloister/follow-up-pr.ts|if ((await messageAgent(session, text, 'pr-adoption')).delivered) return conversation.name;",
  'lib/cloister/feedback-target.ts|const result = await resumeAgent(agentId);',
  'lib/cloister/preemption.ts|const result = await resumeAgent(agent.id);',
  'lib/cloister/preemption.ts|const result = await resumeAgent(agentId);',
  'lib/cloister/review-agent.ts|const resumeResult = await resumeAgent(reviewAgentId, prompt);',
  // #4134: synthesis recovery resumes a confirmed-dead review parent with the
  // synthesis prompt; a refused resume is returned as a failed recovery.
  'lib/cloister/review-synthesis-recovery.ts|const resumed = await resumeAgent(parentId, prompt);',
  'lib/cloister/review-convoy.ts|await messageAgent(params.synthesisAgentId, `REVIEWER_FAILED ${subRole} ${result.error ?? result.message}`);',
  'lib/cloister/review-convoy.ts|const resumeResult = await resumeAgent(reviewerAgent, prompt);',
  'lib/cloister/review-verdict-feedback.ts|deliveryOutcome = await messageAgent(',
  'lib/cloister/review-verdict-feedback.ts|deliveryOutcome = await messageAgent(target.agentId, message, \'review-verdict\', {',
  // PAN-7580: `deliverRepair` also carries the question about a workflow file (merge-refusal-repair.ts); there an
  // unaccepted delivery journals merge.refusal-escalated, which raises Needs-you.
  'lib/cloister/conflict-repair.ts|return await messageAgent(agentId, prompt, source, { owesRework: true, feedbackRedelivery: true, dedupKey });',
  'lib/cloister/conflict-repair.ts|return messageAgent(agentId, prompt, source, { owesRework: true, feedbackRedelivery: true });',
  // PAN-4773: CodeRabbit findings are keyed per review, with conflict repair's unkeyed fallback;
  // approved feedback owes no rework and never raises Needs-you (PAN-6464).
  'lib/cloister/coderabbit-feedback.ts|return await messageAgent(agentId, message, SOURCE, { owesRework: stage === \'rework\', feedbackRedelivery: true, dedupKey });',
  'lib/cloister/coderabbit-feedback.ts|return messageAgent(agentId, message, SOURCE, { owesRework: stage === \'rework\', feedbackRedelivery: true });',
  // PAN-4451: blocker wake is keyed per declaration, with conflict repair's unkeyed fallback;
  // an unaccepted delivery raises Needs-you and journals blocked.woken 'unreachable'.
  'lib/cloister/blocker-wake.ts|return await messageAgent(agentId, prompt, SOURCE, { owesRework: true, feedbackRedelivery: true, dedupKey });',
  'lib/cloister/blocker-wake.ts|return messageAgent(agentId, prompt, SOURCE, { owesRework: true, feedbackRedelivery: true });',
  'lib/cloister/service-reactive.ts|await (await import(\'../agents/messaging.js\')).messageAgent(',
  'lib/cloister/specialists-feedback.ts|await messageAgent(agentSession, msg, \'specialist-feedback\');',
  'lib/cloister/swarm-foreman.ts|await deps.messageAgent(agentId, options.prompt ?? `Continue managing ${issue} as its swarm foreman. Run pan swarm status ${issue} --json before acting.`, \'pan-swarm\');',
  // PAN-4030: UAT feedback is keyed per failing anchor, with review's unkeyed fallback for ACP/Channels.
  'lib/cloister/uat-failure-feedback.ts|return await messageAgent(agentId, message, \'internal\', dedupKey ? { ...baseOpts, dedupKey } : baseOpts);',
  'lib/cloister/uat-failure-feedback.ts|return messageAgent(agentId, message, \'internal\', baseOpts);',
  // PAN-3965: verification feedback delivery moved to verification-escalation, shared with the CI test gate.
  'lib/cloister/verification-escalation.ts|outcome = await messageAgent(target.agentId, message, \'internal\', { owesRework: true, feedbackRedelivery: true });',
  // PAN-3705 follow-up: verification PASS is told to the work agent (no rework owed, no needs-you).
  'lib/cloister/verification-runner.ts|const outcome = await messageAgent(target.agentId, message, \'internal\');',
  // PAN-4943: PR watch notifications, agentKind 'agent' (D-7). A failed delivery is logged, not retried.
  'dashboard/server/services/pull-request-watch-notifier.ts|const outcome = await messageAgent(agentId, text, \'pr-watch\', { dedupKey });',
  // PAN-6149, PAN-6507: a tracker reply or mention reaches the running agent once, keyed
  // <provider>:<event id>, with review's unkeyed fallback; for Linear the follower posts "Sent", "saved in the dashboard" or the delivery error.
  'dashboard/server/services/delegation-agents.ts|outcome = await messageAgent(agentId, message, caller, { dedupKey });',
  'dashboard/server/services/delegation-agents.ts|outcome = await messageAgent(agentId, message, caller, {});',
  'dashboard/server/services/delegation-agents.ts|(await import(\'../../../lib/agents/messaging.js\')).messageAgent(agentId, message, caller, opts.dedupKey === undefined ? {} : { dedupKey: opts.dedupKey });',
  // PAN-7865: an acceptance follow-up is recorded before delivery, with conflict repair's unkeyed fallback; the
  // outcome is stored beside the record and shown at the failed check, and an unknown one is never retried by an agent.
  'lib/cloister/acceptance-follow-up.ts|outcome = await d.messageAgent(target, message, CALLER, { sender, dedupKey: `acceptance-follow-up:${projectKey}:${issueId}:${number}` });',
  'lib/cloister/acceptance-follow-up.ts|outcome = await d.messageAgent(target, message, CALLER, { sender });',
]);

function* walkTs(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '__tests__') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      yield* walkTs(full);
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) {
      yield full;
    }
  }
}

describe('delivery call-site inventory (W7 no-loss audit)', () => {
  it('finds no message-delivery call site missing from the audited list', () => {
    const unknown: string[] = [];
    for (const root of SCAN_ROOTS) {
      for (const file of walkTs(join(SRC_ROOT, root))) {
        const rel = relative(SRC_ROOT, file);
        const lines = readFileSync(file, 'utf-8').split('\n');
        for (const line of lines) {
          if (!CALL_SITE_RE.test(line)) continue;
          const key = `${rel}|${line.trim()}`;
          if (!KNOWN_CALL_SITES.has(key)) unknown.push(key);
        }
      }
    }
    expect(unknown).toEqual([]);
  });
});

const mocks = vi.hoisted(() => ({
  getAgentState: vi.fn(),
  getAgentRuntimeStateSync: vi.fn(),
  deliverAgentMessage: vi.fn(),
  sessionExists: vi.fn(),
  listPaneValues: vi.fn(),
  waitForAgentIdle: vi.fn(),
  getCodexAppServerStatus: vi.fn(),
  appendOperatorInterventionEvent: vi.fn(),
  logAgentLifecycle: vi.fn(),
  resumeAgent: vi.fn(),
  getLatestSessionId: vi.fn(),
  captureTranscriptUserRecordSnapshot: vi.fn(),
  probeTranscriptSince: vi.fn(),
  captureSidechainOffsets: vi.fn(),
  probeSidechainsSince: vi.fn(),
  hasAgentRuntimeInSubtree: vi.fn(),
  surfaceIssueFeedbackNeedsYou: vi.fn(),
  resolveIssueFeedbackTarget: vi.fn(),
  writeFeedbackFile: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(),
  findVerdictReport: vi.fn(),
  getReviewStatusSync: vi.fn(() => null),
  // Dispatch slot for messageAgent: scenario fixtures route to the real
  // implementation; the caller-escalation fixtures substitute a failure.
  messageAgentDispatch: vi.fn(),
  realMessageAgent: undefined as undefined | ((...args: unknown[]) => Promise<unknown>),
}));

// PAN-4268: the selector check reads a real pane; these fixtures have none.
// PAN-6360: the account-move seam reads real files; nothing in these scenarios is stranded.
vi.mock('../../../../src/lib/claude-account-use.js', () => ({
  ensureOnCurrentClaudeAccount: async () => ({ outcome: 'not-stranded' }),
}));

vi.mock('../../../../src/lib/agents/input-target.js', () => ({
  ensureMainInputTarget: vi.fn(async () => ({ ok: true, check: 'no-selector' })),
}));

vi.mock('../../../../src/lib/agents/messaging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/agents/messaging.js')>();
  mocks.realMessageAgent = actual.messageAgent as (...args: unknown[]) => Promise<unknown>;
  return {
    ...actual,
    messageAgent: (...args: unknown[]) => mocks.messageAgentDispatch(...args),
  };
});

vi.mock('../../../../src/lib/agents/agent-state.js', () => ({
  getAgentDir: (agentId: string) => `/tmp/${agentId}`,
  getAgentResumeGateBlockReason: (state: { paused?: boolean; troubled?: boolean; stoppedByUser?: boolean }) => {
    if (state.paused) return { reason: 'agent is paused' };
    if (state.troubled) return { reason: 'agent is troubled' };
    if (state.stoppedByUser) return { reason: 'agent was stopped by the user' };
    return undefined;
  },
  // Mirrors the real PAN-2668 policy: a completed handoff that owes rework
  // clears the stoppedByUser gate for pipeline feedback.
  decideResumeGate: (
    block: { reason?: string } | undefined,
    _source?: string,
    context?: { hasCompletedHandoff?: boolean; owesRework?: boolean },
  ) => {
    if (!block) return { decision: 'proceed', clearStoppedByUser: false };
    if (context?.hasCompletedHandoff && context?.owesRework) {
      return { decision: 'proceed', clearStoppedByUser: true };
    }
    return { decision: 'block', reason: block.reason, clearStoppedByUser: false };
  },
  getAgentState: mocks.getAgentState,
  markAgentRunning: vi.fn(),
  saveAgentStateSync: vi.fn(),
}));

vi.mock('../../../../src/lib/agents/runtime-state.js', () => ({
  getAgentRuntimeStateSync: mocks.getAgentRuntimeStateSync,
}));

vi.mock('../../../../src/lib/agents/identity.js', () => ({
  clearReadySignal: vi.fn(),
  normalizeAgentId: (agentId: string) => agentId,
  waitForAgentIdle: mocks.waitForAgentIdle,
}));

vi.mock('../../../../src/lib/agents/delivery.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/agents/delivery.js')>();
  return {
    ...actual,
    deliverAgentMessage: mocks.deliverAgentMessage,
    deliverMessageWithTranscriptConfirmation: (args: Record<string, unknown>) =>
      actual.deliverMessageWithTranscriptConfirmation({
        ...args,
        deliver: mocks.deliverAgentMessage,
      } as Parameters<typeof actual.deliverMessageWithTranscriptConfirmation>[0]),
    resilientDeliveryMethod: (method: unknown) => method,
  };
});

vi.mock('../../../../src/lib/transcript-landing.js', () => ({
  captureTranscriptUserRecordSnapshot: mocks.captureTranscriptUserRecordSnapshot,
  probeTranscriptSince: mocks.probeTranscriptSince,
  captureSidechainOffsets: mocks.captureSidechainOffsets,
  probeSidechainsSince: mocks.probeSidechainsSince,
}));

vi.mock('../../../../src/lib/tmux.js', () => ({
  createSession: vi.fn(),
  killSession: vi.fn(),
  listPaneValues: mocks.listPaneValues,
  sessionExists: mocks.sessionExists,
}));

// PAN-3849: the liveness oracle's process probe lives here now; the fixture's
// hasAgentRuntimeInSubtree flag drives it (true → pid 4242, false → missing).
vi.mock('../../../../src/lib/agents/runtime-pid-probe.js', () => ({
  findAgentRuntimePidInSubtree: async (...args: unknown[]) => ((await mocks.hasAgentRuntimeInSubtree(...args)) ? 4242 : null),
  findAgentRuntimePidInSubtreeSync: () => null,
}));

vi.mock('../../../../src/lib/agents/runtime-command.js', () => ({
  claudeSystemPromptFiles: vi.fn(),
  getCodexLauncherFields: vi.fn(),
  getOhmypiLauncherFields: vi.fn(),
  getRoleRuntimeBaseCommand: vi.fn(),
  hasAgentRuntimeInSubtree: mocks.hasAgentRuntimeInSubtree,
  getCodexAppServerStatus: mocks.getCodexAppServerStatus,
  waitForPromptReady: vi.fn(),
}));

vi.mock('../../../../src/lib/agents/activity.js', () => ({
  getLatestSessionId: mocks.getLatestSessionId,
}));

vi.mock('../../../../src/lib/agents/supervisor-channels.js', () => ({
  buildResumeMessageForAgent: vi.fn(),
  markKickoffRedelivered: vi.fn(),
  prepareSupervisorForRelaunch: vi.fn(),
}));

vi.mock('../../../../src/lib/operator-interventions.js', () => ({
  appendOperatorInterventionEvent: mocks.appendOperatorInterventionEvent,
}));

vi.mock('../../../../src/lib/activity-logger.js', () => ({
  emitActivityEntry: vi.fn(),
}));

vi.mock('../../../../src/lib/persistent-logger.js', () => ({
  logAgentLifecycle: mocks.logAgentLifecycle,
}));

vi.mock('../../../../src/lib/review-status.js', () => ({
  clearFeedbackDeliveryStuck: vi.fn(),
  getReviewStatusSync: mocks.getReviewStatusSync,

  // PAN-3903: the pipeline read door's bulk read; falls back to the cache map.
  getReviewStatusesSync: () => ({}),
}));


vi.mock('../../../../src/lib/providers.js', () => ({
  clearCredentialFileAuth: vi.fn(),
  getProviderForModel: vi.fn(),
  setupCredentialFileAuth: vi.fn(),
}));

vi.mock('../../../../src/lib/launcher-generator.js', () => ({
  generateLauncherScript: vi.fn(),
}));

vi.mock('../../../../src/lib/child-env.js', () => ({
  BLANKED_PROVIDER_ENV: {},
}));

vi.mock('../../../../src/lib/session-rotation.js', () => ({
  ALLOW_SESSION_ROTATION_ON_RESUME: false,
}));

vi.mock('../../../../src/lib/agents.js', () => ({
  assertWorkspaceStackHealthyForSpawn: vi.fn(),
  resumeAgent: mocks.resumeAgent,
}));

vi.mock('../../../../src/lib/agents/provider-env.js', () => ({
  getProviderEnvForModel: vi.fn(),
  getProviderExportsForModel: vi.fn(),
}));

vi.mock('../../../../src/lib/projects.js', () => ({
  resolveProjectFromIssueSync: mocks.resolveProjectFromIssueSync,
}));

vi.mock('../../../../src/lib/cloister/feedback-target.js', () => ({
  resolveIssueFeedbackTarget: mocks.resolveIssueFeedbackTarget,
  surfaceIssueFeedbackNeedsYou: mocks.surfaceIssueFeedbackNeedsYou,
}));

vi.mock('../../../../src/lib/cloister/feedback-writer.js', () => ({
  writeFeedbackFile: mocks.writeFeedbackFile,
}));

vi.mock('../../../../src/lib/cloister/review-verdict-report.js', () => ({
  findVerdictReport: mocks.findVerdictReport,
}));

import { Effect } from 'effect';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { messageAgent } from '../../../../src/lib/agents/messaging.js';

describe('W7 scenario fixtures: confirmed-turn delivery outcomes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.messageAgentDispatch.mockImplementation((...args: unknown[]) => mocks.realMessageAgent!(...args));
    mocks.getAgentRuntimeStateSync.mockReturnValue({ state: 'idle', lastActivity: new Date().toISOString() });
    mocks.sessionExists.mockReturnValue(Effect.succeed(true));
    mocks.listPaneValues.mockResolvedValue(['4242\t0']);
    mocks.waitForAgentIdle.mockResolvedValue(true);
    mocks.deliverAgentMessage.mockResolvedValue({ ok: true });
    mocks.resumeAgent.mockResolvedValue({ success: true, messageDelivered: true });
    mocks.getLatestSessionId.mockImplementation((agentId, options) =>
      options?.getAgentState?.(agentId)?.sessionId);
    mocks.captureTranscriptUserRecordSnapshot.mockResolvedValue({
      sessionFile: '/tmp/session.jsonl',
      userRecordCount: 0,
      fileSize: 0,
      readOffset: 0,
    });
    mocks.probeTranscriptSince.mockResolvedValue({ matchedUserRecord: false, realAssistantTurnCount: 0 });
    mocks.captureSidechainOffsets.mockResolvedValue(new Map());
    mocks.probeSidechainsSince.mockResolvedValue(null);
    mocks.getCodexAppServerStatus.mockRejectedValue(new Error('no app-server'));
    mocks.hasAgentRuntimeInSubtree.mockResolvedValue(true);
  });

  afterEach(() => {
    rmSync('/tmp/agent-pan-3679', { recursive: true, force: true });
    rmSync('/tmp/agent-pan-3846', { recursive: true, force: true });
  });

  describe('(a) idle Claude Code session whose transcript grows', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      mocks.getAgentState.mockReturnValue({
        id: 'agent-pan-3846',
        issueId: 'PAN-3846',
        status: 'running',
        workspace: '/repo',
        harness: 'claude-code',
        sessionId: 'session-3846',
      });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('delivers with the turn confirmed', async () => {
      // Transcript grows: the probe sees the message as a new turn. (The
      // second-poll retry granularity is covered by message-agent.test.ts,
      // which exercises the same primitive in its own harness.)
      mocks.probeTranscriptSince.mockResolvedValue({ matchedUserRecord: true, realAssistantTurnCount: 0 });

      const promise = messageAgent('agent-pan-3846', 'review feedback', 'internal');
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(promise).resolves.toEqual({
        delivered: true,
        queuedToMail: true,
        confirmed: true,
        inputTarget: 'main',
      });
    });
  });

  describe('(b) session whose transcript never grows', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      mocks.getAgentState.mockReturnValue({
        id: 'agent-pan-3846',
        issueId: 'PAN-3846',
        status: 'running',
        workspace: '/repo',
        harness: 'claude-code',
        sessionId: 'session-3846',
      });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('returns delivered:false so the caller escalates', async () => {
      const promise = messageAgent('agent-pan-3846', 'review feedback', 'internal');
      await vi.advanceTimersByTimeAsync(70_000);
      const outcome = await promise;
      expect(outcome.delivered).toBe(false);
      expect(outcome.confirmed).toBe(false);
      expect(outcome.reason).toContain('no turn appeared');
    });
  });

  it('(c) dead pane never reports delivered', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-3846',
      issueId: 'PAN-3846',
      status: 'running',
      workspace: '/repo',
      harness: 'claude-code',
      sessionId: 'session-3846',
    });
    mocks.listPaneValues.mockResolvedValue(['4242']);
    mocks.hasAgentRuntimeInSubtree.mockResolvedValue(false);
    mocks.resumeAgent.mockResolvedValue({ success: false, error: 'session not found' });

    const outcome = await messageAgent('agent-pan-3846', 'review feedback', 'internal')
      .then(
        (o) => ({ kind: 'outcome' as const, delivered: o.delivered }),
        (err: unknown) => ({ kind: 'threw' as const, message: err instanceof Error ? err.message : String(err) }),
      );

    if (outcome.kind === 'outcome') {
      expect(outcome.delivered).toBe(false);
    } else {
      expect(outcome.message).toContain('session is dead and resume failed');
    }
  });

  it('(d) stoppedByUser with a completion marker and owesRework clears the gate and resumes (PAN-2668)', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-3846',
      issueId: 'PAN-3846',
      status: 'stopped',
      stoppedByUser: true,
      workspace: '/repo',
      harness: 'claude-code',
    });
    mkdirSync('/tmp/agent-pan-3846', { recursive: true });
    writeFileSync('/tmp/agent-pan-3846/completed', new Date().toISOString());

    const outcome = await messageAgent('agent-pan-3846', 'review feedback', 'internal', { owesRework: true });

    expect(mocks.resumeAgent).toHaveBeenCalledWith('agent-pan-3846', 'review feedback');
    expect(outcome.delivered).toBe(true);
    expect(existsSync('/tmp/agent-pan-3846/completed')).toBe(true);
  });

  it('(e) paused agent is not delivered, with the pause reason', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-3846',
      issueId: 'PAN-3846',
      status: 'stopped',
      workspace: '/repo',
      paused: true,
    });

    await expect(messageAgent('agent-pan-3846', 'review feedback', 'internal')).resolves.toEqual({
      delivered: false,
      queuedToMail: true,
      reason: 'agent is paused',
    });
    expect(mocks.resumeAgent).not.toHaveBeenCalled();
  });

  describe('parked-issue fixture: a confirmed feedback redelivery is the exit (W7 step 3)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      // PAN-3917: the feedback_delivery_needs_you escalation lived on the
      // deleted review_status row, so there is no flag left to clear. What the
      // eight parked issues (PAN-3679, 3677, 3685, 3689, 3690, 3740, 3810,
      // 3814) needed is what survives: the redelivery itself is confirmed.
      mocks.getAgentState.mockReturnValue({
        id: 'agent-pan-3679',
        issueId: 'PAN-3679',
        status: 'running',
        workspace: '/repo',
        harness: 'claude-code',
        sessionId: 'session-3679',
      });
      mocks.probeTranscriptSince.mockResolvedValue({ matchedUserRecord: true, realAssistantTurnCount: 0 });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('confirms the turn for a feedback redelivery', async () => {
      const promise = messageAgent('agent-pan-3679', 'review feedback', 'internal', { owesRework: true, feedbackRedelivery: true });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(promise).resolves.toEqual({
        delivered: true,
        queuedToMail: true,
        confirmed: true,
        inputTarget: 'main',
      });
    });
  });
});

describe('W7 caller escalation fixtures (scenario b callers)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveProjectFromIssueSync.mockReturnValue(undefined);
    mocks.resolveIssueFeedbackTarget.mockResolvedValue({ agentId: 'agent-pan-3846' });
    mocks.surfaceIssueFeedbackNeedsYou.mockResolvedValue(undefined);
    mocks.writeFeedbackFile.mockResolvedValue({ success: true, filePath: '/tmp/feedback.md' });
  });

  it('uat-failure-feedback surfaces a needs-you when delivery is not confirmed', async () => {
    mocks.messageAgentDispatch.mockResolvedValue({
      delivered: false,
      queuedToMail: true,
      confirmed: false,
      reason: 'message was injected but no turn appeared in transcript session-1 within the confirmation window (2 attempts)',
    });
    const { relayUatFailureFeedback } = await import('../../../../src/lib/cloister/uat-failure-feedback.js');

    const result = await relayUatFailureFeedback({
      issueId: 'PAN-3846',
      uatNotes: 'login flow broken',
      workspacePath: '/tmp/ws',
    });

    expect(result.agentMessageSent).toBe(false);
    expect(result.needsYouSurfaced).toBe(true);
    expect(mocks.surfaceIssueFeedbackNeedsYou).toHaveBeenCalledWith(
      'PAN-3846',
      expect.stringContaining('Feedback delivery to agent-pan-3846 failed'),
      expect.objectContaining({ specialist: 'uat-agent' }),
    );
  });

  it('review-verdict-feedback surfaces a needs-you when delivery is not confirmed', async () => {
    mocks.messageAgentDispatch.mockResolvedValue({
      delivered: false,
      queuedToMail: true,
      confirmed: false,
      reason: 'message was injected but no turn appeared in transcript session-1 within the confirmation window (2 attempts)',
    });
    mocks.findVerdictReport.mockResolvedValue(null);
    const { deliverReviewVerdictFeedback } = await import('../../../../src/lib/cloister/review-verdict-feedback.js');

    const result = await deliverReviewVerdictFeedback({
      issueId: 'PAN-3846',
      verdict: 'blocked',
      notes: 'two findings',
      workspacePath: '/tmp/ws',
    });

    expect(result.agentMessageSent).toBe(false);
    expect(mocks.surfaceIssueFeedbackNeedsYou).toHaveBeenCalledWith(
      'PAN-3846',
      expect.stringContaining('Feedback delivery to agent-pan-3846 failed'),
      expect.objectContaining({ specialist: 'review-agent' }),
    );
  });
});
