/** PAN-8036: short names for the pull requests of one issue, for a question that says which ones it means. */
import { parsePullRequestRef, type DerivedIssueState } from '@overdeck/contracts';

/** The addresses of the open pull requests of the issue, and how many of its other repositories Overdeck could not read. */
export function openPullRequests(derived: DerivedIssueState | undefined): { urls: readonly string[]; unread: number } {
  const pr = derived?.pr;
  const landed = derived?.landedCount ?? 0;
  // After one repository landed, `pr` can be the landed one while the rest is unread; its `mergeable` is null then.
  const surelyOpen = pr && !pr.merged && (landed === 0 || pr.mergeable !== null);
  const urls = pr?.openPrUrls ?? (surelyOpen ? [pr.url] : []);
  return { urls, unread: Math.max(0, (derived?.requiredCount ?? 0) - landed - urls.length) };
}

const lastPart = (repository: string) => repository.slice(repository.lastIndexOf('/') + 1);

/**
 * One name for each address, in the same order. One address: `#12`, or `!12` on GitLab. Several: `api #12`, with the
 * whole path of the repository when two different ones end alike. An address that cannot be parsed stays as it is.
 */
export function pullRequestNames(urls: readonly string[]): string[] {
  const refs = urls.map((url) => parsePullRequestRef(url));
  return refs.map((ref, index) => {
    if (!ref) return urls[index]!;
    const number = `${ref.forge === 'gitlab' ? '!' : '#'}${ref.number}`;
    if (urls.length === 1) return number;
    const last = lastPart(ref.repository);
    const sharesLast = refs.some((other) => other && other.repository !== ref.repository && lastPart(other.repository) === last);
    return `${sharesLast ? ref.repository : last} ${number}`;
  });
}
