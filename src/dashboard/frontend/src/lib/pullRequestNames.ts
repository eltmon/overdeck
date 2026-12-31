/** PAN-8036: short names for the pull requests of one issue, for a question that says which ones it means. */
import { parsePullRequestRef } from '@overdeck/contracts';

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
