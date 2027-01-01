/**
 * PAN-8191: starts one worker for the work of a managed bot, through the door that everybody's workers go through. Part of
 * `work-supervise.ts`. See docs/managed-bots/work.md.
 *
 * Each start has a row in the delegation log, with the session of the bot as the one who asked. A task with `capabilities` is held to
 * them by `fleet/match-guard.ts` like every other request (PAN-8208): now, and again just before the launch.
 *
 * - The target is always a worker on this computer. The operator allowed a brief for a worker in the workspace of the issue, so no
 *   tag can send it to an external agent.
 * - The session of a bot sees no agents (`agent-directory-targets.ts`). The match uses the view of the operator, whose yes in person
 *   starts the task, and only the operator reads the names in the decision.
 * - The job is known by its brief and not by the prompt, whose marker lines are new each time. So a later try is the same job, and
 *   an exception that the operator allowed fits it.
 */
import type { WorkerWork } from '../../../../lib/agents/worker/facts.js';
import { startWorker, type StartWorkerOptions } from '../../../../lib/agents/worker/start.js';
import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import { type MatchedWorkerDeps, startMatchedWorker, startWorkerFromBody } from '../../routes/workers.js';

export interface ManagedBotWorkerRequest {
  readonly issueId: string;
  readonly name: string;
  readonly brief: string;
  /** The brief with everything around it, as the worker gets it. */
  readonly prompt: string;
  readonly readOnly: boolean;
  readonly repo?: string;
  readonly model?: string;
  readonly harness?: string;
  readonly capabilities?: readonly string[];
  readonly parentId: string;
  readonly work: WorkerWork;
  /** The session of the bot. */
  readonly actorId: string | null;
  /** Asked just before the launch. It throws when the work may not go on any more. */
  readonly confirm: () => Promise<void>;
}

export interface ManagedBotWorkerDeps extends Pick<MatchedWorkerDeps, 'targets' | 'policy'> {
  start?: typeof startWorker;
  selfId?: () => Promise<string>;
}

export async function launchManagedBotWorker(request: ManagedBotWorkerRequest, deps: ManagedBotWorkerDeps = {}): Promise<{ status: number; body: object }> {
  const { issueId, name, brief, prompt, readOnly, repo, model, harness, capabilities, parentId, work, actorId, confirm } = request;
  const start = (options: StartWorkerOptions) => (deps.start ?? startWorker)({
    ...options, prompt, parentId, work,
    async confirm() {
      await confirm();
      await options.confirm?.();
    },
  });
  const body = { issueId, name, readOnly, repo, model, harness };
  const job = `${work.id}/${work.task}`;
  if (capabilities === undefined) return startWorkerFromBody({ ...body, prompt }, start, actorId, { parentId, task: brief, inputs: [job] });
  const selfId = await (deps.selfId ?? (async () => (await ensureEnvironmentIdentity()).environmentId))();
  const { status, body: answer } = await startMatchedWorker(
    { kind: 'internal-token' },
    { ...body, prompt: brief, parentId, capabilities, target: `${selfId}/role:worker` },
    { targets: deps.targets, policy: deps.policy, start, onBehalf: { actorId, job } },
  );
  return { status, body: answer as object };
}
