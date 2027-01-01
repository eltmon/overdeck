/**
 * Starting a registered worker (PAN-3920 W13, D12–D15).
 *
 * A worker is a native Overdeck agent with role `worker`: `spawnRun` writes its
 * state.json, launches a persistent harness session in a pane on the host's
 * terminal backend (Herdr or tmux) and delivers the brief. It is never a
 * one-shot `claude -p` / `codex exec` run; the caller only observes it.
 *
 * Working directory (D14): a git worktree at `<workspace>/.swarm/worker-<n>/`
 * on branch `<feature-branch>-worker-<n>`, or, with `readOnly`, the issue
 * workspace itself behind a read-only git guard. `cwd` overrides both and must
 * resolve inside the issue workspace. In a workspace with several repositories `repo` names
 * the one the worktree is made in (PAN-8191). The project's primary checkout is never
 * a worker's directory: a read-write `--cwd` that resolves to one (symlinks
 * followed) is refused (PAN-4338); a `--read-only` worker is not checked.
 *
 * With hard budgets on, the worker reserves its budget before a worktree exists
 * (PAN-7866); a refusal leaves no worktree and no agent folder.
 *
 * Every start has a row in the delegation log (PAN-8211, `fleet/log-ledger.ts`), a refused one too.
 * The row is asked once more just before the worktree: a delegation canceled by then starts nothing.
 * So is the match of a request with required capabilities (PAN-8208, `confirm`).
 *
 * Every brief gets the house rules of the fleet policy (PAN-8209, `fleet/policy-apply.ts`), and the row says which version.
 *
 * While a vendor has one writer (PAN-8213, `fleet/owner-restrict.ts`), only a worker behind the sandbox of Claude Code starts, and no
 * brief with a key for that vendor does. Who the owner is changes nothing here: the owner is a managed bot and never a worker.
 *
 * Just before the budget the worker takes a place at the role `worker` of this computer (PAN-8212, `fleet/queue-admit.ts`). Without a
 * limit there is always one. When all are taken, `startWorker` answers at once with the id and the position, and nothing else exists yet.
 * `fleet/queue-drain.ts` calls it again with `turnOf` when the turn comes, and every check here is made again.
 *
 * `chrome` starts a Chrome helper (PAN-7838, `./chrome.ts`): always read-only, so no worktree.
 */
import { access, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { DelegationQueueTicket, EffortLevel, EffortSource } from '@overdeck/contracts';

import { DelegationCanceledError, ledgerLog, type LedgerLog } from '../../fleet/log-ledger.js';
import { openDelegation } from '../../fleet/log-open.js';
import { applyPolicy, briefFor, type PolicySnapshot, receiptOf, requireAllowed } from '../../fleet/policy-apply.js';
import { requireBoundary, requireNoCredential } from '../../fleet/owner-restrict.js';
import { abandonQueue, admitQueue, LOCAL_WORKERS, type QueueRecheck, startedQueue } from '../../fleet/queue-admit.js';
import type { RuntimeName } from '../../runtimes/types.js';
import type { PrimaryCheckoutMatch } from '../../projects/primary-checkout.js';
import { createItemWorktree, worktreeBranch } from '../../workspaces/item-worktree.js';
import type { AgentState } from '../agent-state-read.js';
import { removeAgentStateDir } from '../state-dir-removal.js';
import { resolveEffort, type EffortConfigSlice } from '../resolve-effort.js';
import { chromeHelperMarker } from './chrome-marker.js';
import { type ChromeHelperDeps, chromeHelperRefusal, chromeHelperRules, oneChromeStartAtATime } from './chrome.js';
import { readWorkerFacts, writeWorkerFacts as writeFacts, type WorkerFacts, type WorkerWork } from './facts.js';
import { agentsRoot, allocateWorkerId, isWorkerId, workerDir, workerNumber } from './ids.js';
import { checkWorkerGateway, resolveWorkerModel } from './model.js';
import { writeQueuedFacts } from './queued.js';

export { readWorkerFacts, type WorkerFacts } from './facts.js';

export interface StartWorkerOptions {
  issueId: string;
  /** The `--prompt` text, or the `--brief` file's content. */
  prompt: string;
  /** Agent id or conversation that spawns the worker; resolved by the CLI. */
  parentId: string | null;
  model?: string;
  harness?: RuntimeName;
  readOnly?: boolean;
  cwd?: string;
  /** The key of one repository of the workspace. */
  repo?: string;
  /** Optional label, stored in worker.json. */
  name?: string;
  effort?: string;
  /** PAN-7838: a helper in the operator's own Chrome. Only this machine's own doors may set it. */
  chrome?: boolean;
  /** PAN-4651 D-4651-3: the linked machine (and its parent) that asked for this worker through the work door. */
  startedBy?: { environmentId: string; parentId: string | null } | null;
  /** The row a door opened in the delegation log, or null when it could not. Absent: `startWorker` opens one. */
  delegationId?: string | null;
  /** PAN-8191: set by `work-supervise.ts` only. Without it a worker has that of the worker that started it. */
  work?: WorkerWork;
  /** PAN-8208: asked just before the launch. It throws when the worker may not take this work any more (`fleet/match-guard.ts`). */
  confirm?: () => Promise<void>;
  /** PAN-8209: the policy that this job was matched with. Absent: the policy as it is now. A door never takes it from a request. */
  policy?: PolicySnapshot;
  /** PAN-8212: what is asked again when the worker had to wait for a place. Absent: only whether its parent is still there. */
  recheck?: QueueRecheck;
  /** PAN-8212: for a step of Overdeck that waits for its workers itself, such as a council. It counts, also above the limit. */
  mustStart?: boolean;
}

export interface StartedWorker {
  id: string;
  cwd: string;
  branch: string | null;
  paneReady: true;
}

/** PAN-8212: it stands in line. It has an id to wait for, and no directory, budget or process. */
export interface WaitingWorker {
  id: string;
  cwd: null;
  branch: null;
  queue: DelegationQueueTicket;
}

/** What is kept of a waiting worker until its turn. */
export type QueuedWorkerRequest = Omit<StartWorkerOptions, 'confirm' | 'policy' | 'delegationId' | 'mustStart'>;

export type SpawnRunForWorker = (
  issueId: string,
  role: 'worker',
  options: {
    workspace: string;
    agentId: string;
    prompt: string;
    model?: string;
    harness?: RuntimeName;
    parentId?: string;
    gitGuardMode: 'default' | 'read-only';
    startedBy: string;
    registerConversation: false;
    extraEnvExports: string[];
    effort?: EffortLevel;
    effortSource?: EffortSource;
  },
) => Promise<AgentState>;

export interface StartWorkerDeps {
  spawnRun?: SpawnRunForWorker;
  createItemWorktree?: (workspacePath: string, itemId: string) => Promise<string>;
  worktreeBranch?: (path: string) => Promise<string | null>;
  resolveWorkspace?: (issueId: string) => string;
  /** Keeps `.swarm/` out of the commits of a repository whose `.gitignore` does not know it. */
  hideWorktrees?: (repoDir: string) => Promise<unknown>;
  repoRoots?: (issueId: string, workspace: string) => Promise<readonly { repoKey: string; dir: string }[]>;
  allocateWorkerId?: (issueId: string) => Promise<string>;
  findPrimaryCheckout?: (path: string) => Promise<PrimaryCheckoutMatch | null>;
  now?: () => Date;
  effortConfig?: EffortConfigSlice;
  resolveWorkerModel?: typeof resolveWorkerModel;
  checkWorkerGateway?: typeof checkWorkerGateway;
  chrome?: Partial<ChromeHelperDeps>;
  /** Throws `BudgetPausedError` when the worker does not fit its budgets. */
  reserveBudget?: (worker: { id: string; issueId: string; model?: string }) => Promise<void>;
  /** Gives back the reservation of a worker that did not start. */
  releaseBudget?: (id: string) => Promise<void>;
  /** PAN-8212: the id of a worker that waited and has its place now. Only `queue-drain.ts` sets it. */
  turnOf?: string;
  ledger?: Pick<LedgerLog, 'open' | 'governed' | 'admit' | 'launched' | 'refuse'>;
}

/** An agent id, a conversation tmux session, or `claude-session:<uuid>` (NFR-8). */
export const PARENT_ID_RE = /^[A-Za-z0-9_:.-]+$/;

/** Appended to every brief: how to hand the result back (D15). */
export function reportFooter(id: string): string {
  return [
    '---',
    'When you have finished this brief, write your final report as Markdown to a file and run:',
    `  pan worker report ${id} --file <that file>`,
    'Use --status blocked if you could not finish because you need a decision, --status failed if the brief cannot be done.',
    'Do not run pan done, pan review, or pan task done.',
  ].join('\n');
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function defaultSpawnRun(...args: Parameters<SpawnRunForWorker>): Promise<AgentState> {
  const { spawnRun } = await import('../spawn.js');
  return spawnRun(...args);
}

async function defaultReserveBudget({ id, issueId, model }: { id: string; issueId: string; model?: string }): Promise<void> {
  const { admitDelegatedGroup, budgetsEnforced } = await import('../../cloister/factory-limits-gate.js');
  if (!budgetsEnforced()) return;
  const { determineModel } = await import('../provider-env.js');
  // The model `spawnRun` picks for this worker.
  const selected = determineModel({ model, role: 'worker', spawnKey: `worker:${issueId}` });
  await admitDelegatedGroup({ issueId, groupId: id, launch: `worker ${id}`, members: [{ agentId: id, role: 'worker', model: selected }] });
}

async function defaultReleaseBudget(id: string): Promise<void> {
  const { releaseUnlaunched } = await import('../../cloister/factory-limits-gate.js');
  await releaseUnlaunched(id);
}

async function defaultResolveWorkspace(issueId: string): Promise<string> {
  const { defaultRunWorkspace } = await import('../spawn-prep.js');
  return defaultRunWorkspace(issueId);
}

async function defaultFindPrimaryCheckout(path: string): Promise<PrimaryCheckoutMatch | null> {
  const { findPrimaryCheckout } = await import('../../projects/primary-checkout.js');
  return findPrimaryCheckout(path);
}

async function defaultHideWorktrees(repoDir: string): Promise<unknown> {
  const { setExcludeBlock } = await import('../../git/worktree-exclude.js');
  return setExcludeBlock(repoDir, 'swarm', ['/.swarm/']);
}

async function defaultRepoRoots(issueId: string, workspace: string): Promise<readonly { repoKey: string; dir: string }[]> {
  const { resolveTrustedWorkspaceRepoRoots } = await import('../../git/trusted-git-env.js');
  return resolveTrustedWorkspaceRepoRoots(issueId, workspace);
}

/** The folder of one repository of the workspace. */
async function repoDir(issueId: string, workspace: string, repo: string, deps: StartWorkerDeps): Promise<string> {
  const roots = await (deps.repoRoots ?? defaultRepoRoots)(issueId, workspace);
  const root = roots.find(({ repoKey }) => repoKey === repo);
  if (!root) throw new Error(`${issueId}'s workspace has no repository ${JSON.stringify(repo)}; it has ${roots.map(({ repoKey }) => repoKey).join(', ')}.`);
  return root.dir;
}

export async function startWorker(options: StartWorkerOptions, deps: StartWorkerDeps = {}): Promise<StartedWorker | WaitingWorker> {
  const ledger = deps.ledger ?? ledgerLog;
  const delegationId = options.delegationId !== undefined ? options.delegationId
    : await openDelegation({ ...options, task: options.prompt }, ledger);
  try {
    const policy = options.policy ?? await applyPolicy({ issueId: options.issueId });
    requireAllowed(policy, 'role:worker');
    const start = (request: StartWorkerOptions) => launchWorker({ ...request, delegationId, policy }, deps, ledger);
    return await (options.chrome === true ? oneChromeStartAtATime(() => start({ ...options, readOnly: true })) : start(options));
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    ledger.refuse(delegationId, typeof code === 'string' ? code : null, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

async function launchWorker(options: StartWorkerOptions & { policy: PolicySnapshot }, deps: StartWorkerDeps, ledger: NonNullable<StartWorkerDeps['ledger']>): Promise<StartedWorker | WaitingWorker> {
  const issueId = options.issueId.toUpperCase();
  if (!options.prompt.trim()) throw new Error('The worker brief is empty.');
  if (options.parentId !== null && !PARENT_ID_RE.test(options.parentId)) {
    throw new Error(`Invalid parent id ${JSON.stringify(options.parentId)}: expected ${PARENT_ID_RE}.`);
  }
  const workspace = deps.resolveWorkspace ? deps.resolveWorkspace(issueId) : await defaultResolveWorkspace(issueId);
  if (!(await exists(workspace))) {
    throw new Error(`${issueId} has no workspace at ${workspace}. Run pan start ${issueId} first.`);
  }
  if (options.cwd && options.repo) throw new Error('Name a repository or a directory, not both.');
  const base = options.repo ? await repoDir(issueId, workspace, options.repo, deps) : workspace;
  let explicitCwd: string | null = null;
  if (options.cwd) {
    const requested = resolve(options.cwd);
    if (!(await exists(requested))) throw new Error(`--cwd ${requested} does not exist.`);
    // Both sides canonical: a symlink inside the workspace must not lead out of it.
    const [realWorkspace, realCwd] = await Promise.all([realpath(workspace), realpath(requested)]);
    if (!isInside(realWorkspace, realCwd)) {
      throw new Error(`--cwd ${requested} is outside ${issueId}'s workspace ${workspace}; a worker runs inside its issue workspace.`);
    }
    explicitCwd = realCwd;

    if (options.readOnly !== true) {
      const primary = await (deps.findPrimaryCheckout ?? defaultFindPrimaryCheckout)(realCwd);
      if (primary) {
        const label = primary.repoName ? `${primary.projectKey}/${primary.repoName}` : primary.projectKey;
        throw new Error(`--cwd ${requested} is the primary checkout of ${label}; use a worktree`);
      }
    }
  }

  requireBoundary(options.chrome ? 'claude-code' : options.harness);
  await requireNoCredential(options.prompt);

  // PAN-6595: a named harness must be able to run the model. Refuse here, before an id or a worktree exists.
  let { harness, model } = options;
  if (options.chrome) {
    const allowed = await chromeHelperRefusal({ issueId, harness, model }, deps.chrome);
    if ('refusal' in allowed) throw new Error(allowed.refusal);
    harness = 'claude-code';
    model = allowed.model;
  } else if (harness) {
    model = await (deps.resolveWorkerModel ?? resolveWorkerModel)({ issueId, harness, model });
  }
  if (!options.chrome) await (deps.checkWorkerGateway ?? checkWorkerGateway)({ issueId, harness, model });

  const workerEffort = resolveEffort({
    explicit: options.effort,
    role: 'worker',
    issueId,
    model,
    harness,
    config: deps.effortConfig,
  });
  if (workerEffort.warning) console.warn(`[worker] ${workerEffort.warning}`);

  const id = deps.turnOf ?? await (deps.allocateWorkerId ?? allocateWorkerId)(issueId);
  const readOnly = options.readOnly === true;
  const work = options.work ?? (options.parentId !== null && isWorkerId(options.parentId) ? (await readWorkerFacts(options.parentId))?.work : undefined);
  const facts = (cwd: string, branch: string | null): WorkerFacts => ({
    id,
    issueId,
    parentId: options.parentId,
    readOnly,
    cwd,
    branch,
    name: options.name?.trim() || null,
    startedAt: (deps.now ?? (() => new Date()))().toISOString(),
    ...(options.startedBy ? { startedBy: options.startedBy } : {}),
    ...(work ? { work } : {}),
  });

  let cwd = base;
  let branch: string | null = null;
  try {
    if (deps.turnOf === undefined) {
      const { confirm: _confirm, policy: _policy, delegationId = null, mustStart, ...request } = options;
      const admission = admitQueue({ workerId: id, delegationId, target: LOCAL_WORKERS, request: { ...request, issueId } satisfies QueuedWorkerRequest, mustStart });
      if (admission.state === 'waiting') {
        const { ticket } = admission;
        await writeQueuedFacts({
          id, issueId, parentId: options.parentId, name: options.name?.trim() || null, target: ticket.target, queuedAt: ticket.queuedAt,
          ...(options.startedBy ? { startedBy: options.startedBy } : {}), ...(work ? { work } : {}),
        });
        return { id, cwd: null, branch: null, queue: ticket };
      }
    }
    await (deps.reserveBudget ?? defaultReserveBudget)({ id, issueId, model });
    await options.confirm?.();
    if (!ledger.admit(options.delegationId ?? null, id)) throw new DelegationCanceledError();
    ledger.governed(options.delegationId ?? null, receiptOf(options.policy, 'local'));
    // Before the launch: the launcher reads it.
    if (options.chrome) await writeFile(chromeHelperMarker(id), '');
    if (explicitCwd) cwd = explicitCwd;
    else if (!readOnly) {
      if (base !== workspace) await (deps.hideWorktrees ?? defaultHideWorktrees)(base);
      cwd = await (deps.createItemWorktree ?? createItemWorktree)(base, `worker-${workerNumber(id)}`);
      branch = await (deps.worktreeBranch ?? worktreeBranch)(cwd);
    }

    const state = await (deps.spawnRun ?? defaultSpawnRun)(issueId, 'worker', {
      workspace: cwd,
      agentId: id,
      prompt: [briefFor(options.policy, options.prompt, 'local'), ...(options.chrome ? [chromeHelperRules()] : []), reportFooter(id)].join('\n\n'),
      model,
      harness,
      ...(options.parentId ? { parentId: options.parentId } : {}),
      gitGuardMode: readOnly ? 'read-only' : 'default',
      startedBy: 'pan-worker',
      registerConversation: false,
      extraEnvExports: [`export OVERDECK_WORKER_PARENT=${JSON.stringify(options.parentId ?? '')}`],
      effort: workerEffort.effort,
      effortSource: workerEffort.source,
    });
    ledger.launched(options.delegationId ?? null, state.model, state.harness);
    startedQueue(id);
  } catch (error) {
    await (deps.releaseBudget ?? defaultReleaseBudget)(id);
    if (await exists(join(workerDir(id), 'state.json'))) {
      // The pane may exist (spawnRun records backend/paneId before it fails),
      // so keep the directory and its facts; the caller prints the id to stop it.
      await writeFacts(facts(cwd, branch)).catch(() => {});
      // It keeps its place until somebody sees that it is gone.
      startedQueue(id);
    } else {
      abandonQueue(id, error instanceof Error ? error.message : String(error));
      // Nothing was launched: drop the claim so `pan worker list` shows no phantom. Somebody may wait for one that stood in line.
      if (deps.turnOf === undefined) await removeAgentStateDir(workerDir(id), agentsRoot()).catch(() => {});
    }
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { workerId: id });
  }

  await writeFacts(facts(cwd, branch)).catch((error: unknown) => {
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { workerId: id });
  });
  return { id, cwd, branch, paneReady: true };
}
