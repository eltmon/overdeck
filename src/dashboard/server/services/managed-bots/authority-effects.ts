/**
 * PAN-8187 WI-2: the broker. Whatever a managed bot does outside its own sandbox passes here, one exact
 * step at a time.
 *
 * The session of a bot has no shell, no network, no writable project folder and no credential
 * (`buildDelegatedIsolationPolicy`), and its token opens the bot routes and nothing else
 * (`isolated-agent-fence.ts`). This holds also while agent isolation is off. So a sentence in a prompt or
 * in an attachment can make the bot ask for a step; it cannot make the step happen.
 *
 * A step is an action, a resource, arguments and the revision of the target.
 * - Some actions are never carried out for a bot: a shell, reading a credential, the raw network, a write
 *   on the host. An action without an executor is refused as well.
 * - A standing right covers only a routine step: an answer in the job's own thread, and the end of the job.
 * - Everything else waits for the operator in person. The decision repeats the digest, which covers the
 *   job, the bot, the computer, the action, the resource, the arguments, the revision, the expiry and a
 *   random number. It counts once.
 *
 * Right before a step runs, the server checks again: the access of the job up to its root, the rules of
 * the project, and the revision of the target. A step that no longer fits ends, and needs a new decision.
 *
 * A bot calls the tools of connected accounts here too (`memory-abilities.ts`, PAN-8189). A step the operator decides about
 * later is read by asking for it again with the same operation id.
 *
 * A later issue adds an action by registering an executor here. The executor must act on the revision of
 * the step itself (a merge names the commit), because the target can still move after the last check.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { ManagedBotEffect, ManagedBotJobRight } from '@overdeck/contracts';
import { MANAGED_BOT_REQUEST_MAX } from '@overdeck/contracts';

import { addManagedBotNote, approveManagedBotEffect, denyManagedBotEffect, finishManagedBotEffect, getManagedBotEffect, insertManagedBotEffect, type ManagedBotDecision, type ManagedBotEffectOutcome, type ManagedBotVerdict, managedBotEffectBefore, managedBotEffectNonce, reconcileManagedBotEffects } from '../../../../lib/overdeck/managed-bot-effect-records.js';
import { isManagedBotRuleEffectStale, managedBotAutomationLimit, noteManagedBotRuleEffect } from '../../../../lib/overdeck/managed-bot-automation-records.js';
import { endManagedBotJob, getManagedBotJob, type ManagedBotJobRecord } from '../../../../lib/overdeck/managed-bot-authority-records.js';
import { getProjectSync } from '../../../../lib/projects.js';
import { parsePushPolicy } from '../../../../lib/projects/push-policy.js';
import { findSecretMatches } from '../../../../lib/secret-redaction.js';
import { credentialKey } from '../../person-credential.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { managedBotRefusals as refusals, objectWith, type ManagedBotAdmission, OUTSIDE_CALLER } from './authority-admission.js';
import type { ManagedBotAnswer } from './identity-directory.js';
import { APP_REFUSALS } from './apps-refusals.js';

export interface ManagedBotEffectExecutor {
  /**
   * Looks the step up before it is filed, so that the operator decides about exactly what will be done: a file as it is now (PAN-8194).
   * What it answers takes the place of what the bot gave. A `code` refuses the step, and null leaves it as the bot gave it.
   */
  readonly prepare?: (job: ManagedBotJobRecord, args: Record<string, unknown>, resource: string) => Promise<{ readonly resource: string; readonly args: Record<string, unknown>; readonly revision: string | null } | { readonly code: string } | null>;
  /** Takes back what `prepare` made, because the step was not filed with it. */
  readonly discard?: (args: Record<string, unknown>) => Promise<void>;
  /** Why this step may not run at all, as a fixed word. Asked when it is filed and again before it runs. */
  readonly refuse?: (effect: ManagedBotEffect, args: Record<string, unknown>) => string | null | Promise<string | null>;
  /** Whether the rights of the job already cover it. Without this, the operator decides each time. */
  readonly standing?: (rights: readonly ManagedBotJobRight[], effect: ManagedBotEffect) => boolean;
  /** The revision of the target now; null when it has none. */
  readonly current: (effect: ManagedBotEffect) => Promise<string | null>;
  /** True when it happened, false when it surely did not. A throw means nobody knows. */
  readonly run: (effect: ManagedBotEffect, args: Record<string, unknown>) => Promise<boolean>;
  /** After the operator said yes or no, and before an approved step runs. */
  readonly decided?: (effect: ManagedBotEffect, decision: 'approve' | 'deny') => Promise<void>;
  /** What the bot reads about a step that ran. */
  readonly result?: (effect: ManagedBotEffect) => string | null;
}

export interface ManagedBotEffectsDeps {
  now: () => number;
  /** This run of the server. A step another run left in the middle is never run again. */
  serverRun: string;
  executors: Readonly<Record<string, ManagedBotEffectExecutor>>;
  /** Whether the project's own rules keep this action from everybody but the operator at the keyboard. */
  projectForbids: (projectKey: string | null, action: string) => boolean;
}

export interface ManagedBotEffects {
  /** From the session of a bot. The job comes from that session, never from the body. */
  propose(credential: DashboardCredential | null, body: unknown): Promise<ManagedBotAnswer>;
  /** The same for Overdeck itself, which takes the last words of a turn to the chat of the job (`chats-resume.ts`). */
  proposeFor(jobId: string, body: unknown): Promise<ManagedBotAnswer>;
  decide(credential: DashboardCredential | null, effectId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** Ends what waited too long, and marks what a stopped server left in the middle, so that the operator's view is true. */
  reconcile(): void;
}

/** How long a question to the operator stays open. */
export const MANAGED_BOT_DECISION_MS = 3_600_000;

const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;
const RESOURCE_MAX = 1000;
const REVISION_MAX = 200;
const ARGS_MAX = MANAGED_BOT_REQUEST_MAX * 2;

/** Named here so that no executor can be registered for them by mistake. */
const NEVER: ReadonlySet<string> = new Set(['shell', 'credential.read', 'network.request', 'host.write']);
/** What `push_policy` keeps for the operator. */
const PUSHES: ReadonlySet<string> = new Set(['git.push', 'pull-request.open', 'pull-request.merge', 'release', 'deploy']);

/** All that a job for a caller over A2A may do. A new executor is closed to it until it is named here. */
const FOR_OUTSIDE: ReadonlySet<string> = new Set(['reply', 'finish']);

/** What every job may do: answer, and say that it is over. */
const ALWAYS: ReadonlySet<string> = new Set(['reply', 'finish']);

/** What the bot can do about a refusal. */
const REASONS: Readonly<Record<string, string>> = {
  ...APP_REFUSALS,
  'invalid-arguments': 'The arguments do not fit the description of this step.',
  'target-unreadable': 'The target could not be read now, so nobody was asked. Try once more later.',
  changed: 'The target is another one than the person was asked about, so nothing was done. Look at it and ask again.',
  'never-for-a-bot': 'No bot can do this, and nobody can allow it.',
  'no-executor': 'There is no such step. list_bot_abilities shows the skills and tools you can use.',
  'project-rule': 'The rules of this project keep this step for the person who runs you.',
  'holds-a-secret': 'This holds something that looks like a password, a token or a key. Leave it out.',
  'tool-not-allowed': 'You may not use this tool here, or not any more. list_bot_abilities shows what you can use. Only the person who runs you can allow more, on the Bots page.',
  'account-missing': 'The account of this tool was removed or has another sign-in now. The person who runs you can connect it again on the Bots page.',
  'account-signed-out': 'The sign-in of this account does not work any more, so nothing was done. Your other tools still work. The person who runs you can sign in again on the Bots page.',
  'bad-app': 'Name the account as in the description of the tool, and say in `why` what you need it for, in at most 500 characters.',
  'vendor-owned': 'One other agent alone writes there, and this account can write. Say in your answer what is needed there; do not look for another way in.',
  'owner-changed': 'The agent that writes there was changed, so what was allowed or asked before does not count any more. The person who runs you can allow the tool again on the Bots page. Then ask again.',
  'owner-draining': 'The write access there changes hands now, so nobody writes. Try again in a few minutes.',
  'outside-caller': OUTSIDE_CALLER,
  'work-open': 'The issue, a pull request or a worker of this work is not over yet, so the job stays open. read_bot_work shows what is left.',
  'investigation': 'This is an investigation: read and report. No issue stands behind it, so nothing can be started.',
  'work-stopped': 'This work was stopped by a person.',
  'issue-unknown': 'This issue does not belong to the project you work in, or Overdeck cannot read it now. A change needs an issue.',
  'issue-over': 'This issue is closed or merged already.',
  'issue-held': 'This issue is held. Only the operator can let it go on.',
  'budget-reached': 'Your budget is used up, so you can start nothing now. Do not ask again before it resets. The person who runs you sees it on the Bots page.',
  'not-released': 'You start only work that the operator released. This issue is not released, or Overdeck cannot read it now, so leave it alone.',
  'work-runs': 'An agent works on this issue already, so none was started.',
  'other-overdeck': 'Another Overdeck of the operator looks after this issue.',
  'workers-off': 'The person wants no workers for this. The agent of the issue does the work.',
  'no-workspace': 'The issue has no workspace yet. Ask for its start with start_bot_issue first.',
  'workspace-not-ours': 'The workspace of this issue is not one Overdeck made for it, or it is on another branch, so nothing was started in it.',
  'bad-tasks': 'A task has these fields: name (small letters, digits, hyphens), brief, repo, after, kind (change, read or review), model, harness, capabilities. A review needs the tasks it reviews in `after`.',
  'bad-capabilities': '`capabilities` is a list of tags such as mobile-qa. A permission to write somewhere is no capability, and nothing here can give one.',
  'too-many-tasks': 'That is too many tasks for one step or for this work.',
  'task-name-taken': 'A task of this work has this name already. Choose another.',
  'unknown-repo': 'Name one of the repositories of the workspace in `repo`. read_bot_work shows them.',
  'unknown-dependency': '`after` names a task that does not exist, or tasks wait for each other in a circle.',
  'not-in-rule': 'You work on a rule now, and its person did not allow this step in it. Finish what you can without it, and say what is left.',
  'rule-changed': 'The rule behind this step was changed, paused or removed, so the step is not done any more.',
  'no-thread': 'This chat has no thread outside Overdeck, so there is no place for a file. Put what matters into your answer.',
  'other-computer': 'You run on another computer than the connected chat, so no file can go there. Put what matters into your answer.',
  'file-missing': 'There is no such file in your folders.',
  'file-not-allowed': 'This file cannot go out: it is empty, too large, outside your folders, of a kind that is not sent, or it can hold a sign-in.',
  'job-full': 'You have used all your steps for now. Answer with what you have; you can go on at the next message.',
};

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== 'object') return value;
  // Entries, not assignment: a key such as `__proto__` must stay visible in what the operator reads.
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, entry]) => [key, sortKeys(entry)]));
}

const textsIn = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : value === null || typeof value !== 'object' ? [] : Object.entries(value).flatMap(([key, entry]) => [key, ...textsIn(entry)]);

/**
 * Whether a credential is in the step: in its JSON, or in one of its texts alone. In JSON a plain link and a mail address in the next
 * field read like `https://name:password@host`, so a match of that kind counts there only within one text.
 */
function holdsSecret(json: string, values: readonly unknown[]): boolean {
  return findSecretMatches(json).some(({ pattern, start, end }) => pattern !== 'basic-auth-url' || !json.slice(start, end).includes('"'))
    || values.flatMap(textsIn).some((text) => findSecretMatches(text).length > 0);
}

const sha256 = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digestOf = (effect: Pick<ManagedBotEffect, 'jobId' | 'botId' | 'hostId' | 'action' | 'resource' | 'args' | 'revision' | 'expiresAt'>, nonce: string): string =>
  sha256([effect.jobId, effect.botId, effect.hostId, effect.action, effect.resource, effect.args, effect.revision, effect.expiresAt, nonce]);

function pushesForbidden(projectKey: string | null, action: string): boolean {
  if (!PUSHES.has(action)) return false;
  if (projectKey === null) return true;
  try {
    const project = getProjectSync(projectKey);
    return project === null || parsePushPolicy(project.push_policy, projectKey) === 'operator';
  } catch {
    return true;
  }
}

/** An answer in the thread of the job that asks, and nowhere else. */
function replyExecutor(now: () => number): ManagedBotEffectExecutor {
  return {
    refuse: (effect, args) => {
      if (effect.resource !== 'thread') return 'other-destination';
      const { text, ...rest } = args;
      return typeof text === 'string' && text.trim() !== '' && text.length <= MANAGED_BOT_REQUEST_MAX && Object.keys(rest).length === 0 ? null : 'invalid-arguments';
    },
    standing: (rights) => rights.includes('reply'),
    current: async () => null,
    run: async (effect, args) => {
      addManagedBotNote(effect.jobId, 'reply', args['text'] as string, now());
      return true;
    },
  };
}

function finishExecutor(now: () => number): ManagedBotEffectExecutor {
  return {
    refuse: (effect, args) => (effect.resource === 'job' && Object.keys(args).length === 0 ? null : 'invalid-arguments'),
    standing: () => true,
    current: async () => null,
    run: async (effect) => endManagedBotJob(effect.jobId, now()),
  };
}

export function defaultManagedBotEffectsDeps(now: () => number = () => Date.now()): ManagedBotEffectsDeps {
  return { now, serverRun: randomUUID(), executors: { reply: replyExecutor(now), finish: finishExecutor(now) }, projectForbids: pushesForbidden };
}

export function effectsManagedBotAuthority(admission: Pick<ManagedBotAdmission, 'identify'>, deps: ManagedBotEffectsDeps = defaultManagedBotEffectsDeps()): ManagedBotEffects {
  const { now, serverRun } = deps;
  const executorOf = (action: string): ManagedBotEffectExecutor | null =>
    !NEVER.has(action) && Object.hasOwn(deps.executors, action) ? deps.executors[action]! : null;
  const argsOf = (effect: ManagedBotEffect): Record<string, unknown> => JSON.parse(effect.args ?? '{}') as Record<string, unknown>;

  /** Why the step cannot run, apart from the access of the job. Null when it can. */
  async function obstacle(effect: ManagedBotEffect): Promise<Extract<ManagedBotVerdict, { code: string }> | null> {
    const refused = (code: string) => ({ status: 'refused' as const, code });
    if (NEVER.has(effect.action)) return refused('never-for-a-bot');
    if (deps.projectForbids(getManagedBotJob(effect.jobId)?.projectKey ?? null, effect.action)) return refused('project-rule');
    const executor = executorOf(effect.action);
    if (!executor) return refused('no-executor');
    const code = await executor.refuse?.(effect, argsOf(effect)) ?? null;
    if (code !== null) return refused(code);
    try {
      return await executor.current(effect) === effect.revision ? null : { status: 'changed', code: 'changed' };
    } catch {
      return refused('target-unreadable');
    }
  }

  /** Runs a step that was taken. Called once for each, because taking it is a single conditional update. */
  async function run(effect: ManagedBotEffect): Promise<ManagedBotEffect> {
    let status: 'done' | 'failed' | 'unknown';
    try {
      status = await executorOf(effect.action)!.run(effect, argsOf(effect)) ? 'done' : 'failed';
    } catch {
      // The text of the error can hold an argument, so it is not kept.
      status = 'unknown';
    }
    return finishManagedBotEffect(effect.id, status, serverRun, now());
  }

  const seen = (effect: ManagedBotEffect) => ({ id: effect.id, status: effect.status, code: effect.code });
  const HTTP: Partial<Record<ManagedBotEffect['status'], number>> = { done: 200, waiting: 202, running: 202, refused: 403, denied: 403 };
  /** What the bot reads: no digest, because that belongs to the decision. */
  const forBot = (effect: ManagedBotEffect): ManagedBotAnswer => {
    const result = executorOf(effect.action)?.result?.(effect) ?? null;
    const reason = effect.code === null ? undefined : REASONS[effect.code];
    return { status: HTTP[effect.status] ?? 409, body: { effect: seen(effect), ...(reason ? { reason } : {}), ...(result === null ? {} : { result }) } };
  };

  async function answerTo(outcome: ManagedBotEffectOutcome): Promise<ManagedBotAnswer> {
    switch (outcome.kind) {
      case 'operation-reused': return refusals.operationReused;
      case 'too-many-effects': return { status: 429, body: { error: 'This job has asked for too many steps.', code: 'too-many-effects' } };
      case 'blocked': return refusals.blocked(outcome.code);
      case 'filed': return forBot(outcome.effect.status === 'running' && !outcome.replayed ? await run(outcome.effect) : outcome.effect);
    }
  }

  const effects: ManagedBotEffects = {
    reconcile: () => reconcileManagedBotEffects(serverRun, now()),

    async propose(credential, body) {
      const caller = await admission.identify({ via: 'credential', credential });
      return caller?.parentJobId ? effects.proposeFor(caller.parentJobId, body) : refusals.notAllowed;
    },

    async proposeFor(jobId, body) {
      const job = getManagedBotJob(jobId);
      if (!job) return refusals.notAllowed;
      reconcileManagedBotEffects(serverRun, now());

      const input = objectWith(body, ['action', 'resource', 'args', 'revision', 'operationId']);
      if (input === null) return refusals.badRequest('a step has only these fields: action, resource, args, revision, operationId');
      const { action, resource, args = {}, revision = null, operationId } = input;
      if (typeof action !== 'string' || !/^[a-z][a-z.-]{1,40}$/.test(action)) return refusals.badRequest('action must be a name in small letters');
      if (typeof resource !== 'string' || resource === '' || resource.length > RESOURCE_MAX) return refusals.badRequest(`resource must be 1 to ${RESOURCE_MAX} characters`);
      if (args === null || typeof args !== 'object' || Array.isArray(args)) return refusals.badRequest('args must be an object');
      if (revision !== null && (typeof revision !== 'string' || revision === '' || revision.length > REVISION_MAX)) return refusals.badRequest('revision must be a short text');
      if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) return refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');
      const given = JSON.stringify(sortKeys(args));
      if (given.length > ARGS_MAX) return refusals.badRequest('args are too long');
      const operation = { id: operationId, fingerprint: sha256([job.jobId, action, resource, given, revision]) };
      const executor = executorOf(action);
      // What is prepared takes space, so a repeated step and a job that may ask for nothing more end before it.
      const before = executor?.prepare ? managedBotEffectBefore(job, operation, now()) : null;
      if (before) return answerTo(before);
      const prepared = await executor?.prepare?.(job, args as Record<string, unknown>, resource) ?? null;
      const ready = prepared !== null && !('code' in prepared) ? prepared : { resource, args, revision };
      const canonical = JSON.stringify(sortKeys(ready.args));

      const nonce = randomBytes(16).toString('hex');
      const expiresAtMs = now() + MANAGED_BOT_DECISION_MS;
      const known = NEVER.has(action) || PUSHES.has(action) || Object.hasOwn(deps.executors, action);
      const draft: ManagedBotEffect = {
        id: `mbe_${randomBytes(16).toString('hex')}`, jobId: job.jobId, botId: job.botId, hostId: job.hostId,
        // A made-up name could carry a text into the receipts.
        action: known ? action : 'other', resource: ready.resource, args: canonical, revision: ready.revision,
        status: 'waiting', code: null, digest: '', createdAt: new Date(now()).toISOString(), expiresAt: new Date(expiresAtMs).toISOString(),
      };
      const blocked = holdsSecret([action, resource, given, canonical, revision ?? ''].join('\n'), [args, ready.args])
        ? { status: 'refused' as const, code: 'holds-a-secret' }
        : prepared !== null && 'code' in prepared ? { status: 'refused' as const, code: prepared.code }
        : await obstacle(draft);
      const outcome = insertManagedBotEffect(
        { ...draft, digest: digestOf(draft, nonce), nonce, expiresAtMs },
        operation,
        serverRun,
        ({ job: live, rights }) => {
          if (live.mode !== 'brokered') return { status: 'refused', code: 'no-boundary' };
          if (blocked) return blocked;
          // A caller from outside gets words (PAN-8206). What the operator allowed the bot once and for all was allowed for their own
          // use of it, not for a stranger, and nothing a stranger asked for ever waits for a yes: one click could then do what they wrote.
          if (job.principal.kind === 'a2a' && !FOR_OUTSIDE.has(action)) return { status: 'refused', code: 'outside-caller' };
          // A run of a rule does no more than the rule says (PAN-8192).
          const limit = ALWAYS.has(action) ? null : managedBotAutomationLimit(job.jobId);
          if (limit !== null) {
            if (!(limit as readonly string[]).includes(action)) return { status: 'refused', code: 'not-in-rule' };
            noteManagedBotRuleEffect(draft.id, job.jobId);
          }
          return { status: executorOf(action)?.standing?.(rights, draft) ? 'running' : 'waiting' };
        },
        now(),
      );
      const isKept = outcome.kind === 'filed' && !outcome.replayed && outcome.effect.code === null;
      if (!isKept && prepared !== null && !('code' in prepared)) await executor?.discard?.(prepared.args).catch((error: unknown) => console.warn(`[managed-bots] what a step prepared is still there: ${error instanceof Error ? error.message : String(error)}`));
      return answerTo(outcome);
    },

    async decide(credential, effectId, body) {
      const caller = await admission.identify({ via: 'credential', credential });
      // Null for everything but the operator's own sign-in.
      const key = credentialKey(credential);
      if (key === null || !caller?.own?.includes('approve')) return refusals.operatorInPerson;
      const approver = { key, principal: caller.principal };
      const input = objectWith(body, ['decision', 'digest']);
      const { decision, digest } = input ?? {};
      if ((decision !== 'approve' && decision !== 'deny') || typeof digest !== 'string') return refusals.badRequest('a decision has these fields: decision (approve or deny), digest');
      reconcileManagedBotEffects(serverRun, now());

      const effect = getManagedBotEffect(effectId);
      if (!effect) return { status: 404, body: { error: 'There is no such step.', code: 'unknown-effect' } };
      let outcome: ManagedBotDecision | null;
      if (decision === 'deny') outcome = denyManagedBotEffect(effectId, digest, approver, now());
      else {
        // The digest is made again from the stored fields: a row that was edited by hand does not run.
        const intact = effect.status !== 'waiting' || digestOf(effect, managedBotEffectNonce(effectId) ?? '') === effect.digest;
        const blocked = !intact ? { status: 'changed' as const, code: 'changed' } : effect.status === 'waiting' ? await obstacle(effect) : null;
        const isStale = effect.status === 'waiting' && isManagedBotRuleEffectStale(effectId);
        outcome = approveManagedBotEffect(effectId, digest, approver, blocked ?? (isStale ? { status: 'refused', code: 'rule-changed' } : null), serverRun, now());
      }
      // The log of the writes at a vendor keeps who decided (PAN-8213). Without it the decision counts all the same.
      const counts = outcome?.kind === 'taken' ? 'approve' : outcome?.kind === 'closed' && effect.status === 'waiting' && outcome.effect.status === 'denied' ? 'deny' : null;
      if (counts) await Promise.resolve(executorOf(effect.action)?.decided?.(effect, counts)).catch((error: unknown) => console.warn(`[managed-bots] a decision is not in the log: ${error instanceof Error ? error.message : String(error)}`));
      switch (outcome?.kind) {
        case 'taken': return { status: 200, body: { effect: seen(await run(outcome.effect)) } };
        case 'closed': {
          const denied = decision === 'deny' && effect.status === 'waiting' && outcome.effect.status === 'denied';
          return denied
            ? { status: 200, body: { effect: seen(outcome.effect) } }
            : { status: 409, body: { error: 'This step cannot be decided any more. If it is still needed, the bot has to ask again.', code: 'closed', effect: seen(outcome.effect) } };
        }
        case 'other-digest': return { status: 409, body: { error: 'This is not the step you looked at. Load the list again.', code: 'other-digest' } };
        case 'paused': return refusals.blocked('bot-unavailable');
        default: return { status: 404, body: { error: 'There is no such step.', code: 'unknown-effect' } };
      }
    },
  };
  return effects;
}
