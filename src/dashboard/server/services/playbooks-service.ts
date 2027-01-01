/**
 * Playbooks at this dashboard (PAN-8214): who may list, preview and start them, and how a step reaches an agent.
 * `src/lib/fleet/playbooks-run.ts` decides what a run does next.
 *
 * Each step goes through `startMatchedWorker`, the door of every delegation by capability, with the credential of the requester as it
 * is at that moment (`queue-grant.ts`). The run keeps only the id of that credential. So a token that was revoked starts no more steps, and the
 * agents, the policy, the limits, the owner of a vendor and the budget are judged as if the requester had asked for the step.
 *
 * - The operator works on every run and can name any issue. An agent or a conversation works on its own issue, and sees its own runs only.
 *   A linked computer, a teammate and the session of a managed bot have no access here.
 * - Only the operator's own sign-in (`directory.editor`) decides about a step. No token has that, and neither has the CLI.
 *
 * `main.ts` starts `playbookRuns`, and never in a peer dashboard, which shares the database.
 */
import type { PlaybookEntry, PlaybookList, PlaybookOrigin, PlaybookPreview, PlaybookPreviewStep, PlaybookProblem, PlaybookRun, PlaybookRuns, PlaybookStep } from '@overdeck/contracts';

import { emitActivityEntry } from '../../../lib/activity-logger.js';
import { WAIT_STARTUP_GRACE_MS, waitForWorkerReport } from '../../../lib/agents/worker/wait.js';
import { waitForAnyWorker } from '../../../lib/agents/worker/wait-any.js';
import { ledgerLog } from '../../../lib/fleet/log-ledger.js';
import { openDelegation } from '../../../lib/fleet/log-open.js';
import { refusesAtWorkerDoor } from '../../../lib/fleet/match-guard.js';
import { resolveMatch } from '../../../lib/fleet/match-resolve.js';
import { vendorLabel } from '../../../lib/fleet/owner-vendors.js';
import { type LoadedPlaybook, type LoadedPlaybooks, loadPlaybooks } from '../../../lib/fleet/playbooks-load.js';
import type { PlaybookRequester } from '../../../lib/fleet/playbooks-records.js';
import { choosePlaybook, type PlaybookAccess, type PlaybookRequest, PlaybookRunError, type PlaybookRunner, publicProblems, runPlaybooks, type StepAnswer, type StepFound } from '../../../lib/fleet/playbooks-run.js';
import { originText } from '../../../lib/fleet/playbooks-table.js';
import { type PlaybookTarget, type PlaybookWorld, validatePlaybooks, writesIn } from '../../../lib/fleet/playbooks-validate.js';
import { applyPolicy, FleetPolicyError } from '../../../lib/fleet/policy-apply.js';
import type { PolicyTarget } from '../../../lib/fleet/policy-compile.js';
import { type LoadedPolicy, loadPolicy, OPERATOR_SCOPE, type PolicyScope, scopeOfIssue, scopeOfProject } from '../../../lib/fleet/policy-load.js';
import { queueEntryOfDelegation } from '../../../lib/fleet/queue-admit.js';
import { listProjectsSync, resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { readJsonResponse } from '../routes/machines-work.js';
import { credentialScopes, type DashboardCredential } from '../routes/dashboard-auth.js';
import { handleWorkerStop, type MatchedWorkerDeps, startMatchedWorker, tokenActor } from '../routes/workers.js';
import { isPersonCredential } from '../person-credential.js';
import { credentialNow, grantOf } from '../queue-grant.js';
import { type SelfCallerDeps, selfCallerFromCredential } from '../self-caller.js';
import { buildTargetDirectory, type TargetDirectory } from './agent-directory-targets.js';

export interface PlaybooksServiceDeps {
  directory?: Pick<TargetDirectory, 'list' | 'policyTargets' | 'editor'>;
  caller?: SelfCallerDeps;
  /** What the door of a step uses instead of the real thing. */
  matched?: Omit<MatchedWorkerDeps, 'prefer' | 'onBehalf'>;
  credential?: typeof credentialNow;
  project?: (issueId: string) => { readonly projectKey: string } | null;
  stop?: (workerId: string) => Promise<void>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  isProcessAlive?: (pid: number) => boolean;
}

/** What a preview can look at: a playbook that is there, or a text that is not saved. */
export interface PreviewRequest extends Omit<PlaybookRequest, 'inputs'> {
  readonly text?: string | null;
  readonly issueId?: string | null;
  readonly projectKey?: string | null;
}

export interface PlaybooksService extends Omit<PlaybookRunner, 'start' | 'decide'> {
  /** Null for a credential that has no access to playbooks. */
  accessOf(credential: DashboardCredential | null): PlaybookAccess | null;
  available(credential: DashboardCredential | null, at: Pick<PreviewRequest, 'issueId' | 'projectKey'>): Promise<PlaybookList>;
  /** What this credential sees of the runs, the newest first. */
  runs(credential: DashboardCredential | null, filter: { readonly issueId?: string; readonly limit: number }): Promise<PlaybookRuns>;
  /** Who would get each step now, with the checks of a real run. It starts nothing. */
  preview(credential: DashboardCredential | null, request: PreviewRequest): Promise<PlaybookPreview>;
  begin(credential: DashboardCredential | null, request: PlaybookRequest & { readonly issueId?: string | null }): ReturnType<PlaybookRunner['start']>;
  answer(credential: DashboardCredential | null, id: string, answer: { readonly digest: unknown; readonly approve: unknown }): Promise<PlaybookRun>;
}

const ISSUE = /^[A-Za-z][A-Za-z0-9_-]*\d$/;
const OWNER = (tag: string) => ({ id: 'owner', name: `the one agent that writes at ${vendorLabel(tag.slice('write:'.length))}` });
const writeTagOf = ({ requires }: Pick<PlaybookStep, 'requires'>): string | undefined => requires.find((tag) => tag.startsWith('write:'));
/** A text that nobody has saved. It is checked like a file of the operator. */
const UNSAVED: PlaybookOrigin = { kind: 'operator', file: '', projectKey: null, pack: null };

export function servePlaybooks(deps: PlaybooksServiceDeps = {}): PlaybooksService {
  const directory = deps.directory ?? buildTargetDirectory();
  const credentialOf = deps.credential ?? credentialNow;
  const projectOf = deps.project ?? resolveProjectFromIssueSync;
  const closes = refusesAtWorkerDoor();

  const targetsFor = async (credential: DashboardCredential | null): Promise<PlaybookTarget[]> => (await directory.list(credential)).map((target) => ({
    id: target.id, name: target.name, tags: target.tags.map(({ tag }) => tag), closed: target.selectable ? closes(target) : target.unavailable ?? 'It takes no work now.',
  }));
  const load = (scope: PolicyScope, credential: DashboardCredential | null): Promise<LoadedPlaybooks> => loadPlaybooks(scope, { everyone: directory.policyTargets, visible: () => targetsFor(credential) });
  async function worldFor(scope: PolicyScope, credential: DashboardCredential): Promise<PlaybookWorld & { everyone: readonly PolicyTarget[]; policy: LoadedPolicy }> {
    const everyone = await directory.policyTargets();
    const [targets, policy] = await Promise.all([targetsFor(credential), loadPolicy(scope, async () => everyone)]);
    return { everyone, targets, writes: writesIn(everyone), policy };
  }

  const runner = runPlaybooks({
    load: (issueId, { grant }) => load(scopeOfIssue(issueId), credentialOf(grant)),
    async world({ issueId, requester }) {
      const credential = credentialOf(requester.grant);
      return credential && worldFor(scopeOfIssue(issueId), credential);
    },
    open: ({ run, version, step, brief }) => openDelegation({
      issueId: run.issueId, parentId: run.requester.actorId, actorId: run.requester.actorId, task: brief, capabilities: step.requires, inputs: [run.id, step.id],
      playbook: { id: version.definition.id, revision: version.revision, run: run.id, step: step.id },
    }),
    async start({ run, version, step, brief }, delegationId): Promise<StepAnswer> {
      const credential = credentialOf(run.requester.grant);
      if (credential === null) return { ok: false, code: 'access-lost', error: 'The access of whoever asked was taken away or has ended.' };
      const { status, body } = await startMatchedWorker(credential, {
        issueId: run.issueId, prompt: brief, name: `${version.definition.id} ${step.id}`, capabilities: step.requires, ...(step.taskType === null ? {} : { taskType: step.taskType }),
        ...(run.requester.actorId === null ? {} : { parentId: run.requester.actorId }),
      }, { ...deps.matched, ...(deps.caller ? { caller: deps.caller } : {}), prefer: step.prefer }, delegationId);
      const { id, target, code, error } = body as { id?: string; target?: { id: string; name: string }; code?: string; error?: string };
      if (status !== 200 || id === undefined) return { ok: false, code: code ?? 'refused', error: error ?? 'The step was refused.' };
      const write = writeTagOf(step);
      return { ok: true, workerId: id, agent: target ?? (write === undefined ? { id: 'worker', name: 'a worker' } : OWNER(write)) };
    },
    async find(delegationId): Promise<StepFound> {
      const record = ledgerLog.get(delegationId);
      if (record === null) return { kind: 'unknown' };
      const workerId = record.workerId ?? queueEntryOfDelegation(delegationId)?.workerId ?? null;
      if (workerId !== null) {
        const write = writeTagOf({ requires: record.capabilities });
        const chosen = record.selection.match?.target;
        return { kind: 'worker', workerId, agent: write !== undefined ? OWNER(write) : chosen ? { id: chosen.id, name: chosen.label } : { id: record.target.id, name: record.target.label } };
      }
      if (record.state === 'ended') return { kind: 'refused', code: record.decisions.at(-1)?.code ?? record.outcome ?? 'refused', error: record.reason ?? 'The delegation ended before it started.' };
      // Nothing starts under this row from here on, whoever still holds it.
      return ledgerLog.cancelUnstarted(delegationId) ? { kind: 'not-started' } : { kind: 'unknown' };
    },
    async look(workerId, startedAtMs) {
      const startupGraceMs = Math.max(0, WAIT_STARTUP_GRACE_MS - (Date.now() - startedAtMs));
      const outcome = await waitForAnyWorker(workerId, { timeoutMs: 0, startupGraceMs }, waitForWorkerReport);
      if (outcome.kind === 'timeout') return null;
      if (outcome.kind === 'report') return { kind: 'report', report: outcome.report };
      return { kind: 'ended', reason: outcome.kind === 'idle-without-report' ? `${workerId} has done nothing for a long time.` : `${workerId} is not running any more.` };
    },
    stop: deps.stop ?? (async (workerId) => {
      const { status, body } = readJsonResponse(await handleWorkerStop(workerId, null));
      if (status !== 200) throw new Error((body as { error?: string }).error ?? `status ${status}`);
    }),
    note: ({ id, issueId, state }, message) => emitActivityEntry({
      source: 'dashboard', level: state === 'waiting' || state === 'stopped' ? 'warn' : 'info', audience: 'timeline', message, issueId, details: JSON.stringify({ playbookRun: id }),
    }),
    ...(deps.sleep ? { sleep: deps.sleep } : {}), ...(deps.isProcessAlive ? { isProcessAlive: deps.isProcessAlive } : {}),
  });

  const accessOf = (credential: DashboardCredential | null): PlaybookAccess | null => {
    if (credential === null) return null;
    const actorId = tokenActor(credential);
    if (actorId !== null) return { actorId };
    return credential.kind === 'internal-token' || isPersonCredential(credential) || (credential.kind === 'token' && credentialScopes(credential).includes('admin')) ? 'all' : null;
  };
  const requireAccess = (credential: DashboardCredential | null): PlaybookAccess => {
    const access = accessOf(credential);
    if (access === null) throw new PlaybookRunError('not-allowed', 'You have no access to the playbooks of this Overdeck.');
    return access;
  };
  /** The issue of an agent comes from its token. The operator names one. */
  function issueFor(credential: DashboardCredential | null, asked: string | null | undefined): string | null {
    const named = asked ? asked.trim().toUpperCase() : null;
    if (named !== null && !ISSUE.test(named)) throw new PlaybookRunError('not-allowed', 'issueId must be the id of an issue, such as PAN-12.');
    if (requireAccess(credential) === 'all') return named;
    const self = selfCallerFromCredential(credential, deps.caller);
    const own = self.ok ? self.caller.issueId?.toUpperCase() ?? null : null;
    if (named !== null && named !== own) throw new PlaybookRunError('not-allowed', 'An agent uses playbooks for its own issue only.');
    return own;
  }
  const scopeFor = (credential: DashboardCredential | null, { issueId, projectKey }: Pick<PreviewRequest, 'issueId' | 'projectKey'>): PolicyScope => {
    const issue = issueFor(credential, issueId);
    if (issue !== null) return scopeOfIssue(issue);
    return requireAccess(credential) === 'all' && projectKey ? scopeOfProject(projectKey) : OPERATOR_SCOPE;
  };
  const problemsFor = (isOperator: boolean, problems: readonly PlaybookProblem[]): readonly PlaybookProblem[] => (isOperator ? problems : publicProblems(problems));

  async function previewStep(step: PlaybookStep, credential: DashboardCredential, scope: PolicyScope, everyone: readonly PolicyTarget[]): Promise<PlaybookPreviewStep> {
    const base = { id: step.id, task: step.task, requires: step.requires, uses: step.uses, approval: step.approval };
    const write = writeTagOf(step);
    if (write !== undefined) {
      return writesIn(everyone).has(write) ? { ...base, agent: OWNER(write), reason: 'Only this agent may write there. The operator approves each change.', missing: [] }
        : { ...base, agent: null, reason: `No agent is the one writer at ${vendorLabel(write.slice('write:'.length))}.`, missing: [write] };
    }
    try {
      const policy = await applyPolicy({ issueId: null, scope, task: step.taskType }, { directory: async () => everyone });
      const tags = [...new Set([...step.requires, ...policy.requires])].sort();
      const match = resolveMatch({ tags, taskType: step.taskType, refuses: closes, prefer: step.prefer }, await directory.list(credential), policy.match);
      return match.ok ? { ...base, agent: { id: match.target.id, name: match.target.name }, reason: match.reason, missing: [] } : { ...base, agent: null, reason: match.error, missing: match.missing };
    } catch (error) {
      if (error instanceof FleetPolicyError) return { ...base, agent: null, reason: error.message, missing: [] };
      throw error;
    }
  }

  return {
    ...runner,
    accessOf,

    async available(credential, at) {
      const scope = scopeFor(credential, at);
      const [{ playbooks, problems }, editor] = await Promise.all([load(scope, credential), directory.editor(credential)]);
      return {
        playbooks: playbooks.map(({ id, definition, version, origin }): PlaybookEntry => ({
          id, title: definition.title, match: definition.match, inputs: definition.inputs, steps: definition.steps.map(({ id: step, requires, approval }) => ({ id: step, requires, approval })),
          revision: version?.revision ?? null, from: originText(origin),
        })),
        problems: problemsFor(editor !== null, problems),
        projects: editor === null ? [] : listProjectsSync().map(({ key, config }) => ({ key, name: config.name })),
        mayDecide: editor !== null,
      };
    },

    runs: async (credential, filter) => ({ runs: runner.list(requireAccess(credential), filter), mayDecide: await directory.editor(credential) !== null }),

    async preview(credential, request) {
      const scope = scopeFor(credential, request);
      const isOperator = await directory.editor(credential) !== null;
      let playbook: Omit<LoadedPlaybook, 'valid'> | undefined;
      let problems: readonly PlaybookProblem[];
      if (request.text) {
        const { everyone: _everyone, ...world } = await worldFor(scope, credential!);
        const checked = validatePlaybooks([{ origin: UNSAVED, text: request.text }], world);
        problems = checked.problems;
        playbook = checked.playbooks[0] && { ...checked.playbooks[0], version: null };
      } else {
        const loaded = await load(scope, credential);
        // One that cannot run is shown with the reason. That is what a preview is for.
        playbook = request.playbook ? loaded.playbooks.find(({ id }) => id === request.playbook) : undefined;
        playbook ??= choosePlaybook(loaded, request);
        problems = loaded.problems.filter((problem) => problem.playbook === playbook!.id);
      }
      if (!playbook) return { playbook: null, ready: false, inputs: [], steps: [], problems: problemsFor(isOperator, problems) };
      const { id, definition, version, origin } = playbook;
      const everyone = await directory.policyTargets();
      const steps = await Promise.all(definition.steps.map((step) => previewStep(step, credential!, scope, everyone)));
      return {
        playbook: { id, title: definition.title, revision: version?.revision ?? null, from: request.text ? 'a text that is not saved' : originText(origin) },
        ready: steps.every(({ agent }) => agent !== null) && !problems.some(({ severity }) => severity === 'error'),
        inputs: definition.inputs, steps, problems: problemsFor(isOperator, problems),
      };
    },

    async begin(credential, { issueId, ...request }) {
      const access = requireAccess(credential);
      const issue = issueFor(credential, issueId);
      if (issue === null) throw new PlaybookRunError('not-allowed', 'A run needs an issue, because each step is work on one. Name it with issueId; an agent without an issue cannot start one.');
      const project = projectOf(issue);
      if (project === null) throw new PlaybookRunError('not-allowed', `No registered project has the issue ${issue}.`);
      const requester: PlaybookRequester = { grant: grantOf(credential), actorId: access === 'all' ? null : access.actorId };
      return runner.start(request, { issueId: issue, projectKey: project.projectKey, requester });
    },

    answer: async (credential, id, answer) => runner.decide(await directory.editor(credential), id, answer),
  };
}

/** The one of this home. */
export const playbookRuns = servePlaybooks();
