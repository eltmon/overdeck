/**
 * What a council cost, and its saved record (PAN-7669).
 *
 * The record is one Markdown file in the plan home's `.pan/notes/`, a project-level folder, so the project's
 * own rule decides whether it is committed (`commit_project_artifacts`). Its frontmatter is what
 * `pan council list` searches, also for councils that another machine saved.
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { formatUsd } from '@overdeck/contracts';
import { Effect } from 'effect';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import { listWorkerReports as listReports, type WorkerReport } from '../agents/worker/report.js';
import { CostDoorLive, CostWriter } from '../overdeck/cost.js';
import { getAgentCostSplit, type AgentCostSplit } from '../overdeck/cost-agent-stats.js';
import { commitPlanArtifacts, pushPlanArtifacts } from '../overdeck/plan-artifact-commit.js';
import { surfacePlanArtifactPush } from '../overdeck/plan-artifact-push-report.js';
import { committedMessage, decideProjectArtifactCommit, keptLocalMessage } from '../overdeck/project-artifact-policy.js';
import { resolvePlanHome } from '../pan-dir/paths.js';
import type { ProjectConfig } from '../projects.js';
import type { RuntimeName } from '../runtimes/types.js';
import { slugify } from '../xbrief/lifecycle.js';
import { readBrief, readRounds, type CouncilFacts, type CouncilRound } from './home.js';
import { QUESTION_HEADING, message, readMembers, stopCouncil, type MemberState, type RunDeps } from './run.js';

// ─── Costs ───────────────────────────────────────────────────────────────────

type CostSource = 'codex' | 'ohmypi' | 'acp' | 'prime-agent' | 'grok' | 'antigravity';

/** The sweep that brings a harness's usage into the ledger. Claude Code's hooks write it themselves. */
const COST_SOURCE: Partial<Record<RuntimeName, CostSource>> = {
  codex: 'codex',
  pi: 'ohmypi',
  ohmypi: 'ohmypi',
  acp: 'acp',
  'kimi-code': 'acp',
  opencode: 'acp',
  muse: 'acp',
  'prime-agent': 'prime-agent',
  grok: 'grok',
  antigravity: 'antigravity',
};

export interface CostDeps {
  reconcile?: (source: CostSource, agentIds: string[]) => Promise<unknown>;
  costSplit?: (agentIds: string[]) => ReadonlyMap<string, AgentCostSplit>;
}

function reconcileSource(source: CostSource, agentIds: string[]): Promise<unknown> {
  return Effect.runPromise(CostWriter.use((writer) => writer.reconcile({ source, agentIds })).pipe(Effect.provide(CostDoorLive)));
}

function dollars(usd: number): string {
  return usd > 0 && usd < 0.005 ? `less than ${formatUsd(0.01)}` : formatUsd(usd);
}

export function costText(split: AgentCostSplit | undefined): string {
  if (!split) return 'not recorded yet';
  const covered = split.coveredUsd > 0 ? `covered by your plan (worth ${dollars(split.coveredUsd)})` : null;
  if (split.billedUsd > 0) return covered ? `${dollars(split.billedUsd)}, and more ${covered}` : dollars(split.billedUsd);
  return covered ?? (split.tokens > 0 ? `no price known (${split.tokens} tokens)` : 'not recorded yet');
}

/** Each member's cost by letter, after bringing the members' own usage into the ledger. */
export async function memberCosts(
  facts: CouncilFacts,
  members: MemberState[],
  deps: CostDeps = {},
): Promise<{ costs: Map<string, string>; warnings: string[] }> {
  const bySource = new Map<CostSource, string[]>();
  for (const [index, { workerId }] of members.entries()) {
    const source = COST_SOURCE[facts.members[index]!.harness];
    if (workerId && source) bySource.set(source, [...(bySource.get(source) ?? []), workerId]);
  }
  const warnings: string[] = [];
  for (const [source, agentIds] of bySource) {
    try {
      await (deps.reconcile ?? reconcileSource)(source, agentIds);
    } catch (error) {
      warnings.push(`The ${source} usage could not be read, so a cost below can be too low: ${message(error)}`);
    }
  }
  const split = (deps.costSplit ?? getAgentCostSplit)(members.flatMap(({ workerId }) => (workerId ? [workerId] : [])));
  return { costs: new Map(members.map(({ letter, workerId }) => [letter, costText(workerId ? split.get(workerId) : undefined)])), warnings };
}

// ─── Saved record ────────────────────────────────────────────────────────────

export interface SavedCouncil {
  id: string;
  issueId: string | null;
  projectKey: string;
  /** `yyyy-mm-dd` */
  date: string;
  kind: string;
  title: string;
  path: string;
}

export interface RecordDeps extends RunDeps, CostDeps {
  listWorkerReports?: (id: string) => Promise<WorkerReport[]>;
  /** Commits and pushes the file by the project's rule; returns the lines to print. */
  commitNote?: (input: { planHome: string; path: string; project: ProjectConfig; subject: string }) => Promise<string[]>;
}

/** As the order books do it (`commitOrders`): never throws for a refused commit or push, the file stays. */
async function commitNote({ planHome, path, project, subject }: { planHome: string; path: string; project: ProjectConfig; subject: string }): Promise<string[]> {
  const decision = await decideProjectArtifactCommit(planHome, { project });
  if (!decision.commit) return [keptLocalMessage('Council', path, decision)];
  const commit = await commitPlanArtifacts({ cwd: planHome, paths: [path], message: subject });
  if (!commit.committed && commit.reason !== 'nothing to commit') return [`Council saved in ${path}; not committed: ${commit.reason}`];
  const push = await pushPlanArtifacts(planHome);
  const description = await surfacePlanArtifactPush(push, { planHome, command: 'pan council' });
  return [
    ...(commit.committed ? [committedMessage('Council', decision.branch, push.pushed ? push.sha : commit.sha, push.pushed ? decision.upstream : undefined)] : []),
    ...(description ? [`Council push: ${description.message}`] : []),
  ];
}

/** The round a report answers: the last one that asked this member before the report came. */
function roundOf(report: WorkerReport, letter: string, rounds: CouncilRound[]): number {
  return rounds.filter((round) => round.after[letter] !== undefined && report.seq > round.after[letter]!).at(-1)?.n ?? 1;
}

function noteText(input: {
  facts: CouncilFacts; answer: string; question: string; members: MemberState[]; costs: ReadonlyMap<string, string>;
  reports: ReadonlyMap<string, WorkerReport[]>; rounds: CouncilRound[];
}): string {
  const { facts, members, rounds } = input;
  const frontmatter = stringifyYaml({
    council: facts.id,
    issue: facts.issueId,
    project: facts.projectKey,
    date: facts.createdAt.slice(0, 10),
    kind: facts.kind,
    models: facts.members.map((member) => member.model),
  });
  const read = [
    ...Object.entries(facts.commits).map(([path, commit]) => (path === '.' ? commit : `${path} at ${commit}`)),
    ...rounds.flatMap((round) => (round.commit ? [`${round.commit} from round ${round.n} on`] : [])),
  ].join(', ');
  const memberLines = members.map(({ letter, model, maker, answer, reason }, index) =>
    `- **${letter}:** ${model} (${maker}) on ${facts.members[index]!.harness}. Cost: ${input.costs.get(letter)}.${answer ? '' : ` No answer: ${reason ?? 'still working when the council was saved'}.`}`);
  const raw = members.flatMap(({ letter, model, reason }) => {
    const reports = input.reports.get(letter) ?? [];
    if (reports.length === 0) return [`### ${letter} (${model})\n\nNo answer: ${reason ?? 'still working when the council was saved'}.`];
    return reports.map((report) =>
      `### ${letter} (${model}), round ${roundOf(report, letter, rounds)}${report.status === 'done' ? '' : `, reported ${report.status}`}\n\n${report.body.trim()}`);
  });
  return [
    `---\n${frontmatter}---`,
    `# ${facts.title}`,
    `## Answer\n\n${input.answer.trim()}`,
    `## Question\n\n${input.question.trim()}`,
    `## Members and cost\n\nThe members read ${read}.\n\n${memberLines.join('\n')}`,
    '## Raw answers',
    ...raw,
  ].join('\n\n') + '\n';
}

/** Writes the record, commits it by the project's rule, then stops live members and removes the tree. */
export async function saveCouncil(
  input: { facts: CouncilFacts; project: ProjectConfig; answer: string },
  deps: RecordDeps = {},
): Promise<{ path: string; messages: string[] }> {
  const { facts, project } = input;
  const members = await readMembers(facts, deps);
  const { costs, warnings } = await memberCosts(facts, members, deps);
  const reports = new Map(await Promise.all(members.flatMap(({ letter, workerId }) =>
    (workerId ? [(deps.listWorkerReports ?? listReports)(workerId).then((list) => [letter, list] as const)] : []))));
  const prompt = await readBrief(facts.id);
  const rounds = await readRounds(facts.id);
  const text = noteText({
    facts, answer: input.answer, members, costs, reports, rounds,
    question: prompt.slice(prompt.indexOf(QUESTION_HEADING) + QUESTION_HEADING.length),
  });

  const planHome = resolvePlanHome(project.path);
  const notes = join(planHome, '.pan', 'notes');
  const path = join(notes, `council-${facts.id}-${slugify(facts.title).slice(0, 50).replace(/-$/, '')}.md`);
  await mkdir(notes, { recursive: true });
  await writeFile(path, text);

  const subject = `chore(workspace): save council ${facts.id} on ${facts.issueId ?? facts.projectKey}`;
  const committed = await (deps.commitNote ?? commitNote)({ planHome, path, project, subject })
    .catch((error: unknown) => [`Council saved in ${path}; not committed: ${message(error)}`]);
  const { problems } = await stopCouncil(facts, deps);
  return { path, messages: [...warnings, ...committed, ...problems] };
}

/** The saved councils in a project's notes, newest first. A file without a council's frontmatter is passed over. */
export async function listSavedCouncils(project: ProjectConfig): Promise<SavedCouncil[]> {
  const notes = join(resolvePlanHome(project.path), '.pan', 'notes');
  const names = (await readdir(notes).catch(() => [] as string[])).filter((name) => /^council-.*\.md$/.test(name));
  const saved = await Promise.all(names.map(async (name): Promise<SavedCouncil | null> => {
    const path = join(notes, name);
    const match = /^---\n([\s\S]*?)\n---\n+(?:# (.*))?/.exec(await readFile(path, 'utf-8'));
    if (!match) return null;
    let head: Record<string, unknown> | null;
    try {
      head = parseYaml(match[1]!) as Record<string, unknown> | null;
    } catch {
      return null;
    }
    if (typeof head?.council !== 'string') return null;
    return {
      id: head.council,
      issueId: typeof head.issue === 'string' ? head.issue : null,
      projectKey: String(head.project),
      date: String(head.date),
      kind: String(head.kind),
      title: match[2]?.trim() || name,
      path,
    };
  }));
  return saved.filter((council): council is SavedCouncil => council !== null).sort((a, b) => b.id.localeCompare(a.id));
}
