/**
 * PAN-7623: the CI of the main branch of several projects in one GraphQL question. After a night each project that was
 * failing has to be asked about, and one at a time that takes two requests each.
 *
 * It says what `fillProjectCiObservation` reads with REST: the newest commit with a push run of the CI workflow, and all
 * workflow runs of it on that branch. What it cannot say for certain is null, and that project is read by itself.
 *
 * Measured on 2026-12-28 with large public repositories: 10 with 5 commits each take 3 seconds and 1 point. GitHub
 * refused a question for 20 with 10 commits each ("Resource limits for this query exceeded").
 */
import type { ProjectCiSuite } from '@overdeck/contracts';

import { aboutRequest } from '../github-quota/about.js';
import { githubGraphqlPartial } from '../github-quota/graphql-partial.js';
import type { PulseGraphql } from '../github-state/pulse.js';
import { MAIN_CI_WORKFLOW_FILE } from './project-ci-github.js';

export const PROJECTS_PER_QUESTION = 10;
/** A push that only keeps books starts no CI, so the newest run is often a few commits back. */
const COMMITS = 5;
const SUITES = 30;
/** GitHub Actions, the same on github.com for everybody. */
const ACTIONS_APP_ID = 15368;
const CI_WORKFLOW_PATH = `.github/workflows/${MAIN_CI_WORKFLOW_FILE}`;

export interface MainBranch {
  repository: string;
  branch: string;
  /** Known not to have the CI workflow: then its newest commit counts. */
  hasNoCi: boolean;
}
export interface MainCi { headSha: string; suites: Record<string, ProjectCiSuite> }

const FRAGMENT = `
fragment H on Commit{history(first:${COMMITS}){nodes{oid checkSuites(first:${SUITES},filterBy:{appId:${ACTIONS_APP_ID}}){totalCount nodes{
databaseId status conclusion branch{name} workflowRun{url event updatedAt file{path}}}}}}}`;

export function mainCiQuery(branches: readonly MainBranch[]): string {
  const aliases = branches.map(({ repository, branch }, index) => {
    const [owner, name] = repository.split('/');
    return `m${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){ref(qualifiedName:${JSON.stringify(`refs/heads/${branch}`)}){target{...H}}}`;
  });
  return `query MainCi{rateLimit{cost remaining resetAt limit}\n${aliases.join('\n')}}${FRAGMENT}`;
}

interface RawSuite {
  databaseId?: number | null; status?: string; conclusion?: string | null; branch?: { name?: string } | null;
  workflowRun?: { url?: string; event?: string; updatedAt?: string; file?: { path?: string } | null } | null;
}
interface RawCommit { oid?: string; checkSuites?: { totalCount?: number; nodes?: Array<RawSuite | null> | null } | null }
type RawAnswer = Record<string, { ref?: { target?: { history?: { nodes?: Array<RawCommit | null> | null } } | null } | null } | null>;

/** Null when anything up to the commit that counts is missing: a list with a gap could look green. */
function readOf(commits: Array<RawCommit | null> | null | undefined, { branch, hasNoCi }: MainBranch): MainCi | null {
  for (const commit of commits ?? []) {
    const { totalCount, nodes } = commit?.checkSuites ?? {};
    if (!commit?.oid || !nodes || nodes.length !== totalCount) return null;
    const suites: MainCi['suites'] = {};
    let isCiHead = hasNoCi;
    for (const suite of nodes) {
      if (!suite?.databaseId || !suite.status) return null;
      const { workflowRun: run } = suite;
      if (!run || suite.branch?.name !== branch) continue;
      if (!run.url || !run.updatedAt || (run.event === 'push' && !run.file?.path)) return null;
      if (run.event === 'push' && run.file?.path === CI_WORKFLOW_PATH) isCiHead = true;
      suites[String(suite.databaseId)] = {
        status: suite.status.toLowerCase(), conclusion: suite.conclusion?.toLowerCase() ?? null, htmlUrl: run.url, observedAt: run.updatedAt,
      };
    }
    if (isCiHead) return { headSha: commit.oid, suites };
  }
  return null;
}

const askGitHub: PulseGraphql = (query) => githubGraphqlPartial(query, {}, { caller: 'ci-repair' });

/** For each branch its CI, or null when GitHub did not say all of it. Rejects when it said nothing at all. */
export async function askMainCiTogether(branches: readonly MainBranch[], graphql: PulseGraphql = askGitHub): Promise<Array<MainCi | null>> {
  const { data, errors } = await aboutRequest('main of', branches.map(({ repository }) => repository), () => graphql(mainCiQuery(branches)));
  if (data === null || typeof data !== 'object') throw new Error('the question for the CI of several projects got no data');
  const failed = new Set((Array.isArray(errors) ? errors as Array<{ path?: unknown }> : []).map(({ path }) => (Array.isArray(path) ? path[0] : undefined)));
  // An error that names no project can be about each of them.
  if (failed.has(undefined)) return branches.map(() => null);
  return branches.map((branch, index) => {
    const alias = `m${index}`;
    return failed.has(alias) ? null : readOf((data as RawAnswer)[alias]?.ref?.target?.history?.nodes, branch);
  });
}
