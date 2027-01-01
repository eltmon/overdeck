/**
 * Carries out a playbook, step by step (PAN-8214). `playbooks-records.ts` keeps the runs, `playbooks-evidence.ts` reads and compares.
 *
 * A run keeps the version of the playbook that it began with. Before each step everything else is looked at again: whether the
 * requester still has access, and whether the version still fits the agents and the fleet policy of now. Each step then goes
 * through the door of every other delegation (`deps.start`), with the access of the requester. So a playbook, whoever wrote or chose it, gives nobody a
 * right, and grants, limits, the one writer of a vendor and the budget count as always.
 *
 * - A step counts when its agent reported `done`, all declared evidence is there with the right type, no `stop` condition is true and
 *   every `success` condition is. Anything else ends the run with the reason. Nothing is tried again by itself.
 * - Before a protected step, and when an `escalate` condition is true, the run waits for the operator in person (`decide`). The yes is for
 *   one digest: run, step, try, version, what the step gets and the fleet policy. When one of them changes before the start, the
 *   question comes again. What the requester, an agent or a text says is never a yes.
 * - `retry` begins again at the step that stopped, at most `TRIES_MAX` times for a step. An accepted step never starts again.
 *
 * A restart. A step is written down as `starting` and gets its row in the delegation log before it starts, and the worker right after. Whoever finds
 * it `starting` later, without the process that did it, asks the log (`deps.find`): a worker is followed, and a step that cannot have
 * started starts now. When nobody knows, the run stops, because a second start could do the work twice.
 *
 * A trigger or a chat uses `start` as everybody does: an id or a kind of work, and the inputs. There is no field for a right, a tag or an agent.
 */
import { createHash, randomUUID } from 'node:crypto';

import type { PlaybookDefinition, PlaybookProblem, PlaybookRun, PlaybookStep, PlaybookValue } from '@overdeck/contracts';

import type { WorkerReport } from '../agents/worker/report.js';
import { redactSensitiveText } from '../secret-redaction.js';
import { briefOf, judge, readEvidence, readInputs, type UsedValue } from './playbooks-evidence.js';
import { type LoadedPlaybook, type LoadedPlaybooks, playbookRevision, type PlaybookRevision } from './playbooks-load.js';
import { addRun, changeRun, getRun, listRuns, type PlaybookRequester, runningRuns, type StoredRun, type StoredStep } from './playbooks-records.js';
import { originText } from './playbooks-table.js';
import { checkDefinition, type PlaybookWorld } from './playbooks-validate.js';
import { normalizeTag, type TagEditor } from './tags-catalog.js';

/** How often one step can be tried. */
export const TRIES_MAX = 3;
/** Runs of one requester that are not over. */
export const OPEN_RUNS_MAX = 20;
export const PLAYBOOK_LOOK_MS = 3_000;
const WAIT_POLL_MS = 1_000;
/** What a worker said about a failure, in the reason of a run. */
const SAID_MAX = 300;
/** The whole reason. */
const REASON_MAX = 2_000;

/** This process, in the steps that it starts. */
export const PLAYBOOK_PROCESS = `${process.pid}:${randomUUID()}`;

export type PlaybookRunErrorCode =
  | 'nothing-asked' | 'unknown-playbook' | 'choose-playbook' | 'playbook-invalid' | 'stale-revision' | 'invalid-inputs' | 'too-many-runs'
  | 'unknown-run' | 'not-allowed' | 'not-waiting' | 'not-stopped' | 'no-tries-left' | 'already-over';

export class PlaybookRunError extends Error {
  constructor(readonly code: PlaybookRunErrorCode, message: string, /** More for the answer: the choices, or the problems. */ readonly detail: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = 'PlaybookRunError';
  }
}

/** Who reads or changes a run: the operator all of them, an agent or conversation its own. */
export type PlaybookAccess = 'all' | { readonly actorId: string };

/** All that a request can say. */
export interface PlaybookRequest {
  readonly playbook?: string | null;
  /** A kind of work, instead of an id. */
  readonly task?: string | null;
  /** The version that the requester looked at. With another one nothing starts. */
  readonly revision?: number | null;
  readonly inputs?: Readonly<Record<string, unknown>>;
}

export interface StepStart {
  readonly run: StoredRun;
  readonly version: PlaybookRevision;
  readonly step: PlaybookStep;
  readonly brief: string;
}

export type StepAnswer =
  | { readonly ok: true; readonly workerId: string; readonly agent: { readonly id: string; readonly name: string } }
  | { readonly ok: false; readonly code: string; readonly error: string };

export type StepFound = { readonly kind: 'worker'; readonly workerId: string; readonly agent: { readonly id: string; readonly name: string } }
  /** It did not start, and it never will. */
  | { readonly kind: 'not-started' }
  | { readonly kind: 'refused'; readonly code: string; readonly error: string }
  | { readonly kind: 'unknown' };

/** `report` or the end without one; null while the worker may still do something. */
export type StepEnd = { readonly kind: 'report'; readonly report: Pick<WorkerReport, 'status' | 'body' | 'files'> } | { readonly kind: 'ended'; readonly reason: string };

export interface PlaybookRunDeps {
  now?: () => number;
  /** The playbooks that count for an issue, as this requester sees the agents. */
  load: (issueId: string, requester: PlaybookRequester) => Promise<LoadedPlaybooks>;
  /** The agents and the policy of now; null when the access of the requester was taken away or has ended. */
  world: (run: StoredRun) => Promise<PlaybookWorld & { readonly policy: { readonly revision: number | null } } | null>;
  /** Opens the row of the step in the delegation log. */
  open: (start: StepStart) => Promise<string | null>;
  /** Hands the step to the door of every delegation, under that row. */
  start: (start: StepStart, delegationId: string) => Promise<StepAnswer>;
  /** What became of a start that nobody finished. */
  find: (delegationId: string) => Promise<StepFound>;
  look: (workerId: string, startedAtMs: number) => Promise<StepEnd | null>;
  stop: (workerId: string) => Promise<void>;
  /** For the timeline of the operator. */
  note?: (run: PlaybookRun, text: string) => void;
  isProcessAlive?: (pid: number) => boolean;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface PlaybookRunner {
  start(request: PlaybookRequest, at: { readonly issueId: string; readonly projectKey: string | null; readonly requester: PlaybookRequester }): Promise<{ readonly run: PlaybookRun; readonly isNew: boolean; readonly message: string }>;
  /** The operator in person answers the question with this digest. */
  decide(operator: TagEditor | null, id: string, answer: { readonly digest: unknown; readonly approve: unknown }): Promise<PlaybookRun>;
  retry(access: PlaybookAccess, id: string): Promise<PlaybookRun>;
  cancel(access: PlaybookAccess, id: string): Promise<PlaybookRun>;
  get(access: PlaybookAccess, id: string): PlaybookRun;
  list(access: PlaybookAccess, filter: { readonly issueId?: string; readonly limit: number }): PlaybookRun[];
  /** Answers when the run does not go on by itself any more, or after `timeoutMs`. */
  wait(access: PlaybookAccess, id: string, timeoutMs: number, signal?: AbortSignal): Promise<PlaybookRun>;
  /** One look at every run. */
  pass(): Promise<void>;
  startLooking(): void;
  close(): void;
}

const digestOf = (...parts: readonly unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
/** One line without secrets. */
const lineOf = (text: string, max: number): string => {
  const line = redactSensitiveText(text).replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
};
const messageOf = (error: unknown): string => redactSensitiveText(error instanceof Error ? error.message : String(error));
const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
const sortedEntries = (values: Readonly<Record<string, unknown>>) => Object.entries(values).sort(([a], [b]) => (a < b ? -1 : 1));

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const pause = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

const choiceOf = ({ id, definition, version, origin }: LoadedPlaybook) => ({ id, title: definition.title, revision: version!.revision, from: originText(origin) });

/** The one playbook that a request means. An id wins; a kind of work has to mean exactly one. Throws `PlaybookRunError`. */
export function choosePlaybook({ playbooks, problems }: Pick<LoadedPlaybooks, 'playbooks' | 'problems'>, { playbook, task, revision }: PlaybookRequest): LoadedPlaybook & { readonly version: PlaybookRevision } {
  const usable = playbooks.filter((one) => one.version !== null);
  let found: LoadedPlaybook | undefined;
  if (playbook) {
    const named = playbooks.filter(({ id }) => id === playbook);
    found = named.find(({ version }) => version !== null);
    const wrong = problems.filter((problem) => problem.playbook === playbook && problem.severity === 'error');
    if (!found && (named.length > 0 || wrong.length > 0)) throw new PlaybookRunError('playbook-invalid', `${playbook} has an error, so it does not run.`, { problems: wrong });
    if (!found) throw new PlaybookRunError('unknown-playbook', 'There is no playbook with this id for this work.', { choices: usable.map(choiceOf) });
  } else {
    const kind = task ? normalizeTag(task) : null;
    if (kind === null) throw new PlaybookRunError('nothing-asked', 'Name the playbook by its id, or the kind of work in one or two words.');
    const fitting = usable.filter(({ definition }) => definition.match.includes(kind));
    if (fitting.length > 1) throw new PlaybookRunError('choose-playbook', `${fitting.length} playbooks are for ${kind}. Choose one by its id.`, { choices: fitting.map(choiceOf) });
    found = fitting[0];
    if (!found) throw new PlaybookRunError('unknown-playbook', `No playbook that can run is for ${kind}.`, { choices: usable.map(choiceOf) });
  }
  const { version } = found;
  if (revision !== undefined && revision !== null && revision !== version!.revision) {
    throw new PlaybookRunError('stale-revision', `${found.id} has version ${version!.revision} now, and you asked for ${revision}. Look at it again.`, { revision: version!.revision });
  }
  return { ...found, version: version! };
}

const newStep = (id: string, attempt: number): StoredStep =>
  ({ id, state: 'pending', attempt, agent: null, workerId: null, delegationId: null, evidence: {}, startedAt: null, endedAt: null, approved: null, startedBy: null });

/** What an input or an earlier step gives to this one. A reference always has a value here, or its field was optional. */
function usedBy(step: PlaybookStep, { inputs, steps }: StoredRun, definition: PlaybookDefinition): UsedValue[] {
  return step.uses.flatMap((name): UsedValue[] => {
    const [from, field] = name.split('.') as [string, string | undefined];
    if (field === undefined) return Object.hasOwn(inputs, from) ? [{ name, value: inputs[from]!, about: definition.inputs.find((input) => input.name === from)?.about ?? null, fileOf: null }] : [];
    const earlier = steps.find(({ id }) => id === from);
    if (earlier?.state !== 'accepted' || !Object.hasOwn(earlier.evidence, field)) return [];
    const { type, about } = definition.steps.find(({ id }) => id === from)!.evidence.find((one) => one.name === field)!;
    return [{ name, value: earlier.evidence[field]!, about, fileOf: type === 'file' ? earlier.workerId : null }];
  });
}

/** A run as people see it, with nothing about the access that asked. */
export function viewOf(run: StoredRun): PlaybookRun {
  const { definition, revision, origin } = playbookRevision(run.playbookKey)!;
  const { steps, stop, question, decisions } = run;
  const evidence = definition.output.evidence.flatMap((name) => {
    const [from, field] = name.split('.') as [string, string];
    const step = steps.find(({ id, state }) => id === from && state === 'accepted');
    if (!step || !Object.hasOwn(step.evidence, field)) return [];
    const isFile = definition.steps.find(({ id }) => id === from)!.evidence.some((one) => one.name === field && one.type === 'file');
    return [{ name, value: step.evidence[field] as PlaybookValue, workerId: isFile ? step.workerId : null }];
  });
  return {
    id: run.id, revision: run.revision, playbook: { id: definition.id, title: definition.title, revision, from: originText(origin) },
    issueId: run.issueId, projectKey: run.projectKey, requestedBy: run.requester.actorId, state: run.state,
    steps: steps.map(({ approved: _approved, startedBy: _startedBy, ...step }) => step),
    question, decisions, stop,
    triesLeft: run.state === 'stopped' ? Math.max(0, TRIES_MAX - steps[run.position]!.attempt) : 0,
    result: {
      title: definition.output.title,
      evidence,
      unresolved: [
        ...decisions.filter(({ kind, answer }) => kind === 'go-on' && answer === 'yes').map(({ text }) => `${text} The operator accepted it.`),
        ...(question ? [question.text] : []),
        ...(stop ? [stop.reason] : []),
      ],
    },
    startedAt: new Date(run.startedAtMs).toISOString(), endedAt: iso(run.endedAtMs),
  };
}

export function runPlaybooks(deps: PlaybookRunDeps): PlaybookRunner {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? pause;
  /** In this process one thing at a time happens to a run. Between processes the revision of the row decides. */
  const busy = new Map<string, Promise<unknown>>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let passing: Promise<void> | null = null;

  async function alone<T>(id: string, work: () => Promise<T>): Promise<T> {
    const turn = (busy.get(id) ?? Promise.resolve()).catch(() => undefined).then(work);
    busy.set(id, turn);
    try {
      return await turn;
    } finally {
      if (busy.get(id) === turn) busy.delete(id);
    }
  }

  const current = (run: StoredRun): StoredStep => run.steps[run.position]!;
  /** The run with a change of its current step, and of more. */
  const change = (run: StoredRun, step: Partial<StoredStep>, more: Parameters<typeof changeRun>[1] = {}): StoredRun | null =>
    changeRun(run, { ...more, steps: run.steps.map((one, index) => (index === run.position ? { ...one, ...step } : one)) }, now());
  const note = (run: StoredRun, text: string): void => {
    const view = viewOf(run);
    deps.note?.(view, `${view.playbook.title} (${view.playbook.id}, version ${view.playbook.revision}): ${text}`);
  };
  const halt = async (workerId: string): Promise<void> => {
    await deps.stop(workerId).catch((error: unknown) => console.warn(`[playbooks] ${workerId} could not be stopped: ${messageOf(error)}`));
  };

  /** Ends the run at its current step. Its worker stops too, unless it has reported that it is done or failed. */
  async function stopRun(run: StoredRun, code: string, text: string, { unmet = [], isWorkerOpen = false }: { unmet?: readonly string[]; isWorkerOpen?: boolean } = {}): Promise<null> {
    const reason = lineOf(text, REASON_MAX);
    const { id, workerId } = current(run);
    const stopped = change(run, { state: 'stopped', endedAt: iso(now()), startedBy: null }, { state: 'stopped', question: null, stop: { step: id, code, reason, unmet } });
    if (isWorkerOpen && workerId !== null) await halt(workerId);
    if (stopped) note(stopped, `stopped at ${id}. ${reason}`);
    return null;
  }

  function ask(run: StoredRun, kind: 'start' | 'go-on', text: string, digest: string, step: Partial<StoredStep> = {}): null {
    const waiting = change(run, { ...step, state: 'asking' }, { state: 'waiting', question: { step: current(run).id, kind, text, digest } });
    if (waiting) note(waiting, `waits for your decision. ${text}`);
    return null;
  }

  function accept(run: StoredRun, step: Partial<StoredStep> = {}, more: Parameters<typeof changeRun>[1] = {}): StoredRun | null {
    const isLast = run.position === run.steps.length - 1;
    const accepted = change(run, { ...step, state: 'accepted', endedAt: iso(now()) }, { ...more, question: null, state: isLast ? 'done' : 'running', position: isLast ? run.position : run.position + 1 });
    if (accepted) note(accepted, isLast ? 'is done.' : `${current(run).id} is accepted. ${current(accepted).id} is next.`);
    return accepted;
  }

  async function begin(run: StoredRun, version: PlaybookRevision, step: PlaybookStep): Promise<StoredRun | null> {
    const world = await deps.world(run);
    if (world === null) return stopRun(run, 'access-lost', 'The access of whoever asked was taken away or has ended, so nothing more starts.');
    const left = new Set(run.steps.slice(run.position).map(({ id }) => id));
    const problems = checkDefinition(version.definition, world).filter(({ severity, step: at }) => severity === 'error' && (at === null || left.has(at)));
    if (problems.length > 0) return stopRun(run, 'playbook-invalid', `This version does not fit the agents and the fleet policy any more. ${problems.map(({ message }) => message).join(' ')}`, { unmet: problems.map(({ message }) => message) });

    const used = usedBy(step, run, version.definition);
    const { attempt, approved } = current(run);
    const digest = digestOf('start', run.id, step.id, attempt, run.playbookKey, world.policy.revision, used);
    if (step.approval && approved !== digest) {
      const again = approved === null ? '' : ' The fleet policy changed since you said yes, so you are asked again.';
      const at = step.requires.filter((tag) => tag.startsWith('write:')).map((tag) => tag.slice('write:'.length));
      return ask(run, 'start', `May ${step.id} start?${at.length > 0 ? ` It changes something at ${at.join(', ')}.` : ''}${again}`, digest);
    }

    // From here on, whoever finds this step must know that it may have started.
    const claimed = change(run, { state: 'starting', startedBy: PLAYBOOK_PROCESS, startedAt: iso(now()) });
    if (claimed === null) return null;
    const starting: StepStart = { run: claimed, version, step, brief: briefOf(version.definition, step, used) };
    const delegationId = await deps.open(starting);
    if (delegationId === null) return stopRun(claimed, 'no-log', 'The delegation log could not be written. Without it nobody could tell after a restart whether the step had started, so it did not start.');
    const opened = change(claimed, { delegationId });
    if (opened === null) return null;
    let answer: StepAnswer;
    try {
      answer = await deps.start(starting, delegationId);
    } catch (error) {
      return recover(opened, messageOf(error));
    }
    if (!answer.ok) return stopRun(opened, answer.code, `${step.id} did not start. ${answer.error}`);
    return follow(opened, answer.workerId, answer.agent);
  }

  async function follow(run: StoredRun, workerId: string, agent: StoredStep['agent']): Promise<StoredRun | null> {
    const working = change(run, { state: 'working', workerId, agent, startedBy: null });
    // Somebody canceled the run meanwhile, in another process.
    if (working === null) await halt(workerId);
    else note(working, `${current(run).id} went to ${agent?.name ?? 'an agent'}.`);
    return working;
  }

  /** The step was being started, and nobody does that any more. After a `failure` it is not started again by itself. */
  async function recover(run: StoredRun, failure: string | null = null): Promise<StoredRun | null> {
    const { id, delegationId } = current(run);
    const found: StepFound = delegationId === null ? { kind: 'not-started' } : await deps.find(delegationId);
    switch (found.kind) {
      case 'worker': return follow(run, found.workerId, found.agent);
      case 'not-started': return failure !== null ? stopRun(run, 'start-failed', `${id} did not start. ${failure}`) : change(run, { state: 'pending', startedBy: null, startedAt: null, delegationId: null });
      case 'refused': return stopRun(run, found.code, `${id} did not start. ${found.error}`);
      case 'unknown': return stopRun(run, 'unknown-start', `Overdeck was stopped while it started ${id}, and nobody knows whether an agent got it. Look for its worker before you try again.`);
    }
  }

  function isStartedElsewhere({ startedBy }: StoredStep): boolean {
    if (startedBy === null || startedBy === PLAYBOOK_PROCESS) return false;
    const pid = Number(startedBy.split(':')[0]);
    // The same number belongs to this process now, so the other one is gone.
    return pid !== process.pid && (deps.isProcessAlive ?? processAlive)(pid);
  }

  async function check(run: StoredRun, step: PlaybookStep): Promise<StoredRun | null> {
    const { workerId, startedAt } = current(run);
    const end = await deps.look(workerId!, Date.parse(startedAt!));
    if (end === null) return null;
    if (end.kind === 'ended') return stopRun(run, 'no-report', `${step.id} ended without a report. ${end.reason}`, { isWorkerOpen: true });
    const { status, body, files } = end.report;
    if (status !== 'done') {
      const quote = `Its agent said: "${lineOf(body, SAID_MAX)}"`;
      return status === 'blocked' ? stopRun(run, 'needs-input', `${step.id} needs something before it can go on. ${quote}`, { isWorkerOpen: true }) : stopRun(run, 'step-failed', `${step.id} failed. ${quote}`);
    }
    const { values, problems } = readEvidence(step, { body, files });
    if (problems.length > 0) return stopRun(run, 'evidence-missing', `${step.id} is not accepted. ${problems.join(' ')}`, { unmet: problems });
    const { unmet, ask: questions } = judge(step, values);
    if (unmet.length > 0) return stopRun({ ...run, steps: run.steps.map((one, index) => (index === run.position ? { ...one, evidence: values } : one)) }, 'not-accepted', `${step.id} is not accepted. ${unmet.join(' ')}`, { unmet });
    if (questions.length > 0) return ask(run, 'go-on', `${questions.join(' ')} Go on with this result of ${step.id}?`, digestOf('go-on', run.id, step.id, current(run).attempt, sortedEntries(values)), { evidence: values });
    return accept(run, { evidence: values });
  }

  /** Takes the run as far as it goes now. */
  async function advance(id: string): Promise<void> {
    let run: StoredRun | null = getRun(id);
    while (run?.state === 'running') {
      const version: PlaybookRevision = playbookRevision(run.playbookKey)!;
      const step: PlaybookStep = version.definition.steps[run.position]!;
      const at: StoredStep = current(run);
      if (at.state === 'starting' && isStartedElsewhere(at)) return;
      run = at.state === 'working' ? await check(run, step) : at.state === 'starting' ? await recover(run) : await begin(run, version, step);
    }
  }

  const look = (id: string): Promise<void> => alone(id, () => advance(id));
  const lookSoon = (id: string): void => void look(id).catch((error: unknown) => console.warn(`[playbooks] ${id}: ${messageOf(error)}`));

  async function pass(): Promise<void> {
    await Promise.all(runningRuns().map((id) => look(id).catch((error: unknown) => console.warn(`[playbooks] ${id}: ${messageOf(error)}`))));
  }

  /** The same answer for a run that is not there and for one of somebody else. */
  function reach(access: PlaybookAccess, id: string): StoredRun {
    const run = getRun(id);
    if (!run || (access !== 'all' && run.requester.actorId !== access.actorId)) throw new PlaybookRunError('unknown-run', 'There is no such run, or it is not yours.');
    return run;
  }
  const get = (access: PlaybookAccess, id: string): PlaybookRun => viewOf(reach(access, id));
  /** Changes a run with what is known after the one before, so a second request sees the result of the first. */
  const act = async (access: PlaybookAccess, id: string, work: (run: StoredRun) => Promise<StoredRun | null> | StoredRun | null): Promise<PlaybookRun> => {
    reach(access, id);
    await alone(id, async () => {
      // Another process can be faster. Its change counts, and this one is decided again.
      for (let tries = 0; tries < 3; tries += 1) if (await work(reach(access, id)) !== null) return;
      throw new PlaybookRunError('stale-revision', 'The run changed at the same moment. Look at it again.');
    });
    lookSoon(id);
    return get(access, id);
  };

  return {
    async start(request, { issueId, projectKey, requester }) {
      const { version, origin } = choosePlaybook(await deps.load(issueId, requester), request);
      const { definition } = version;
      const { values, problems } = readInputs(definition, request.inputs ?? {});
      if (problems.length > 0) throw new PlaybookRunError('invalid-inputs', problems.join(' '), { inputs: definition.inputs });
      const same = digestOf(requester.actorId, issueId, version.key, sortedEntries(values));
      const added = addRun({
        playbookKey: version.key, issueId, projectKey, requester, inputs: values, position: 0, steps: definition.steps.map(({ id }) => newStep(id, 1)), question: null, decisions: [], stop: null,
      }, same, OPEN_RUNS_MAX, now());
      if (added === null) throw new PlaybookRunError('too-many-runs', `You have ${OPEN_RUNS_MAX} open runs already. Wait until one has ended, or cancel one.`);
      const named = `${definition.title} (${definition.id}, version ${version.revision}, from ${originText(origin)})`;
      if (added.isNew) note(added.run, `started for ${issueId} with ${definition.steps.length} steps.`);
      lookSoon(added.run.id);
      return {
        run: viewOf(added.run), isNew: added.isNew,
        message: added.isNew ? `Started ${named}. Steps: ${definition.steps.map(({ id }) => id).join(', ')}.` : `${named} runs already with the same inputs, so this is that run.`,
      };
    },

    async decide(operator, id, { digest, approve }) {
      if (!operator?.administers) throw new PlaybookRunError('not-allowed', 'Only the operator decides about a step, in their own sign-in to this dashboard.');
      if (typeof approve !== 'boolean') throw new PlaybookRunError('not-waiting', 'approve must be true or false.');
      return act('all', id, async (run) => {
        const { question } = run;
        if (run.state !== 'waiting' || question === null || question.digest !== digest) throw new PlaybookRunError('not-waiting', 'This question is not open any more. Look at the run again.');
        const decisions = [...run.decisions, { step: question.step, kind: question.kind, text: question.text, answer: approve ? 'yes' as const : 'no' as const, by: 'operator' as const, at: iso(now())! }];
        if (!approve) {
          const reason = question.kind === 'start' ? `The operator did not allow ${question.step}.` : `The operator did not accept the result of ${question.step}.`;
          const refused = change(run, { state: 'stopped', endedAt: iso(now()) }, { state: 'stopped', question: null, decisions, stop: { step: question.step, code: 'not-approved', reason, unmet: [] } });
          if (refused) note(refused, reason);
          return refused;
        }
        return question.kind === 'start' ? change(run, { state: 'pending', approved: question.digest }, { state: 'running', question: null, decisions }) : accept(run, {}, { decisions });
      });
    },

    retry: (access, id) => act(access, id, (run) => {
      if (run.state !== 'stopped') throw new PlaybookRunError('not-stopped', 'Only a run that stopped can be tried again.');
      const { id: step, attempt } = current(run);
      if (attempt >= TRIES_MAX) throw new PlaybookRunError('no-tries-left', `${step} was tried ${attempt} times. Start a new run when the cause is gone.`);
      const again = change(run, newStep(step, attempt + 1), { state: 'running', stop: null });
      if (again) note(again, `${step} is tried again, ${attempt + 1} of ${TRIES_MAX}.`);
      return again;
    }),

    cancel: (access, id) => act(access, id, async (run) => {
      if (run.state === 'done' || run.state === 'canceled') throw new PlaybookRunError('already-over', 'This run is over already.');
      const { state, workerId, delegationId } = current(run);
      const canceled = change(run, state === 'accepted' ? {} : { state: 'stopped', endedAt: iso(now()), startedBy: null }, { state: 'canceled', question: null });
      if (canceled === null) return null;
      // A step that a stopped process had begun to start can have a worker that the run does not know yet.
      const found = state === 'starting' && delegationId !== null ? await deps.find(delegationId) : null;
      const open = state === 'working' ? workerId : found?.kind === 'worker' ? found.workerId : null;
      if (open !== null) await halt(open);
      note(canceled, 'was canceled.');
      return canceled;
    }),

    get,
    list: (access, filter) => listRuns({ ...filter, ...(access === 'all' ? {} : { actorId: access.actorId }) }).map(viewOf),

    async wait(access, id, timeoutMs, signal) {
      const until = now() + timeoutMs;
      for (;;) {
        const run = get(access, id);
        const left = until - now();
        if (run.state !== 'running' || left <= 0 || signal?.aborted) return run;
        await sleep(Math.min(WAIT_POLL_MS, left), signal);
      }
    },

    pass,
    startLooking() {
      timer ??= setInterval(() => {
        passing ??= pass().catch((error: unknown) => console.warn(`[playbooks] ${messageOf(error)}`)).finally(() => { passing = null; });
      }, PLAYBOOK_LOOK_MS);
      timer.unref?.();
    },
    close() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

/** The problems of a playbook for somebody who is not the operator: what is missing, and no place on this computer. */
export const publicProblems = (problems: readonly PlaybookProblem[]): PlaybookProblem[] =>
  problems.map((problem) => ({ ...problem, file: null, line: null, column: null, ...(problem.code === 'duplicate-id' ? { message: `Two playbooks have the id ${problem.playbook}. Neither runs.` } : {}) }));
