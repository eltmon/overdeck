/**
 * PAN-8199 WI-2: what the five specialists see and may do. See docs/managed-bots/library.md.
 *
 * Flywheel, CI Doctor, Release Manager, Product Manager and Chief of Staff are bots made from `src/lib/managed-bots/specialist-jobs.ts`. This
 * service makes the report of each one from the records of Overdeck: the backlog and its releases, the local copy of the GitHub state, the
 * state of the issues, and what waits for the operator. It asks no model and no service, so the first report is there before any account is connected.
 *
 * - **Projects.** A reader gets the projects that the bot has and that they may use there, and is not told that there are others. A session gets
 *   the project of its job, or all of them for a job over several projects. What waits for the operator only they read, in person or in a chat of their own.
 * - **Send.** A person can send a finding on. That is a request like every other one to this bot (`work-dispatch.ts`): it repeats the digest of
 *   what was read, it approves nothing, and when an agent works on the issue already it goes to that agent instead of starting a second one.
 * - **Released work.** `releasedWorkOnly` keeps a bot with the job of the Flywheel away from issues that the operator has not released. It is
 *   asked when a step is filed and again before it runs, like the other rules of the broker.
 *
 * Nothing here tags, publishes, deploys or files an issue, and the broker has no executor for a tag, a release or a deployment.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

import type { ManagedBotProfile, ManagedBotSpecialistFinding, ManagedBotSpecialistId, ManagedBotSpecialistReport, ManagedBotSpecialistSection } from '@overdeck/contracts';

import { loadPickupContext, type PickupContext } from '../../../../lib/backlog/pickup-input.js';
import { classifyIssue, describeWaitReason, isAutoPickable, pickableQueue, type PipelineState, pickupConstraint, type PickupDoc } from '../../../../lib/backlog/pickup.js';
import type { SequenceNode } from '../../../../lib/backlog/types.js';
import { readActiveOrderBookView } from '../../../../lib/flywheel/order-book-summary.js';
import { gitHubLocalState, type GitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { SPECIALIST_JOBS } from '../../../../lib/managed-bots/specialist-jobs.js';
import { isFlywheelAutoPickupBacklog } from '../../../../lib/overdeck/control-settings.js';
import { issueIdFromBranch } from '../../../../lib/overdeck/derived-issue-state.js';
import { getManagedBotJob, managedBotJobAccess } from '../../../../lib/overdeck/managed-bot-authority-records.js';
import { isManagedBotJobPrivate } from '../../../../lib/overdeck/managed-bot-context.js';
import { getManagedBotLibraryRecord } from '../../../../lib/overdeck/managed-bot-library-records.js';
import { getManagedBot, managedBotMirrorOf } from '../../../../lib/overdeck/managed-bot-records.js';
import { getProjectPanPaths } from '../../../../lib/pan-dir/paths.js';
import { getProjectSync } from '../../../../lib/projects.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { failedConversationSchedules } from '../conversation-schedule-service.js';
import { runningAgentOf } from '../delegation-agents.js';
import { buildNeedsYou } from '../needs-you-feed.js';
import { type ManagedBotAdmission, type ManagedBotCaller, managedBotRefusals as refusals, objectWith } from './authority-admission.js';
import type { ManagedBotEffectExecutor } from './authority-effects.js';
import { chatAnswer as answer, mayUseManagedBotProject } from './chats-binding.js';
import type { ManagedBotAnswer } from './identity-directory.js';
import { defaultManagedBotSuggestDeps, type ManagedBotLookSources, readManagedBotLookSources, shortManagedBotText as short } from './upkeep-suggest.js';
import type { ManagedBotWorkDispatch } from './work-dispatch.js';

/** The backlog of a project, with what counts as released there. */
export interface ManagedBotBacklog {
  readonly doc: PickupDoc;
  readonly lk: PickupContext['lk'];
  /** The operator released the whole backlog. */
  readonly allReleased: boolean;
  /** The issues of the order book that is active, in capitals. */
  readonly inBook: ReadonlySet<string>;
}

export interface ManagedBotSpecialistDeps {
  now: () => number;
  /** Null when the project has no backlog, or when it cannot be read. */
  backlog: (projectKey: string) => Promise<ManagedBotBacklog | null>;
  titleOf: (issueId: string) => Promise<string | null>;
  look: () => Omit<ManagedBotLookSources, 'gitHub'> & { readonly gitHub: () => Pick<GitHubLocalState, 'openPullRequests' | 'ownPullRequests' | 'defaultBranch' | 'finishedPullRequests'> | null };
  /** The newest tag of the project; null when it has none. Throws when it cannot be read. */
  lastTag: (projectKey: string) => Promise<{ readonly name: string; readonly atMs: number } | null>;
  runningAgent: (issueId: string) => Promise<string | null>;
  /** What waits for the operator: the issues whose agent waits, and the scheduled prompts that failed. */
  waiting: () => Promise<readonly { readonly issueId: string | null; readonly projectKey: string | null; readonly title: string; readonly says: string; readonly url: string }[]>;
}

export interface ManagedBotSpecialists {
  /** `ManagedBotSpecialistReport`, for who may use the bot. */
  read(credential: DashboardCredential | null, botId: string): Promise<ManagedBotAnswer>;
  /** The same for the session of a specialist. */
  own(credential: DashboardCredential | null): Promise<ManagedBotAnswer>;
  /** `ManagedBotSpecialistSend`. */
  send(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
}

const SHOWN = 10;
const TITLE_MAX = 200;
const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;

const UNKNOWN_BOT = answer(404, 'unknown-bot', 'There is no such bot.');
const NO_SPECIALIST = answer(404, 'not-a-specialist', 'This bot was not made from one of the five specialists, so it has no report.');
const CHANGED = answer(409, 'stale-version', 'This has changed since you read it. Read the report again.');

/** A finding, with what is needed to send it on. */
interface Point extends Omit<ManagedBotSpecialistFinding, 'digest'> {
  readonly target: string | null;
}
interface Part {
  readonly title: string;
  readonly points: readonly Point[];
}
interface Gathered {
  readonly headline: string;
  readonly parts: readonly Part[];
  readonly unread: readonly string[];
}
/** For whom a report is made. `bot` has no id while it is still to be made. */
interface Reader {
  readonly bot: { readonly id: string; readonly projects: readonly string[] };
  readonly isOperator: boolean;
}

/** What the bot or the agent reads beside the address of the finding. */
const NOTES: Partial<Record<ManagedBotSpecialistId, string>> = {
  flywheel: 'This issue is released. Ask for its start, unless something speaks against it that the report does not show.',
  'ci-doctor': 'The checks fail here. Find out why, and say what has to be repaired.',
  'product-manager': 'This issue has no specification. Write a draft of one in this chat. File nothing and start nothing.',
};

const digestOf = ({ id, title, says, url, target }: Point): string => createHash('sha256').update(JSON.stringify([id, title, says, url, target])).digest('hex').slice(0, 32);
const count = (number: number, one: string, many: string): string => `${number} ${number === 1 ? one : many}`;

/** Whether the operator released it, whatever else it waits for. */
const isReleased = (state: PipelineState, issueId: string, { allReleased, inBook }: ManagedBotBacklog): boolean =>
  isAutoPickable({ ...state, inPipeline: false }, allReleased, inBook.has(issueId.toUpperCase()));

export function specialistsManagedBotLibrary(
  admission: Pick<ManagedBotAdmission, 'identify' | 'rightsAt'>, work: Pick<ManagedBotWorkDispatch, 'dispatch'>, deps: ManagedBotSpecialistDeps = defaultManagedBotSpecialistDeps(),
): ManagedBotSpecialists {
  const report = reportManagedBotSpecialist(deps);
  const specialistOf = (botId: string): ManagedBotSpecialistId | null => SPECIALIST_JOBS.find(({ id }) => id === getManagedBotLibraryRecord(botId)?.job)?.id ?? null;

  /** The bot, its job and the projects this caller may read there. */
  async function seenBy(caller: ManagedBotCaller, botId: string): Promise<{ bot: ManagedBotProfile; job: ManagedBotSpecialistId; reader: Reader } | ManagedBotAnswer> {
    const bot = managedBotMirrorOf(botId) === null ? getManagedBot(botId) : null;
    if (!bot) return UNKNOWN_BOT;
    const job = specialistOf(botId);
    if (!job) return NO_SPECIALIST;
    return { bot, job, reader: { bot: { id: bot.id, projects: bot.projects.filter((key) => mayUseManagedBotProject(caller, bot, key, deps.now())) }, isOperator: caller.own !== null } };
  }

  async function person(credential: DashboardCredential | null, botId: string, right: 'view' | 'request'): Promise<ManagedBotCaller | null> {
    const caller = await admission.identify({ via: 'credential', credential });
    return caller?.parentJobId === null && admission.rightsAt(caller, botId).includes(right) ? caller : null;
  }

  return {
    async read(credential, botId) {
      const caller = await person(credential, botId, 'view');
      if (!caller) return refusals.notAllowed;
      const seen = await seenBy(caller, botId);
      return 'status' in seen ? seen : { status: 200, body: await report.view(seen.job, seen.reader) };
    },

    async own(credential) {
      const caller = await admission.identify({ via: 'credential', credential });
      const access = caller?.parentJobId ? managedBotJobAccess(caller.parentJobId, deps.now()) : null;
      if (!caller || !access?.ok) return refusals.notAllowed;
      const { job } = access;
      if (job.mode !== 'brokered') return refusals.notAllowed;
      if (job.principal.kind === 'a2a') return refusals.outsideCaller;
      const bot = getManagedBot(job.botId);
      const specialist = specialistOf(job.botId);
      if (!bot || !specialist) return NO_SPECIALIST;
      const isOperator = job.principal.kind === 'operator';
      const projects = bot.projects.filter((key) => (job.projectKey === null ? isOperator || mayUseManagedBotProject(caller, bot, key, deps.now()) : key === job.projectKey));
      return { status: 200, body: await report.view(specialist, { bot: { id: bot.id, projects }, isOperator: isOperator && isManagedBotJobPrivate(job) }) };
    },

    async send(credential, botId, body) {
      const caller = await person(credential, botId, 'request');
      if (!caller) return refusals.notAllowed;
      const input = objectWith(body, ['finding', 'digest', 'operationId']);
      if (!input || typeof input['finding'] !== 'string' || typeof input['digest'] !== 'string') return refusals.badRequest('send needs these fields: finding, digest, operationId');
      if (typeof input['operationId'] !== 'string' || !OPERATION_ID.test(input['operationId'])) return refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');
      const seen = await seenBy(caller, botId);
      if ('status' in seen) return seen;
      const { parts } = await report.gather(seen.job, seen.reader);
      const point = parts.flatMap(({ points }) => points).find(({ id }) => id === input['finding']);
      if (!point || point.target === null || digestOf(point) !== input['digest']) return CHANGED;
      // Only the Flywheel may ask for more than an answer.
      return work.dispatch(credential, botId, { target: point.target, note: NOTES[seen.job] ?? '', operationId: input['operationId'], ...(seen.job === 'product-manager' ? { workers: false, track: false } : {}) });
    },
  };
}

/** Makes the reports. Without a bot too, for the preview of a job (`library-catalog.ts`). */
export function reportManagedBotSpecialist(deps: ManagedBotSpecialistDeps = defaultManagedBotSpecialistDeps()) {
  const point = (fields: Pick<Point, 'id' | 'projectKey' | 'title' | 'says' | 'url'> & Partial<Point>): Point => ({ send: null, target: null, ...fields, title: short(fields.title, TITLE_MAX) });
  const issuePoint = async (kind: string, projectKey: string, issueId: string, says: string, more: Partial<Point> = {}): Promise<Point> => {
    const title = await deps.titleOf(issueId);
    return point({ id: `${kind}:${issueId}`, projectKey, title: title === null ? issueId : `${issueId} ${title}`, says, url: `/issues/${issueId}`, ...more });
  };
  /** One look at all projects, in their order. */
  async function each<T>(projects: readonly string[], run: (projectKey: string) => Promise<T>): Promise<T[]> {
    return Promise.all(projects.map(run));
  }

  async function flywheel({ bot }: Reader): Promise<Gathered> {
    const unread: string[] = [];
    const found = await each(bot.projects, async (projectKey) => {
      const backlog = await deps.backlog(projectKey);
      if (!backlog) {
        unread.push(`the backlog of ${projectKey}`);
        return { next: [], waits: [], left: [] };
      }
      const { doc, lk } = backlog;
      const queue = pickableQueue(doc, lk, backlog.allReleased, backlog.inBook).map(({ issue }) => ({ issue, reason: pickupConstraint(issue, { doc, lk }) }));
      const free = queue.filter(({ reason }) => reason === null);
      const held = queue.filter(({ reason }) => reason !== null);
      const unreleased = doc.nodes.filter((node) => {
        const state = classifyIssue(node, lk);
        return isAutoPickable(state, true) && !isReleased(state, node.issue, backlog);
      }).sort((a, b) => a.rank - b.rank);
      return {
        next: await Promise.all(free.map(({ issue }) => issuePoint('next', projectKey, issue, 'It is released and waits for nothing.', { send: 'Ask the bot to start it', target: issue }))),
        waits: await Promise.all(held.map(({ issue, reason }) => issuePoint('waits', projectKey, issue, describeWaitReason(reason!)))),
        left: await Promise.all(unreleased.map(({ issue }) => issuePoint('left', projectKey, issue, 'It is planned. You have not released it, so the bot leaves it alone.'))),
      };
    });
    const [next, waits, left] = (['next', 'waits', 'left'] as const).map((part) => found.flatMap((one) => one[part]));
    return {
      headline: next!.length > 0 ? `${count(next!.length, 'released issue', 'released issues')} can start now.` : unread.length > 0 ? 'Nothing that could be read can start now.' : 'No released issue can start now.',
      parts: [{ title: 'Can start', points: next! }, { title: 'Released, and waits for something', points: waits! }, { title: 'Not released', points: left! }],
      unread,
    };
  }

  /** The failed checks, each with the agent that works there already. */
  async function failedChecks(reader: Reader): Promise<{ points: Point[]; isPartial: boolean }> {
    const look = deps.look();
    const { findings, isPartial } = await readManagedBotLookSources(reader.bot, ['checks'], look, deps.now());
    const gitHub = look.gitHub();
    const issueOf = new Map<string, string>();
    for (const projectKey of reader.bot.projects) {
      for (const { repository } of await look.repositoriesOf(projectKey)) {
        for (const { key, headBranch, fromFork } of (gitHub?.openPullRequests(repository) ?? gitHub?.ownPullRequests?.(repository))?.value ?? []) {
          // Anybody can name a branch of a fork.
          const issueId = fromFork ? null : issueIdFromBranch(headBranch ?? undefined);
          if (issueId) issueOf.set(`checks:${repository}#${key.number}`, issueId);
        }
      }
    }
    const points = await Promise.all(findings.map(async ({ key, projectKey, title, evidence, url }) => {
      const issueId = issueOf.get(key);
      const isPullRequest = key.includes('#');
      const agent = issueId ? await deps.runningAgent(issueId) : null;
      return point({
        id: key, projectKey: projectKey!, title, url, target: isPullRequest ? url : null,
        says: agent === null ? evidence : `${evidence} An agent works on ${issueId} already, so what you send goes to it.`,
        send: !isPullRequest ? null : agent === null ? 'Have the bot look at it' : `Tell the agent of ${issueId}`,
      });
    }));
    return { points, isPartial };
  }
  const CHECKS_UNREAD = 'the checks of some repositories';

  async function ciDoctor(reader: Reader): Promise<Gathered> {
    const { points, isPartial } = await failedChecks(reader);
    return {
      headline: points.length > 0 ? `Checks fail in ${count(points.length, 'place', 'places')}.` : isPartial ? 'No failed check is known, but not everything could be read.' : 'No check fails.',
      parts: [{ title: 'Failed checks', points }], unread: isPartial ? [CHECKS_UNREAD] : [],
    };
  }

  async function releaseManager(reader: Reader): Promise<Gathered> {
    const look = deps.look();
    const gitHub = look.gitHub();
    const unread: string[] = [];
    const found = await each(reader.bot.projects, async (projectKey) => {
      const open: Point[] = [];
      const notes: (Point & { readonly order: number })[] = [];
      const tag = await deps.lastTag(projectKey).catch(() => {
        unread.push(`the last release of ${projectKey}`);
        return null;
      });
      for (const { repository, forge, host } of await look.repositoriesOf(projectKey)) {
        const isGitHub = forge === 'github' && host === 'github.com';
        const main = isGitHub ? gitHub?.defaultBranch(repository)?.value ?? null : null;
        const finished = isGitHub ? gitHub?.finishedPullRequests(repository)?.value ?? null : null;
        if (main === null || finished === null) {
          unread.push(`the state of ${repository}`);
          continue;
        }
        const name = main.name ?? 'the main branch';
        const url = `https://github.com/${repository}/commit/${main.sha}`;
        if (main.checks === 'failure') open.push(point({ id: `open:${repository}`, projectKey, title: `The checks of ${name} in ${repository} fail`, says: `They failed at commit ${main.sha.slice(0, 7)}.`, url }));
        else if (main.checks !== 'success') open.push(point({ id: `open:${repository}`, projectKey, title: `The checks of ${name} in ${repository} are not finished`, says: main.checks === 'pending' ? `They run at commit ${main.sha.slice(0, 7)}.` : `There are none at commit ${main.sha.slice(0, 7)}.`, url }));
        const merged = finished.filter(({ mergedAt }) => mergedAt !== null && Date.parse(mergedAt) > (tag?.atMs ?? 0)).filter(({ baseBranch }) => main.name === undefined || baseBranch === main.name);
        // GitHub tells only the latest ones, so the first after the tag can be missing when even the oldest known one came after it.
        if (finished.length > 0 && finished.every(({ mergedAt, closedAt }) => Date.parse(mergedAt ?? closedAt ?? '') > (tag?.atMs ?? 0))) unread.push(`older merged changes of ${repository}`);
        for (const { key: { number }, title } of merged) {
          const [, type = '', text = title] = /^(\w+)(?:\([^)]*\))?!?:\s*(.+)$/.exec(title) ?? [];
          const order = type === 'feat' ? 0 : type === 'fix' ? 1 : 2;
          notes.push({ ...point({ id: `note:${repository}#${number}`, projectKey, title: text, says: `${['New', 'Repaired', 'Other'][order]!}, merged since ${tag?.name ?? 'the beginning'}.`, url: `https://github.com/${repository}/pull/${number}` }), order });
        }
      }
      return { open, notes: notes.sort((a, b) => a.order - b.order) };
    });
    const open = found.flatMap((one) => one.open);
    return {
      headline: open.length > 0 ? `Not ready: ${count(open.length, 'point is', 'points are')} open.` : unread.length > 0 ? 'Not known: some of it could not be read.' : 'The checks pass. You decide about the release.',
      parts: [{ title: 'Open before a release', points: open }, { title: 'Draft of the notes', points: found.flatMap((one) => one.notes) }], unread,
    };
  }

  async function productManager({ bot }: Reader): Promise<Gathered> {
    const unread: string[] = [];
    const found = await each(bot.projects, async (projectKey) => {
      const backlog = await deps.backlog(projectKey);
      if (!backlog) {
        unread.push(`the backlog of ${projectKey}`);
        return { missing: [], objections: [] };
      }
      const nodes = [...backlog.doc.nodes].sort((a, b) => a.rank - b.rank).map(({ issue, ...node }) => ({ issue, state: classifyIssue({ issue, ...node } as SequenceNode, backlog.lk) }))
        .filter(({ state }) => !state.parked && !state.vetoed && !state.epic && !state.inPipeline);
      return {
        missing: await Promise.all(nodes.filter(({ state }) => !state.planned && !state.objection)
          .map(({ issue }) => issuePoint('draft', projectKey, issue, 'It has no specification yet.', { send: 'Ask for a draft', target: issue }))),
        objections: await Promise.all(nodes.filter(({ state }) => state.objection).map(({ issue }) => issuePoint('objection', projectKey, issue, 'Its planning ended with an objection. Somebody has to answer it.'))),
      };
    });
    const missing = found.flatMap((one) => one.missing);
    return {
      headline: missing.length > 0 ? `${count(missing.length, 'issue has', 'issues have')} no specification. The bot drafts one when you ask, and files nothing.` : unread.length > 0 ? 'Not known: some of it could not be read.' : 'Every issue of the backlog has a specification.',
      parts: [{ title: 'Needs a specification', points: missing }, { title: 'Held by an objection', points: found.flatMap((one) => one.objections) }], unread,
    };
  }

  async function chiefOfStaff({ bot, isOperator }: Reader): Promise<Gathered> {
    const look = deps.look();
    const unread: string[] = [];
    const waiting: Point[] = [];
    if (isOperator) {
      for (const { issueId, projectKey, title, says, url } of await deps.waiting()) {
        const key = projectKey ?? (issueId === null ? null : look.projectOfIssue(issueId));
        if (key !== null && bot.projects.includes(key)) waiting.push(point({ id: `you:${url}:${title}`, projectKey: key, title, says, url }));
      }
    }
    const parts = await each(bot.projects, async (projectKey): Promise<Part> => {
      // What waits for the decision of the operator, and the items of their bot, are not for a teammate.
      const { findings, isPartial } = await readManagedBotLookSources({ id: bot.id, projects: [projectKey] }, [...(isOperator ? ['requests' as const] : []), 'checks', 'reviews', 'stale'], look, deps.now());
      if (isPartial) unread.push(`some records of ${projectKey}`);
      const own = findings.filter((finding) => finding.projectKey === projectKey && (isOperator || finding.scope !== 'items'));
      return { title: projectKey, points: own.map(({ key, title, evidence, url }) => point({ id: key, projectKey, title, says: evidence, url })) };
    });
    const busy = parts.filter(({ points }) => points.length > 0);
    return {
      headline: [
        ...(isOperator ? [waiting.length > 0 ? `${count(waiting.length, 'thing waits', 'things wait')} for you.` : 'Nothing waits for you.'] : []),
        busy.length > 0 ? `${busy.length} of ${count(parts.length, 'project needs', 'projects need')} somebody.` : 'No project that could be read needs anybody.',
      ].join(' '),
      parts: [...(isOperator ? [{ title: 'Waits for you', points: waiting }] : []), ...parts], unread,
    };
  }

  const MAKE: Record<ManagedBotSpecialistId, (reader: Reader) => Promise<Gathered>> = {
    flywheel, 'ci-doctor': ciDoctor, 'release-manager': releaseManager, 'product-manager': productManager, 'chief-of-staff': chiefOfStaff,
  };
  const gather = (job: ManagedBotSpecialistId, reader: Reader): Promise<Gathered> => MAKE[job](reader);

  return {
    gather,
    async view(job: ManagedBotSpecialistId, reader: Reader): Promise<ManagedBotSpecialistReport> {
      const { headline, parts, unread } = await gather(job, reader);
      const sections = parts.map(({ title, points }): ManagedBotSpecialistSection => ({
        title, more: Math.max(0, points.length - SHOWN),
        findings: points.slice(0, SHOWN).map((one) => ({ id: one.id, projectKey: one.projectKey, title: one.title, says: one.says, url: one.url, send: one.send, digest: digestOf(one) })),
      }));
      return { specialist: job, title: SPECIALIST_JOBS.find(({ id }) => id === job)!.title, at: new Date(deps.now()).toISOString(), projects: [...reader.bot.projects], headline, sections, unread: [...new Set(unread)] };
    },
  };
}

/** The executors, with a start of work that a Flywheel bot can ask for only when the operator released the issue. */
export function releasedWorkOnly(executors: Readonly<Record<string, ManagedBotEffectExecutor>>, deps: Pick<ManagedBotSpecialistDeps, 'backlog'> = defaultManagedBotSpecialistDeps()): Record<string, ManagedBotEffectExecutor> {
  const guard = (executor: ManagedBotEffectExecutor): ManagedBotEffectExecutor => ({
    ...executor,
    async refuse(effect, args) {
      const code = await executor.refuse?.(effect, args) ?? null;
      if (code !== null || getManagedBotLibraryRecord(effect.botId)?.job !== 'flywheel') return code;
      const projectKey = getManagedBotJob(effect.jobId)?.projectKey ?? null;
      const backlog = projectKey === null ? null : await deps.backlog(projectKey).catch(() => null);
      if (!backlog) return 'not-released';
      const node = backlog.doc.nodes.find(({ issue }) => issue.toUpperCase() === effect.resource) ?? { issue: effect.resource, gate: 'auto' } as SequenceNode;
      return isReleased(classifyIssue(node, backlog.lk), node.issue, backlog) ? null : 'not-released';
    },
  });
  return Object.fromEntries(Object.entries(executors).map(([action, executor]) => [action, action === 'issue.start' || action === 'workers.start' ? guard(executor) : executor]));
}

const execFileAsync = promisify(execFile);

export function defaultManagedBotSpecialistDeps(): ManagedBotSpecialistDeps {
  const look = defaultManagedBotSuggestDeps().sources;
  return {
    now: () => Date.now(),
    async backlog(projectKey) {
      const root = getProjectSync(projectKey)?.path;
      if (!root) return null;
      const { read, lk } = await loadPickupContext(root);
      if (read.kind !== 'ok') return null;
      const book = await readActiveOrderBookView(getProjectPanPaths(root).panDir);
      return { doc: read.doc, lk, allReleased: isFlywheelAutoPickupBacklog(), inBook: new Set((book?.book.items ?? []).map(({ issue }) => issue.toUpperCase())) };
    },
    async titleOf(issueId) {
      const { getSharedIssueService } = await import('../issue-service-singleton.js');
      return getSharedIssueService().getTrackerIssue(issueId)?.title ?? null;
    },
    look: () => ({ ...look, gitHub: gitHubLocalState }),
    async lastTag(projectKey) {
      const root = getProjectSync(projectKey)?.path;
      if (!root) return null;
      const { stdout } = await execFileAsync('git', ['for-each-ref', '--sort=-creatordate', '--count=1', '--format=%(refname:short)%09%(creatordate:unix)', 'refs/tags'], { cwd: root, timeout: 10_000 });
      const [name, seconds] = stdout.trim().split('\t');
      return name && seconds ? { name, atMs: Number(seconds) * 1_000 } : null;
    },
    runningAgent: runningAgentOf,
    async waiting() {
      const { agents } = await buildNeedsYou();
      return [
        ...agents.flatMap(({ id, issueId }) => (issueId === null ? [] : [{ issueId, projectKey: null, title: `${issueId}: ${id}`, says: 'Its agent waits for your answer.', url: `/issues/${issueId}` }])),
        ...failedConversationSchedules(),
      ];
    },
  };
}
