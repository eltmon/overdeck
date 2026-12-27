/**
 * `pan council members | start | wait | round | show | save | list | stop` (PAN-7669).
 *
 * A council asks several models the same question; its members run as read-only workers. Answers and lists go
 * to stdout, everything else to stderr. Exit codes of `wait`:
 *
 *   0  at least one answer
 *   2  no answer
 *   3  timeout (a member is still working)
 *   1  usage error or unknown council
 *
 * The other verbs exit 0 or 1.
 */
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

import type { Command } from 'commander';

import { exitCli } from '../exit.js';
import { listCouncils, readCouncil, readRounds, type CouncilFacts, type CouncilMember } from '../../lib/council/home.js';
import { resolveRoster, type Roster, type RosterDeps } from '../../lib/council/roster.js';
import { listSavedCouncils, memberCosts, saveCouncil, type RecordDeps } from '../../lib/council/record.js';
import { startRound, type RoundDeps } from '../../lib/council/round.js';
import { readMembers, startCouncil, stopCouncil, waitForCouncil, type MemberState } from '../../lib/council/run.js';
import { FLYWHEEL_CONVERSATION_SESSION } from '../../lib/flywheel/constants.js';
import { resolveIssueId } from '../../lib/issue-id.js';
import { getProjectSync, listProjectsSync, resolveProjectFromIssueSync, resolveProjectKeyForCwdAsync, type ProjectConfig } from '../../lib/projects.js';
import { resolveWorkerParent } from './worker.js';

export const COUNCIL_EXIT = { ok: 0, error: 1, noAnswer: 2, working: 3 } as const;

export interface CouncilCliDeps {
  roster: RosterDeps;
  run: RoundDeps & RecordDeps;
  getProject: (key: string) => ProjectConfig | null;
  listProjects: () => { key: string; config: ProjectConfig }[];
  resolveIssueProject: (issueId: string) => { projectKey: string; projectPath: string } | null;
  projectKeyForCwd: () => Promise<string | null>;
  readFile: (path: string) => Promise<string>;
  env: NodeJS.ProcessEnv;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export function defaultCouncilCliDeps(): CouncilCliDeps {
  return {
    roster: {},
    run: {},
    getProject: getProjectSync,
    listProjects: listProjectsSync,
    resolveIssueProject: (issueId) => resolveProjectFromIssueSync(issueId),
    projectKeyForCwd: () => resolveProjectKeyForCwdAsync(process.cwd()),
    readFile: (path) => readFile(path, 'utf8'),
    env: process.env,
    stdout: (text) => { process.stdout.write(text.endsWith('\n') ? text : `${text}\n`); },
    stderr: (text) => { process.stderr.write(text.endsWith('\n') ? text : `${text}\n`); },
  };
}

/** Roles that no operator talks to. */
const REFUSED_ROLES: ReadonlySet<string> = new Set(['worker', 'review', 'test', 'ship', 'flywheel', 'sequencer', 'knowledge', 'strike']);
export const OPERATOR_ONLY = 'Only the operator starts a council. Ask them, or answer the question yourself.';

/** Whether the caller may start a council or a round: never a pipeline agent or the Flywheel. */
export function mayStartCouncil(env: NodeJS.ProcessEnv): boolean {
  const role = env.OVERDECK_SESSION_TYPE?.trim().split('.')[0] ?? '';
  return !REFUSED_ROLES.has(role) && env.OVERDECK_CONVERSATION?.trim() !== FLYWHEEL_CONVERSATION_SESSION;
}

// ─── Text ────────────────────────────────────────────────────────────────────

function memberLine({ letter, model, maker, harness, reason }: CouncilMember): string {
  return `${letter}  ${model} (${maker}) on ${harness}: ${reason}`;
}

function rosterText(roster: Roster): string {
  return [
    ...roster.members.map(memberLine),
    ...roster.skipped.map(({ name, reason }) => `not asked: ${name}: ${reason}`),
    ...roster.notices,
  ].join('\n');
}

function answersText(members: MemberState[]): string {
  const answers = members.filter((member) => member.answer).map((member) =>
    `## Answer ${member.letter} (${member.model}, ${member.maker})${member.earlier ? ' from an earlier round' : ''}\n\n${member.answer!.body.trim()}\n`);
  const rest = members.filter((member) => !member.answer).map((member) => {
    if (member.state === 'working') return `Still working: ${member.letter} (${member.model})`;
    return `No answer: ${member.letter} (${member.model}): ${member.reason}${member.text ? `\n\n${member.text.trim()}\n` : ''}`;
  });
  return [...answers, ...rest].join('\n');
}

/** One line for each member's cost. */
async function costsText(facts: CouncilFacts, members: MemberState[], deps: CouncilCliDeps): Promise<string> {
  const { costs, warnings } = await memberCosts(facts, members, deps.run);
  for (const warning of warnings) deps.stderr(warning);
  return members.map(({ letter, model }) => `Cost of ${letter} (${model}): ${costs.get(letter)}`).join('\n');
}

// ─── Commands ────────────────────────────────────────────────────────────────

export interface RosterOptions {
  models?: string;
  count?: string;
}

function rosterFor(options: RosterOptions, deps: CouncilCliDeps): Promise<Roster> {
  const models = options.models?.split(',').map((model) => model.trim()).filter(Boolean);
  return resolveRoster({ ...(models ? { models } : {}), ...(options.count !== undefined ? { count: Number(options.count) } : {}) }, deps.roster);
}

async function projectFor(options: { issue?: string; project?: string }, deps: CouncilCliDeps) {
  if (options.issue && options.project) throw new Error('Use --issue or --project, not both.');
  const issueId = options.issue ? resolveIssueId(options.issue) : null;
  const resolved = issueId ? deps.resolveIssueProject(issueId) : null;
  if (issueId && !resolved) throw new Error(`No project is configured for ${issueId}.`);
  const key = resolved?.projectKey ?? options.project ?? await deps.projectKeyForCwd();
  if (!key) throw new Error('This folder belongs to no project. Pass --issue <id> or --project <key>.');
  const config = deps.getProject(key);
  if (!config) throw new Error(`No project ${key}; see pan projects list.`);
  if (!options.issue && !options.project) deps.stderr(`Project: ${key}, from the current folder.`);
  return { issueId, project: { key, path: resolved?.projectPath ?? config.path, config } };
}

export interface CouncilStartOptions extends RosterOptions {
  brief?: string;
  quote?: string[];
  issue?: string;
  project?: string;
  title?: string;
  kind?: string;
  score?: boolean;
  at?: string;
  parent?: string;
}

export async function councilMembersCommand(options: RosterOptions & { json?: boolean }, deps: CouncilCliDeps): Promise<number> {
  const roster = await rosterFor(options, deps);
  deps.stdout(options.json ? JSON.stringify(roster, null, 2) : rosterText(roster));
  return COUNCIL_EXIT.ok;
}

export async function councilStartCommand(options: CouncilStartOptions, deps: CouncilCliDeps): Promise<number> {
  if (!mayStartCouncil(deps.env)) throw new Error(OPERATOR_ONLY);
  if (!options.brief) throw new Error('--brief <file> is required: it holds the question.');
  const kind = options.kind ?? 'question';
  if (kind !== 'question' && kind !== 'review') throw new Error(`--kind must be question or review; got ${kind}.`);
  const brief = await deps.readFile(options.brief);
  if (!brief.trim()) throw new Error(`The brief ${options.brief} is empty.`);
  const quotes = await Promise.all((options.quote ?? []).map(async (path) => ({ name: basename(path), text: await deps.readFile(path) })));
  const { issueId, project } = await projectFor(options, deps);
  const roster = await rosterFor(options, deps);

  deps.stderr(rosterText(roster));
  if (roster.members.length > 1) deps.stderr(`This costs about ${roster.members.length} times one answer.`);

  const firstLine = brief.split('\n').map((line) => line.replace(/^#+\s*/, '').trim()).find(Boolean)!;
  const { facts, warnings, failures } = await startCouncil({
    project,
    issueId,
    title: options.title?.trim() || firstLine.slice(0, 80),
    kind,
    score: options.score === true,
    parentId: resolveWorkerParent(options.parent, deps.env),
    ...(options.at ? { at: options.at } : {}),
    brief,
    quotes,
    members: roster.members,
  }, deps.run);

  for (const warning of warnings) deps.stderr(warning);
  for (const { letter, reason } of failures) deps.stderr(`${letter} ${reason}`);
  deps.stderr(`The council works. Wait for the answers with: pan council wait ${facts.id}`);
  deps.stdout(facts.id);
  return COUNCIL_EXIT.ok;
}

async function requireCouncil(id: string): Promise<CouncilFacts> {
  const facts = await readCouncil(id);
  if (!facts) throw new Error(`No council ${id}; run pan council list.`);
  return facts;
}

export async function councilWaitCommand(id: string, options: { timeout?: string }, deps: CouncilCliDeps): Promise<number> {
  const seconds = options.timeout === undefined ? null : Number(options.timeout);
  if (seconds !== null && !(Number.isFinite(seconds) && seconds > 0)) {
    throw new Error(`--timeout must be a positive number of seconds; got ${options.timeout}.`);
  }
  const facts = await requireCouncil(id);
  const members = await waitForCouncil(facts, { timeoutMs: seconds === null ? null : seconds * 1000 }, deps.run);
  deps.stdout(answersText(members));
  if (members.some((member) => member.state === 'working')) {
    deps.stderr(`A member is still working. Wait again with: pan council wait ${id}`);
    return COUNCIL_EXIT.working;
  }
  deps.stdout(`\n${await costsText(facts, members, deps)}`);
  return members.some((member) => member.answer) ? COUNCIL_EXIT.ok : COUNCIL_EXIT.noAnswer;
}

export async function councilRoundCommand(id: string, options: { brief?: string; at?: string }, deps: CouncilCliDeps): Promise<number> {
  if (!mayStartCouncil(deps.env)) throw new Error(OPERATOR_ONLY);
  const facts = await requireCouncil(id);
  const brief = options.brief ? await deps.readFile(options.brief) : undefined;
  const { round, asked, problems } = await startRound(facts, { ...(brief ? { brief } : {}), ...(options.at ? { at: options.at } : {}) }, deps.run);
  for (const problem of problems) deps.stderr(problem);
  deps.stderr(`Round ${round.n} went to ${asked.join(', ')}. Wait for the answers with: pan council wait ${id}`);
  return COUNCIL_EXIT.ok;
}

export async function councilShowCommand(id: string, options: { json?: boolean }, deps: CouncilCliDeps): Promise<number> {
  const facts = await requireCouncil(id);
  const members = await readMembers(facts, deps.run);
  const rounds = await readRounds(id);
  if (options.json) {
    deps.stdout(JSON.stringify({ ...facts, rounds, members: facts.members.map((member, index) => ({ ...member, ...members[index] })) }, null, 2));
    return COUNCIL_EXIT.ok;
  }
  const commits = Object.entries(facts.commits).map(([path, commit]) => (path === '.' ? commit : `${path} ${commit}`)).join(', ');
  deps.stdout([
    `Council ${facts.id}: ${facts.title}`,
    `${facts.kind} about ${facts.issueId ?? facts.projectKey}, asked ${facts.createdAt}, reading ${commits}`,
    ...facts.members.map(memberLine),
    ...rounds.map((round) => `round ${round.n}, asked ${round.at}${round.commit ? `, reading ${round.commit}` : ''}: ${Object.keys(round.after).join(', ')}`),
    '',
    answersText(members),
    '',
    await costsText(facts, members, deps),
  ].join('\n'));
  return COUNCIL_EXIT.ok;
}

export async function councilSaveCommand(id: string, options: { file?: string }, deps: CouncilCliDeps): Promise<number> {
  if (!options.file) throw new Error('--file <answer.md> is required: it holds your answer.');
  const facts = await requireCouncil(id);
  const project = deps.getProject(facts.projectKey);
  if (!project) throw new Error(`No project ${facts.projectKey}; see pan projects list.`);
  const answer = await deps.readFile(options.file);
  if (!answer.trim()) throw new Error(`The answer ${options.file} is empty.`);
  const { path, messages } = await saveCouncil({ facts, project, answer }, deps.run);
  for (const line of messages) deps.stderr(line);
  deps.stdout(path);
  return COUNCIL_EXIT.ok;
}

export async function councilListCommand(options: { issue?: string; project?: string; json?: boolean }, deps: CouncilCliDeps): Promise<number> {
  const issueId = options.issue ? resolveIssueId(options.issue) : null;
  const projects = deps.listProjects().filter(({ key }) => !options.project || key === options.project);
  const saved = (await Promise.all(projects.map(({ config }) => listSavedCouncils(config)))).flat();
  const savedIds = new Set(saved.map((council) => council.id));
  const unsaved = (await listCouncils()).filter((council) => !savedIds.has(council.id)).map((council) => ({
    id: council.id, issueId: council.issueId, projectKey: council.projectKey, date: council.createdAt.slice(0, 10), kind: council.kind as string, title: council.title, path: null,
  }));
  const councils = [...new Map([...saved, ...unsaved].map((council) => [council.id, council])).values()]
    .filter((council) => (!issueId || council.issueId === issueId) && (!options.project || council.projectKey === options.project))
    .sort((a, b) => b.id.localeCompare(a.id));
  if (options.json) deps.stdout(JSON.stringify(councils, null, 2));
  else if (councils.length === 0) deps.stderr('No councils.');
  else {
    deps.stdout(councils.map((council) =>
      `${council.id}  ${council.issueId ?? council.projectKey}  ${council.kind}  ${council.title}  ${council.path ?? '(not saved)'}`).join('\n'));
  }
  return COUNCIL_EXIT.ok;
}

export async function councilStopCommand(id: string, deps: CouncilCliDeps): Promise<number> {
  const { stopped, problems } = await stopCouncil(await requireCouncil(id), deps.run);
  deps.stderr(stopped.length > 0 ? `Stopped ${stopped.join(', ')}.` : 'No member was running.');
  for (const problem of problems) deps.stderr(problem);
  return problems.length > 0 ? COUNCIL_EXIT.error : COUNCIL_EXIT.ok;
}

export function registerCouncilCommands(program: Command, deps: () => CouncilCliDeps = defaultCouncilCliDeps): void {
  const run = async (command: (deps: CouncilCliDeps) => Promise<number>): Promise<never> => {
    const resolved = deps();
    // Launch code logs with console.log and console.info; stdout is for the council's own output only.
    console.log = console.error;
    console.info = console.error;
    return exitCli(await command(resolved).catch((error: unknown) => {
      resolved.stderr(error instanceof Error ? error.message : String(error));
      return COUNCIL_EXIT.error;
    }));
  };
  const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

  const council = program
    .command('council')
    .description('Ask several models the same question and collect their answers');

  council
    .command('members')
    .description('List the models a council would ask, with maker, harness and reason; starts nothing')
    .option('--models <ids>', 'Ask exactly these models (two to five, comma-separated)')
    .option('--count <n>', 'How many makers to ask, two to five (default: 3)')
    .option('--json', 'Print JSON')
    .action((options: RosterOptions & { json?: boolean }) => run((d) => councilMembersCommand(options, d)));

  council
    .command('start')
    .description('Ask the question: start every member read-only on one fixed commit and print the council id')
    .option('--brief <file>', 'The question and the facts it needs (required)')
    .option('--quote <file>', 'Text from an issue, a plan or a pull request, passed on as data (repeatable)', collect)
    .option('--issue <id>', 'The issue the question is about')
    .option('--project <key>', 'The project the question is about, without an issue (default: the current folder\'s)')
    .option('--title <text>', 'Title in lists (default: the first line of the brief)')
    .option('--kind <kind>', 'question or review (default: question)')
    .option('--score', 'Ask for a score out of 10 as well')
    .option('--at <ref>', 'Read this commit (default: the HEAD of the issue\'s workspace, else the target branch)')
    .option('--models <ids>', 'Ask exactly these models (two to five, comma-separated)')
    .option('--count <n>', 'How many makers to ask, two to five (default: 3)')
    .option('--parent <id>', 'Asking agent or conversation (default: $OVERDECK_AGENT_ID, then $OVERDECK_CONVERSATION)')
    .action((options: CouncilStartOptions) => run((d) => councilStartCommand(options, d)));

  council
    .command('wait <id>')
    .description('Wait for the answers and print them (exit 0 at least one answer, 2 none, 3 still working, 1 error)')
    .option('--timeout <seconds>', 'Stop waiting after this many seconds (exit 3; the members keep working)')
    .action((id: string, options: { timeout?: string }) => run((d) => councilWaitCommand(id, options, d)));

  council
    .command('round <id>')
    .description('Show each member the others\' answers without names and ask again (a question at most twice in all, a review three times)')
    .option('--brief <file>', 'What to look at in this round')
    .option('--at <ref>', 'Move the tree of a review to this commit first')
    .action((id: string, options: { brief?: string; at?: string }) => run((d) => councilRoundCommand(id, options, d)));

  council
    .command('show <id>')
    .description('Show a council and the answers it has so far')
    .option('--json', 'Print JSON')
    .action((id: string, options: { json?: boolean }) => run((d) => councilShowCommand(id, options, d)));

  council
    .command('save <id>')
    .description('Save question, answer, members, costs and raw answers in the project\'s .pan/notes/, then stop the members')
    .option('--file <file>', 'Your answer, as Markdown (required)')
    .action((id: string, options: { file?: string }) => run((d) => councilSaveCommand(id, options, d)));

  council
    .command('list')
    .description('List councils, saved ones with their file, newest first')
    .option('--issue <id>', 'Only councils about this issue')
    .option('--project <key>', 'Only councils of this project')
    .option('--json', 'Print JSON')
    .action((options: { issue?: string; project?: string; json?: boolean }) => run((d) => councilListCommand(options, d)));

  council
    .command('stop <id>')
    .description('Stop every member that still runs and remove the tree; the answers stay')
    .action((id: string) => run((d) => councilStopCommand(id, d)));
}
