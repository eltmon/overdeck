import { dirname, join } from 'node:path';

import { Cause, Data, Effect, Exit } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import type { RuntimeName } from '../../../../lib/runtimes/types.js';
import { resolveStaffing } from '../../../../lib/agents/staffing.js';
import {
  detectPendingOperatorDecision,
  pendingDecisionError,
} from '../../../../lib/agents/pending-decision-gate.js';
import { findPlanSync, readTierOverrides, readWorkspacePlanSync } from '../../../../lib/xbrief/io.js';
import { resolveTieredExecutionEnabled, resolveTieredExecutionEnabledForIssue } from '../../../../lib/agents/tier-table.js';
import { getDispatchableItems } from '../../../../lib/xbrief/dag.js';
import { pinnedReleaseEvidence } from '../../../../lib/orders/release-dispatch-evidence.js';
import { loadConfigSync } from '../../../../lib/config-yaml.js';
import { getIssueStage, isTerminalIssueStage } from '../../../../lib/overdeck/agents.js';

import {
  getAgentState,
  getLatestSessionId,
  recoverAgent,
  resumeAgent,
  restartAgent,
  getProviderAuthMode,
  listRunningAgents,
  resolveRoutedSpawnModel,
  wipeAgentStateDirs,
} from '../../../../lib/agents.js';
import { canUseHarness, GeminiHarnessError } from '../../../../lib/harness-policy.js';
import { normalizeModelOverride, requireModelOverride } from '../../../../lib/model-validation.js';
import { operatorInterventionEvent } from '../../../../lib/operator-interventions.js';
import { requireStartableIssue } from '../../../../lib/projects/separate-tickets-hold.js';
import { getWorkAgentLifecycleState } from '../../../../lib/work-agent-lifecycle.js';
import { killSession } from '../../../../lib/tmux.js';
import { listLiveAgentIds } from '../../../../lib/terminal-backends/inventory.js';
import { saveAgentStateAndEmitEventProgram } from '../../services/agent-projection.js';
import { EventStoreService } from '../../services/domain-services.js';
import { jsonResponse } from '../../http-helpers.js';
import { messageOriginForRequest } from '../../message-caller.js';
import { httpHandler } from '../http-handler.js';
import { isBudgetRefusal } from '../../../../lib/cloister/factory-limits-gate.js';
import {
  appendAgentLifecycleLog,
  buildPanStartArgs,
  invalidateAgentsCache,
  parseAgentRestartBody,
  readJsonBody,
  spawnPanCommandDetached,
} from './shared.js';
import { claimAgentStart, releaseAgentStartWhenSettled } from './spawn-helpers.js';
import { clearAgentSessionPointers } from '../../../../lib/agents/session-pointers.js';

// ─── Route: POST /api/agents/:id/resume ──────────────────────────────────────

export const postAgentResumeRoute = HttpRouter.add(
  'POST',
  '/api/agents/:id/resume',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    const body = yield* readJsonBody;

    const { message, model, harness, compact } = body as { message?: string; model?: string; harness?: RuntimeName; compact?: boolean };
    const origin = messageOriginForRequest(yield* HttpServerRequest.HttpServerRequest, message);
    if (!origin.ok) return origin.response;
    const agentIssue = getAgentState(id)?.issueId;
    if (agentIssue) requireStartableIssue(agentIssue);
    let resumeModel: string | undefined;
    try {
      resumeModel = normalizeModelOverride(model);
    } catch (err) {
      console.warn(`[agents/resume] ${id} model validation failed: ${err instanceof Error ? err.message : String(err)}`);
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
    }
    // PAN-1985 follow-up: structured log at the route entry so the operator
    // can trace every resume attempt in the server console / pty-supervisor
    // log even when the front-end's toast is missed.
    console.log(`[agents/resume] ${id} requested: model=${resumeModel ?? 'unchanged'} harness=${harness ?? 'unchanged'} hasMessage=${!!message} compact=${compact === true}`);
    const eventStore = yield* EventStoreService;
    // Snapshot lifecycle state BEFORE taking any action so callers can see the
    // temporal context (why was this resume allowed) without recomputing state.
    const lifecycleBefore = yield* Effect.promise(() => getWorkAgentLifecycleState(id));
    console.log(`[agents/resume] ${id} lifecycle: canResume=${lifecycleBefore.canResumeSession} hasSavedSession=${lifecycleBefore.hasSavedSession} hasLiveTmux=${lifecycleBefore.hasLiveTmuxSession} isCrashed=${lifecycleBefore.isCrashed} isStopped=${lifecycleBefore.isStopped}`);
    // PAN-1675: a compact-resume targets a context-wedged agent that is usually
    // still 'running' (a live but stuck session), which the normal gate rejects.
    // Allow it through for compact === true — resumeAgent summarizes the wedged
    // session out-of-band, kills it, and respawns a fresh session seeded with
    // the summary (PAN-1781; its own canResume handles the running case).
    // Non-compact resumes keep the strict gate.
    if (!lifecycleBefore.canResumeSession && !lifecycleBefore.isRunningButStuck && compact !== true) {
      console.warn(`[agents/resume] ${id} rejected: ${lifecycleBefore.reason}`);
      return jsonResponse({
        error: lifecycleBefore.reason || `Cannot resume agent ${lifecycleBefore.agentId}`,
        lifecycle: lifecycleBefore,
      }, { status: 409 });
    }

    yield* Effect.promise(() => appendAgentLifecycleLog(id, 'agent.resume_requested', {
      hasMessage: !!message,
      model: resumeModel || undefined,
      harness: harness || undefined,
      lifecycle: lifecycleBefore,
    }));
    const resumeOpts = resumeModel || harness || compact === true
      ? { ...(resumeModel ? { model: resumeModel } : {}), ...(harness ? { harness } : {}), ...(compact === true ? { compact: true } : {}) }
      : undefined;
    console.log(`[agents/resume] ${id} dispatching resumeAgent() with opts=${JSON.stringify(resumeOpts)}`);
    const result = yield* Effect.promise(() => origin.run(() => resumeAgent(id, message, resumeOpts)));
    console.log(`[agents/resume] ${id} resumeAgent returned: success=${result.success} messageDelivered=${result.messageDelivered} error=${result.error ?? 'none'}`);
    if (result.success) {
      // PAN-1908: write-through projection — agents-row upsert + lifecycle event
      // append in one SQLite transaction so the read model transitions agent
      // status from 'stopped' → 'running' and the frontend updates immediately.
      const agentState = getAgentState(id);
      if (agentState) {
        yield* saveAgentStateAndEmitEventProgram(agentState, {
          type: 'agent.started',
          timestamp: new Date().toISOString(),
          payload: {
            agentId: id,
            issueId: agentState.issueId,
            agent: {
              id,
              issueId: agentState.issueId,
              workspace: agentState.workspace,
              runtime: agentState.harness ?? 'claude-code',
              model: agentState.model,
              status: 'running',
              startedAt: agentState.startedAt,
              lastActivity: new Date().toISOString(),
              role: agentState.role ?? 'work',
            },
          },
        });
      }
      yield* Effect.promise(() => appendAgentLifecycleLog(id, 'agent.resume_succeeded', {
        hasMessage: !!message,
        messageDelivered: result.messageDelivered !== false,
      }));
      invalidateAgentsCache();
      // PAN-1985 follow-up: the messageDelivered flag distinguishes "agent is
      // resumed and your message landed in its composer" from "agent is
      // resumed but your message did NOT land in its composer (PTY supervisor
      // echo-confirm timed out, harness/session-index mismatch, etc.)". The
      // former gets a 'delivered' toast; the latter gets a clear 'queued in
      // mail' warning so the operator can intervene if needed.
      const delivered = result.messageDelivered !== false;
      console.log(`[agents/resume] ${id} returning: success=${true} delivered=${delivered}`);
      return jsonResponse({
        success: true,
        resumed: true,
        messageDelivered: delivered,
        hint: delivered
          ? 'Continue prompt delivered to the agent.'
          : 'The continue prompt was queued in the agent mail/ folder because the live delivery path did not confirm in time. The agent will read it on its next session start.',
        lifecycle: { before: lifecycleBefore, after: yield* Effect.promise(() => getWorkAgentLifecycleState(id)) },
      });
    } else {
      yield* Effect.promise(() => appendAgentLifecycleLog(id, 'agent.resume_failed', {
        hasMessage: !!message,
        error: result.error,
      }));
      return jsonResponse({
        error: result.error,
        lifecycle: { before: lifecycleBefore, after: yield* Effect.promise(() => getWorkAgentLifecycleState(id)) },
      }, { status: 400 });
    }
  })),
);

// ─── Route: POST /api/agents/:id/recover ──────────────────────────────────────

export const postAgentRecoverRoute = HttpRouter.add(
  'POST',
  '/api/agents/:id/recover',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    const body = yield* readJsonBody;
    const eventStore = yield* EventStoreService;
    const { model, force = false } = body as { model?: string; force?: boolean };
    let recoveryModel: string | undefined;
    try {
      recoveryModel = normalizeModelOverride(model);
    } catch (err) {
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
    }

    const stateBeforeRecover = getAgentState(id);
    if (!stateBeforeRecover) {
      return jsonResponse({ error: `Agent ${id} not found` }, { status: 404 });
    }
    if (stateBeforeRecover.issueId) requireStartableIssue(stateBeforeRecover.issueId);
    if (!force) {
      const pendingDecision = yield* Effect.promise(() => detectPendingOperatorDecision(id));
      if (pendingDecision) {
        return jsonResponse({
          error: pendingDecisionError(id, stateBeforeRecover.issueId, pendingDecision),
          code: 'pending-operator-decision',
          pendingDecision,
        }, { status: 409 });
      }
    }

    yield* Effect.promise(() => appendAgentLifecycleLog(id, 'agent.recover_requested', {
      model: recoveryModel || undefined,
    }));

    const recovery = yield* Effect.promise(() => recoverAgent(id, {
      ...(recoveryModel ? { modelOverride: recoveryModel } : {}),
      force,
    }).catch((err: unknown) => { if (isBudgetRefusal(err) || err instanceof GeminiHarnessError) return err; throw err; }));
    // PAN-6517, PAN-7431: a budget or Gemini harness refusal is an operator hold, not a server error.
    if (recovery instanceof GeminiHarnessError || isBudgetRefusal(recovery)) return jsonResponse({ success: false, ...(isBudgetRefusal(recovery) ? { code: recovery.code } : {}), error: recovery.message }, { status: 409 });
    const result = recovery;
    if (!result || result.action === 'already-running') {
      const error = result ? `No recovery performed: agent ${id} already has a live harness runtime` : `Could not recover agent ${id}`;
      yield* Effect.promise(() => appendAgentLifecycleLog(id, result ? 'agent.recover_skipped' : 'agent.recover_failed', { error }));
      return jsonResponse({ success: false, error }, { status: result ? 409 : 400 });
    }

    const updatedState = getAgentState(id);
    if (updatedState) {
      // PAN-1908: write-through projection — agents-row upsert + lifecycle event
      // append in one SQLite transaction.
      yield* saveAgentStateAndEmitEventProgram(updatedState, {
        type: 'agent.started',
        timestamp: new Date().toISOString(),
        payload: {
          agentId: id,
          issueId: updatedState.issueId || stateBeforeRecover.issueId || id.replace('agent-', '').toUpperCase(),
          agent: {
            id,
            issueId: updatedState.issueId || stateBeforeRecover.issueId,
            workspace: updatedState.workspace,
            model: updatedState.model,
            status: 'running',
            startedAt: updatedState.startedAt,
            lastActivity: updatedState.lastActivity,
            role: updatedState.role ?? 'work',
          },
        },
      });
    }

    yield* Effect.promise(() => appendAgentLifecycleLog(id, 'agent.recover_succeeded'));
    invalidateAgentsCache();
    return jsonResponse({ success: true, recovered: true, agent: updatedState ?? null });
  })),
);

// ─── Route: POST /api/agents/:id/restart ──────────────────────────────────────
//
// Restart an agent with optional model override. Graceful mode sends a 30s
// warning then restarts; quick mode kills and relaunches immediately.
// Returns 202 for graceful (async work), 200 for quick.

export const postAgentRestartRoute = HttpRouter.add(
  'POST',
  '/api/agents/:id/restart',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    const body = yield* readJsonBody;
    const eventStore = yield* EventStoreService;

    const parsedBody = parseAgentRestartBody(body);
    if (!parsedBody.ok) return jsonResponse({ error: parsedBody.error }, { status: 400 });
    const { model: restartModel, harness, effort: restartEffort, graceful, message, force } = parsedBody.value;
    const origin = messageOriginForRequest(yield* HttpServerRequest.HttpServerRequest, message);
    if (!origin.ok) return origin.response;

    const agentState = getAgentState(id);
    if (!agentState) {
      return jsonResponse({ error: `Agent ${id} not found` }, { status: 404 });
    }
    if (agentState.issueId) requireStartableIssue(agentState.issueId);
    if (!force) {
      const pendingDecision = yield* Effect.promise(() => detectPendingOperatorDecision(id));
      if (pendingDecision) {
        return jsonResponse({
          error: pendingDecisionError(id, agentState.issueId, pendingDecision),
          code: 'pending-operator-decision',
          pendingDecision,
        }, { status: 409 });
      }
    }

    yield* Effect.promise(() => appendAgentLifecycleLog(id, 'agent.restart_requested', {
      model: restartModel || agentState.model,
      harness: harness || undefined,
      graceful,
      hasMessage: !!message,
    }));

    if (graceful) {
      yield* eventStore.appendAsync(operatorInterventionEvent({
        issueId: agentState.issueId,
        kind: 'restart',
        source: 'dashboard',
      }));
      // Kick off async restart — don't block the HTTP response for 30s
      (async () => {
        try {
          // PAN-1908: write-through projection — agents-row upsert + lifecycle
          // event append in one SQLite transaction.
          await Effect.runPromise(saveAgentStateAndEmitEventProgram(agentState, {
            type: 'agent.stopped',
            timestamp: new Date().toISOString(),
            payload: { agentId: id, issueId: agentState.issueId },
          }));

          const result = await origin.run(() => restartAgent(id, { model: restartModel, harness, effort: restartEffort, graceful: true, message, force }));

          if (result.success || result.code === 'pending-operator-decision') {
            const updatedState = result.success ? getAgentState(id) : agentState;
            // PAN-1908: write-through projection — preserve running state when a
            // late operator decision aborts before the destructive stop boundary.
            if (updatedState) {
              await Effect.runPromise(saveAgentStateAndEmitEventProgram(updatedState, {
                type: 'agent.started',
                timestamp: new Date().toISOString(),
                payload: {
                  agentId: id,
                  issueId: updatedState.issueId || agentState.issueId,
                  agent: {
                    id,
                    issueId: updatedState.issueId || agentState.issueId,
                    workspace: updatedState.workspace || agentState.workspace,
                    // PAN-1048 review feedback 004 (C3): same as quick-restart
                    // below — surface the actual harness so Pi agents do not
                    // get mis-labelled as Claude Code on graceful restart.
                    runtime: updatedState.harness ?? agentState.harness ?? 'claude-code',
                    model: restartModel || updatedState.model || agentState.model,
                    status: 'running',
                    startedAt: updatedState.startedAt || agentState.startedAt,
                    lastActivity: new Date().toISOString(),
                    role: updatedState.role ?? agentState.role,
                  },
                },
              }));
            }
            invalidateAgentsCache();
          }
          await appendAgentLifecycleLog(id, 'agent.restart_completed', {
            success: result.success,
            error: result.error,
          });
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[agents] Graceful restart failed for ${id}: ${msg}`);
          await appendAgentLifecycleLog(id, 'agent.restart_failed', { error: msg });
        }
      })();

      return jsonResponse({ accepted: true, graceful: true, agentId: id }, { status: 202 });
    }

    // Quick restart — synchronous
    const result = yield* Effect.promise(() => origin.run(() => restartAgent(id, { model: restartModel, harness, effort: restartEffort, graceful: false, message, force })));

    if (result.success) {
      const updatedState = getAgentState(id);
      yield* eventStore.appendAsync(operatorInterventionEvent({
        issueId: updatedState?.issueId || agentState.issueId,
        kind: 'restart',
        source: 'dashboard',
      }));
      // PAN-1908: write-through projection — agents-row upsert + lifecycle event
      // append in one SQLite transaction. restartAgent already saved state, but
      // repeating the upsert here makes each lifecycle event atomic.
      if (updatedState) {
        yield* saveAgentStateAndEmitEventProgram(updatedState, {
          type: 'agent.stopped',
          timestamp: new Date().toISOString(),
          payload: { agentId: id, issueId: updatedState.issueId || agentState.issueId },
        });
        yield* saveAgentStateAndEmitEventProgram(updatedState, {
          type: 'agent.started',
          timestamp: new Date().toISOString(),
          payload: {
            agentId: id,
            issueId: updatedState.issueId || agentState.issueId,
            agent: {
              id,
              issueId: updatedState.issueId || agentState.issueId,
              workspace: updatedState.workspace || agentState.workspace,
              // PAN-1048 review feedback 004 (C3): preserve the agent's actual
              // harness instead of hard-coding 'claude'. AgentSnapshot.runtime
              // is what getHarness() reads, so a Pi agent restarted through
              // this path was being mis-labelled as Claude Code.
              runtime: updatedState.harness ?? agentState.harness ?? 'claude-code',
              model: restartModel || updatedState.model || agentState.model,
              status: 'running',
              startedAt: updatedState.startedAt || agentState.startedAt,
              lastActivity: new Date().toISOString(),
              role: updatedState.role ?? agentState.role,
            },
          },
        });
      }
      invalidateAgentsCache();
      return jsonResponse({ success: true, restarted: true, agentId: id, model: restartModel || agentState.model });
    }

    if (result.code === 'pending-operator-decision') {
      return jsonResponse({
        error: result.error,
        code: result.code,
        pendingDecision: result.pendingDecision,
      }, { status: 409 });
    }
    return jsonResponse({ error: result.error }, { status: 500 });
  })),
);

// ─── Route: POST /api/agents/:id/restart-fresh ────────────────────────────────
//
// PAN-1985: wipe the work agent's state directory under ~/.overdeck/agents/,
// then optionally spawn a fresh work agent with a new harness/model. This is
// the deliberate operator override path — for harness/model switches (the
// Claude-session JSONL can't be resumed under a different harness) and for
// "I want a clean work run" recovery. The NORMAL review flow continues the
// same session across re-dispatches (PAN-1862); this route is the escape
// hatch that pays the re-research cost.
//
// Modes (driven by request body):
//   { spawn: true,  model, harness }  — wipe + respawn a new work agent with
//                                       the chosen harness/model
//   { spawn: false }                   — wipe only; user clicks Start afterwards
//                                       (this is the backend of the new
//                                       'completeWorkReset' issue action)
//
// Refuses (409) if a live tmux session is alive — same gate as reset-session.
// Workspace, xBRIEF, tasks, .pan/continue.json, .pan/feedback/, the branch,
// and the commit history are all left untouched. The new agent (whether
// auto-spawned or manually started) reads .pan/continue.json + branch state
// to pick up where the prior run left off.

export const postAgentRestartFreshRoute = HttpRouter.add(
  'POST',
  '/api/agents/:id/restart-fresh',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    const body = yield* readJsonBody;

    const { spawn: spawnFlag, model: rawModel, harness, force = false } = body as {
      spawn?: boolean;
      model?: string;
      harness?: RuntimeName;
      force?: boolean;
    };
    const wantsSpawn = spawnFlag !== false; // default to spawn when omitted (picker path)

    let newModel: string | undefined;
    if (wantsSpawn && rawModel) {
      try {
        newModel = requireModelOverride(rawModel);
      } catch (err) {
        return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
      }
    }

    const agentState = getAgentState(id);
    if (!agentState) {
      return jsonResponse({ error: `Agent ${id} not found` }, { status: 404 });
    }
    const issueId = agentState.issueId ?? id.replace(/^agent-/, '').toUpperCase();
    const home = requireStartableIssue(issueId); // PAN-7807: before the session is closed and its state is removed
    const issueStage = getIssueStage(issueId);
    if (wantsSpawn && isTerminalIssueStage(issueStage)) {
      return jsonResponse({
        error: `${issueId} is already ${issueStage?.replaceAll('_', ' ')}. Reopen the issue before starting fresh work.`,
        issueStage,
      }, { status: 409 });
    }

    // PAN-1837 review fix: validate the explicit harness/model pair BEFORE any
    // mutation. This route used to kill the session and wipe the agent's
    // state directory first, then reject an invalid {harness, model} pair
    // afterward — an invalid selection destroyed the work agent's session
    // pointers and runtime files without spawning a replacement. Resolve
    // spawnModel and check policy here, before killSession/wipeAgentStateDirs.
    const projectPath = agentState.workspace
      ? dirname(agentState.workspace)
      : undefined;
    const projectRoot = home?.projectPath ?? projectPath ?? process.cwd();
    const workspacePath = agentState.workspace ?? join(projectRoot, 'workspaces', `feature-${issueId.toLowerCase()}`);
    // PAN-4145: no explicit/recorded model → the model `pan start` staffs via
    // role/tier routing, never a literal; routing failure 400s before the wipe.
    let spawnModel: string | undefined;
    try {
      spawnModel = wantsSpawn ? newModel ?? normalizeModelOverride(agentState.model) ?? resolveRoutedSpawnModel({ role: 'work', issueId, workspace: workspacePath }) : undefined;
    } catch (err) {
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
    }
    let effectiveHarness: RuntimeName | null = null;
    if (wantsSpawn && harness && spawnModel) {
      const policyModel = spawnModel;
      const harnessDecision = yield* Effect.promise(async () =>
        canUseHarness(harness, policyModel, await getProviderAuthMode(policyModel)),
      );
      if (!harnessDecision.allowed) {
        return jsonResponse({ error: harnessDecision.reason ?? `Harness "${harness}" is not allowed for model "${policyModel}".` }, { status: 400 });
      }
      effectiveHarness = harness;
    }

    if (!force) {
      const pendingDecision = yield* Effect.promise(() => detectPendingOperatorDecision(id));
      if (pendingDecision) {
        return jsonResponse({
          error: pendingDecisionError(id, issueId, pendingDecision),
          code: 'pending-operator-decision',
          pendingDecision,
        }, { status: 409 });
      }
    }

    const lifecycle = yield* Effect.promise(() => getWorkAgentLifecycleState(id));
    if (lifecycle.hasLiveTmuxSession) {
      return jsonResponse({
        error: `Agent ${id} has a live tmux session. Run 'pan kill ${id}' to stop only this work agent, then retry.`,
        lifecycle,
      }, { status: 409 });
    }

    yield* Effect.promise(() => appendAgentLifecycleLog(id, 'agent.restart_fresh_requested', {
      wantsSpawn,
      model: newModel,
      harness,
      issueId,
    }));

    // Kill any zombie tmux session (shouldn't happen with the gate above, but
    // belt-and-suspenders) before wiping state.
    yield* killSession(id).pipe(Effect.catch(() => Effect.void));

    // Wipe the work agent dir only — leave specialist dirs (review, etc.)
    // alone. The new agent will read .pan/continue.json to pick up.
    const wipeResult = yield* Effect.promise(() => wipeAgentStateDirs(issueId));
    yield* Effect.promise(() => appendAgentLifecycleLog(id, 'agent.restart_fresh_wiped', {
      removed: wipeResult.removed,
      path: wipeResult.path,
    }));

    if (!wantsSpawn) {
      invalidateAgentsCache();
      return jsonResponse({
        success: true,
        spawn: false,
        agentId: id,
        issueId,
        removed: wipeResult.removed,
        hint: 'Agent dir wiped. Click Start agent to respawn with a fresh session.',
      });
    }

    // Auto-spawn path: dispatch to the existing /api/agents spawn flow.
    // We don't go through HTTP — we call the spawn primitives directly so
    // the caller gets a single 200 with both wipe and spawn confirmed.
    // (spawnModel/effectiveHarness were already resolved and validated above,
    // before the kill/wipe mutations.)
    const agentSessionName = `agent-${issueId.toLowerCase()}`;

    const args = buildPanStartArgs({
      issueId,
      model: newModel ?? null, // PAN-3857: forward only an explicit operator choice
      harness: effectiveHarness,
    });

    yield* Effect.promise(() => appendAgentLifecycleLog(agentSessionName, 'agent.restart_fresh_spawn_requested', {
      args,
      model: spawnModel,
      harness: effectiveHarness,
    }));

    // Spawn detached `pan start` — the POST /api/agents pattern minus the
    // HTTP hop. PAN-3849 (W34): no placeholder row; the in-flight claim
    // serializes concurrent spawns (see spawn-helpers.ts).
    if (!claimAgentStart(agentSessionName)) {
      return jsonResponse({
        success: false,
        error: `Agent ${agentSessionName} is already starting or running.`, code: 'AGENT_START_IN_FLIGHT',
      }, { status: 409 });
    }

    // Effect failures are values, not JS exceptions: a JS try/catch/finally
    // around `yield*` never sees the Effect.promise rejection (it becomes a
    // defect), so capture the Exit — otherwise the friendly 500 never
    // renders. PAN-5983: the child's exit releases the claim, so a client that
    // gives up (interrupting this fiber) cannot leak it either.
    const spawnExit = yield* Effect.exit(Effect.promise(() => releaseAgentStartWhenSettled(agentSessionName, spawnPanCommandDetached({
      agentSessionName,
      issueId,
      role: 'work',
      workspacePath,
      args,
      cwd: workspacePath,
    }))));
    if (Exit.isFailure(spawnExit)) {
      // Wipe removed the old state and the launch failed, so nothing owns a
      // tmux session: write no agent state (W34 — a failed spawn leaves
      // nothing to roll back). Visibility lives in the lifecycle log and the
      // 500 below, never in a recreated row or the `exited` event path.
      const raw: unknown = Cause.squash(spawnExit.cause);
      const details = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : 'unknown spawn failure';
      yield* Effect.promise(() => appendAgentLifecycleLog(agentSessionName, 'agent.restart_fresh_spawn_failed', {
        issueId,
        error: details,
        wiped: wipeResult.removed,
      }));
      return jsonResponse({
        success: false,
        error: 'The old agent state was cleared, but the fresh agent could not start. Resolve the startup blocker, then try again.',
        details,
        wiped: wipeResult.removed,
      }, { status: 500 });
    }

    yield* Effect.promise(() => appendAgentLifecycleLog(agentSessionName, 'agent.restart_fresh_spawn_requested_complete', {
      model: spawnModel,
      harness: effectiveHarness,
    }));

    invalidateAgentsCache();
    return jsonResponse({
      success: true,
      spawn: true,
      agentId: id,
      issueId,
      removed: wipeResult.removed,
      spawnedModel: spawnModel,
      spawnedHarness: effectiveHarness,
      hint: 'Fresh work agent spawned. It will read .pan/continue.json and the branch state to continue.',
    });
  })),
);

// ─── Route: POST /api/agents/restart-all ──────────────────────────────────────
//
// Restart all running workspace agents using restartAgent() directly.
// Quick mode (no graceful delay) to avoid serializing 30s waits across N agents.

export const postAgentsRestartAllRoute = HttpRouter.add(
  'POST',
  '/api/agents/restart-all',
  Effect.gen(function* () {
    const body = yield* readJsonBody;
    const { force = false } = body as { force?: boolean };
    return yield* Effect.promise(async () => {
      try {
        // Live = in the backend inventory, not tmux-only tmuxActive (#4109); unreadable restarts nothing.
        const liveIds = await listLiveAgentIds();
        if (liveIds === null) return jsonResponse({ error: 'Terminal backend inventory unreadable; nothing restarted' }, { status: 503 });
        const running = (await Effect.runPromise(listRunningAgents())).filter(a => liveIds.has(a.id));
        const results: Array<{
          id: string;
          issueId: string;
          model: string;
          status: string;
          pendingReason?: string;
        }> = [];

        for (const agent of running) {
          // One-shot roles (review/test convoy members) run once, write their
          // artifact, and exit WITHOUT saving a sessionId — there is nothing
          // to resume, and attempting it only ever yields "No session ID
          // found". Report them as skipped, not failed: the operator's
          // "16 failed" was 16 completed one-shots mislabeled.
          if (agent.role === 'review' || agent.role === 'test') {
            results.push({ id: agent.id, issueId: agent.issueId, model: agent.model, status: 'skipped: one-shot role completes fresh — nothing to resume' });
            continue;
          }
          if (!agent.sessionId) {
            results.push({ id: agent.id, issueId: agent.issueId, model: agent.model, status: 'skipped: no resumable session' });
            continue;
          }
          try {
            const result = await restartAgent(agent.id, { graceful: false, force });
            if (result.success) {
              results.push({ id: agent.id, issueId: agent.issueId, model: agent.model, status: 'restarted' });
            } else if (result.code === 'pending-operator-decision') {
              results.push({
                id: agent.id,
                issueId: agent.issueId,
                model: agent.model,
                status: 'skipped',
                pendingReason: result.pendingDecision?.reason,
              });
            } else {
              results.push({ id: agent.id, issueId: agent.issueId, model: agent.model, status: `failed: ${result.error}` });
            }
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`[agents] Failed to restart ${agent.id}:`, msg);
            results.push({ id: agent.id, issueId: agent.issueId, model: agent.model, status: `failed: ${msg}` });
          }
        }

        const succeeded = results.filter(r => r.status === 'restarted').length;
        const skipped = results
          .filter(r => r.status === 'skipped')
          .map(r => ({ id: r.id, reason: r.pendingReason }));
        console.log(`[agents] Restarted ${succeeded}/${running.length} workspace agents`);
        return jsonResponse({ restarted: succeeded, total: running.length, skipped, results });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        return jsonResponse({ error: 'Failed to restart agents: ' + msg }, { status: 500 });
      }
    });
  }),
);

// ─── Route: POST /api/agents/:id/reset-session ─────────────────────────────
// Clears saved Claude session tracking so the next start creates a fresh session.
// Workspace, tasks, and git state are preserved. JSONL files kept for cost history.

export const postAgentResetSessionRoute = HttpRouter.add(
  'POST',
  '/api/agents/:id/reset-session',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    const eventStore = yield* EventStoreService;

    const lifecycle = yield* Effect.promise(() => getWorkAgentLifecycleState(id));
    const agentState = getAgentState(id);
    if (!agentState) {
      return jsonResponse({ error: `Agent ${id} not found`, lifecycle }, { status: 404 });
    }

    if (lifecycle.hasLiveTmuxSession) {
      return jsonResponse({ error: `Agent ${id} is running. Stop it first.`, lifecycle }, { status: 409 });
    }

    const previousSessionId = getLatestSessionId(id);
    // Evidence must match the lifecycle assert's: hasSavedSession reads the
    // agents-table session_id column, so a --fresh wipe that cleared only the
    // state-dir files left reset-session refusing (404) while pan start still
    // refused on the DB pointer — the stranded-pointer deadlock. Accept either
    // evidence source so the route can actually do its job.
    if (!previousSessionId && !agentState.sessionId) {
      return jsonResponse({ error: `Agent ${id} has no saved session to reset`, lifecycle }, { status: 404 });
    }

    // Use the same complete reset door as CLI/resume. The route persists its
    // own stopped projection below, so suppress only the helper's duplicate
    // runtime event.
    yield* Effect.promise(() => clearAgentSessionPointers(id, { emitRuntimeEvent: false }));

    yield* killSession(id).pipe(Effect.catch(() => Effect.void));

    // Emit event so dashboard updates. PAN-1048 review feedback 004 (C1):
    // include issueId — without it AgentStoppedEvent fails Schema validation.
    //
    // PAN-1908: write-through projection — agents-row upsert + lifecycle event
    // append in one SQLite transaction. Also clears the agents-table session_id
    // column: a --fresh wipe clears the state-dir files only, and leaving the DB
    // pointer strands the lifecycle assert (requiresSessionResetBeforeFreshStart)
    // refusing every subsequent pan start --fresh with no door that can clear it.
    const clearedState = { ...agentState, sessionId: undefined };
    yield* saveAgentStateAndEmitEventProgram(clearedState, {
      type: 'agent.stopped',
      timestamp: new Date().toISOString(),
      payload: { agentId: id, issueId: agentState.issueId },
    });

    const priorSession = previousSessionId ?? agentState.sessionId ?? 'unknown';
    console.log(`[reset-session] Cleared session for ${id} (was: ${priorSession.slice(0, 8)}...)`);
    invalidateAgentsCache();
    return jsonResponse({ success: true, agentId: id, previousSessionId: previousSessionId ?? agentState.sessionId, lifecycle: yield* Effect.promise(() => getWorkAgentLifecycleState(id)) });
  })),
);

// ─── Route: POST /api/agents/restart-with-current-config ────────────────────
// List all agents with their current vs new staffing, allowing operator to
// selectively restart with new config

export interface RestartConfigChangeItem {
  agentId: string;
  issueId: string;
  currentModel: string;
  currentHarness: string;
  newModel: string;
  newHarness: string;
  changed: boolean;
  paused: boolean;
  troubled: boolean;
  status: string;
}

async function buildRestartConfigChangeList(): Promise<RestartConfigChangeItem[]> {
  const [agents, liveIds] = await Promise.all([Effect.runPromise(listRunningAgents()), listLiveAgentIds()]);
  const items: RestartConfigChangeItem[] = [];

  for (const agent of agents) {
    // Only agents live in the backend inventory (#4109); unreadable lists none (this list gates restarts).
    if (!agent.issueId || !liveIds?.has(agent.id)) continue;

    // Skip paused/troubled agents (their gates stand)
    if ((agent as any).paused || (agent as any).troubled) {
      continue;
    }

    // Only work agents eligible for restart (skip conversations)
    if (agent.role !== 'work' && agent.role !== undefined) {
      continue;
    }

    // Compute new staffing from current config by reading the real xBRIEF work item
    const staffingResult = await resolveCurrentStaffing(agent.id, agent, agent.issueId);

    if (staffingResult.error) {
      // Skip agents where staffing cannot be resolved
      console.warn(`[restart-config] Skipping ${agent.id}: ${staffingResult.error}`);
      continue;
    }

    const newModel = staffingResult.newModel;
    const newHarness = staffingResult.newHarness;

    items.push({
      agentId: agent.id,
      issueId: agent.issueId,
      currentModel: agent.model,
      currentHarness: agent.harness ?? 'claude-code',
      newModel,
      newHarness,
      changed: agent.model !== newModel || (agent.harness ?? 'claude-code') !== newHarness,
      paused: (agent as any).paused ?? false,
      troubled: (agent as any).troubled ?? false,
      status: agent.status,
    });
  }

  return items;
}

export const getAgentsRestartConfigRoute = HttpRouter.add(
  'GET',
  '/api/agents/restart-with-current-config',
  httpHandler(Effect.gen(function* () {
    try {
      const items = yield* Effect.promise(() => buildRestartConfigChangeList());
      return jsonResponse({
        success: true,
        items,
        totalAgents: items.length,
        changedAgents: items.filter(i => i.changed).length,
      });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return jsonResponse({ error: `Failed to build restart config list: ${msg}` }, { status: 500 });
    }
  })),
);

// ─── Route: POST /api/agents/restart-with-current-config ────────────────────
// Restart selected agents with current config

async function resolveCurrentStaffing(agentId: string, agentState: any, issueId: string): Promise<{ newModel: string; newHarness: string; error?: string }> {
  const workspacePath = agentState.workspace;
  if (!workspacePath) {
    return { newModel: agentState.model, newHarness: agentState.harness ?? 'claude-code', error: 'No workspace path available' };
  }

  try {
    // Read the actual xBRIEF plan
    const plan = readWorkspacePlanSync(workspacePath);
    if (!plan || !plan.plan.items) {
      return { newModel: agentState.model, newHarness: agentState.harness ?? 'claude-code', error: 'Invalid plan structure' };
    }

    // Find the work item using the same logic as spawn-prep:
    // For slot agents, use slotItemId; for single-work agents, use first dispatchable item
    let workItem = null;
    if (agentState.slotItemId) {
      // Slot agent: find the item by ID
      workItem = plan.plan.items.find((item: any) => item.id === agentState.slotItemId);
      if (!workItem) {
        return { newModel: agentState.model, newHarness: agentState.harness ?? 'claude-code', error: `Scheduled item ${agentState.slotItemId} not found in plan` };
      }
    } else {
      // Single-work agent: use first dispatchable item (same as spawn-prep)
      const dispatchableItems = getDispatchableItems(plan, new Set(), pinnedReleaseEvidence(issueId, workspacePath, plan.plan));
      workItem = dispatchableItems[0];
      if (!workItem) {
        return { newModel: agentState.model, newHarness: agentState.harness ?? 'claude-code', error: 'No dispatchable items in plan' };
      }
    }

    // Use the real work item with plan metadata for staffing resolution
    // This matches the logic in resolveSingleWorkTierSpawnParams
    const config = loadConfigSync().config;
    const tiered = config.tieredExecution;
    const effectiveTieredEnabled = issueId
      ? resolveTieredExecutionEnabledForIssue(tiered, issueId, plan.plan.metadata)
      : resolveTieredExecutionEnabled(tiered, plan.plan.metadata);

    const staffing = resolveStaffing(workItem, {
      planMetadata: plan.plan.metadata,
      spawnKey: `work:${issueId.toLowerCase()}`,
      issueId,
      tierOverrides: readTierOverrides(workspacePath),
      config: { ...config, tieredExecution: { ...tiered, enabled: effectiveTieredEnabled } },
    });

    return {
      newModel: staffing.model,
      newHarness: staffing.harness,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      newModel: agentState.model,
      newHarness: agentState.harness ?? 'claude-code',
      error: `Failed to resolve staffing: ${msg}`,
    };
  }
}

class RestartItemFailure extends Data.TaggedError('RestartItemFailure')<{ readonly cause: unknown }> {}

interface RestartItemResult { id: string; status: string; newModel?: string; newHarness?: string; error?: string }

const asRestartItemFailure = (cause: unknown) => new RestartItemFailure({ cause });

/** One agent's restart. A rejection or throw becomes that agent's `error` result, so the batch goes on (PAN-7972). */
function restartWithCurrentConfig(agentId: string, eligible: boolean, force: boolean): Effect.Effect<RestartItemResult> {
  return Effect.gen(function* () {
    // Check if agent is in the eligible set
    if (!eligible) {
      return { id: agentId, status: 'ineligible', error: 'Agent is not eligible for restart (paused, troubled, stopped, or not a work agent)' };
    }

    const agentState = yield* Effect.try({ try: () => getAgentState(agentId), catch: asRestartItemFailure });
    if (!agentState) {
      return { id: agentId, status: 'not_found', error: `Agent state not found` };
    }

    const issueId = agentState.issueId ?? agentId.replace(/^agent-/, '').toUpperCase();

    // Resolve new staffing using the real work item
    const staffingResult = yield* Effect.tryPromise({
      try: () => resolveCurrentStaffing(agentId, agentState, issueId),
      catch: asRestartItemFailure,
    });
    if (staffingResult.error) {
      return { id: agentId, status: 'staffing_error', error: staffingResult.error };
    }

    const newModel = staffingResult.newModel;
    const newHarness = staffingResult.newHarness;

    // Restart with new config
    const restartResult = yield* Effect.tryPromise({
      try: () => restartAgent(agentId, {
        model: newModel,
        harness: newHarness as any,
        graceful: false,
        force,
      }),
      catch: asRestartItemFailure,
    });

    if (restartResult.success) {
      return { id: agentId, status: 'restarted', newModel, newHarness };
    }
    return {
      id: agentId,
      status: restartResult.code === 'pending-operator-decision' ? 'skipped' : 'failed',
      error: restartResult.error,
    };
  }).pipe(
    Effect.catch(({ cause }) => Effect.sync((): RestartItemResult => {
      const msg = cause instanceof Error ? cause.message : String(cause);
      console.error(`[restart-config] ${agentId} restart failed: ${msg}`);
      return { id: agentId, status: 'error', error: msg };
    })),
  );
}

export const postAgentsRestartWithConfigRoute = HttpRouter.add(
  'POST',
  '/api/agents/restart-with-current-config',
  httpHandler(Effect.gen(function* () {
    const body = yield* readJsonBody;
    const { agentIds, force = false } = body as { agentIds?: string[]; force?: boolean };

    if (!agentIds || !Array.isArray(agentIds) || agentIds.length === 0) {
      return jsonResponse({ error: 'agentIds array is required and must not be empty' }, { status: 400 });
    }

    // Get eligible agents from the same predicate as the GET route
    const eligibleAgents = yield* Effect.promise(() => buildRestartConfigChangeList());
    const eligibleIds = new Set(eligibleAgents.map(a => a.agentId));

    const results: RestartItemResult[] = [];
    for (const agentId of agentIds) {
      results.push(yield* restartWithCurrentConfig(agentId, eligibleIds.has(agentId), force));
    }

    const succeeded = results.filter(r => r.status === 'restarted').length;
    invalidateAgentsCache();
    return jsonResponse({
      success: true,
      restarted: succeeded,
      total: agentIds.length,
      results,
    });
  })),
);
