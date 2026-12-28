/**
 * PAN-7679: finds projects by what a person has at hand: a name, an issue
 * number, an owner, a tag, a path or a pasted GitHub link. Local data only, so a typed
 * letter asks no server.
 */
import type { ProjectData } from '../components/CommandDeck/projectsData';
import { githubOwnerOf, projectOwnerOf } from '../components/sidebar/projectOwners';

export interface ProjectSearchResult {
  project: ProjectData;
  /** What matched, when the name does not contain the text. */
  why?: string;
}

/** Any address of a repository or an owner on GitHub: `https://github.com/o/r/pull/7`, `github.com/o`, `git@github.com:o/r.git`. */
export const GITHUB_LINK = /^(?:[a-z+]+:\/\/)?(?:[^\s/@]+@)?(?:www\.)?github\.com[/:]([^\s/?#]+)(?:\/([^\s/?#]+))?/;
const ISSUE_ID = /^([a-z][\w-]*)-\d+$/;
const ISSUE_NUMBER = /^#?(\d+)$/;

type Personal = { stars: ReadonlySet<string>; lastUsed: Readonly<Record<string, number>>; tags?: Readonly<Record<string, readonly string[]>> };

export function searchProjects(projects: readonly ProjectData[], query: string, personal: Personal): ProjectSearchResult[] {
  const text = query.trim().toLowerCase();
  if (!text) return [];
  const usedAt = (project: ProjectData) => personal.lastUsed[project.key] ?? 0;
  const byPreference = (a: ProjectData, b: ProjectData) => (
    Number(personal.stars.has(b.key)) - Number(personal.stars.has(a.key)) || usedAt(b) - usedAt(a) || a.name.localeCompare(b.name)
  );
  const preferred = [...projects].sort(byPreference);

  const link = GITHUB_LINK.exec(text);
  if (link) {
    const owner = link[1]!;
    const repo = link[2]?.replace(/\.git$/, '');
    return preferred
      .filter(({ githubRepo }) => (repo ? githubRepo?.toLowerCase() === `${owner}/${repo}` : githubOwnerOf(githubRepo)?.toLowerCase() === owner))
      .map((project) => ({ project, why: project.githubRepo! }));
  }

  const prefix = ISSUE_ID.exec(text)?.[1];
  const ofPrefix = prefix ? preferred.filter((project) => project.issuePrefixes?.some((own) => own.toLowerCase() === prefix)) : [];
  if (ofPrefix.length > 0) return ofPrefix.map((project) => ({ project, why: text.toUpperCase() }));

  const number = ISSUE_NUMBER.exec(text)?.[1];
  const tagsOf = ({ key }: ProjectData) => personal.tags?.[key] ?? [];
  if (number === undefined) return searchText(preferred, text, tagsOf);
  const ofNumber = preferred.flatMap((project) => {
    const issue = project.features.find((feature) => feature.issueId.endsWith(`-${number}`));
    return issue ? [{ project, why: issue.issueId }] : [];
  });
  return [...ofNumber, ...searchText(preferred, number, tagsOf).filter(({ project }) => !ofNumber.some((found) => found.project === project))];
}

/** Every word must be in the name, key, owner, a tag, repository or path. The projects keep their order within one rank. */
function searchText(projects: readonly ProjectData[], text: string, tagsOf: (project: ProjectData) => readonly string[]): ProjectSearchResult[] {
  const words = text.split(/\s+/);
  const ranked: Array<ProjectSearchResult & { rank: number }> = [];
  for (const project of projects) {
    const name = project.name.toLowerCase();
    const key = project.key.toLowerCase();
    const labels = [project.githubRepo, project.gitlabRepo, project.key, projectOwnerOf(project), ...tagsOf(project)];
    const missing = words.filter((word) => !name.includes(word));
    const matches = missing.map((word) => [...labels, project.path].find((field) => field?.toLowerCase().includes(word)));
    if (matches.includes(undefined)) continue;
    const rank = name === text ? 0
      : key === text ? 1
        : name.startsWith(text) ? 2
          : missing.length === 0 ? 3
            : matches.every((match) => labels.includes(match)) ? 4 : 5;
    ranked.push({ project, rank, ...(missing.length > 0 ? { why: [...new Set(matches)].join(' · ') } : {}) });
  }
  return ranked.sort((a, b) => a.rank - b.rank).map(({ project, why }) => (why ? { project, why } : { project }));
}
