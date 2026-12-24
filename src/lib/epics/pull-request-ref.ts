/**
 * The text form of a pull request in `epic_items` (PAN-7138): lower case,
 * `github.com/acme/web#12` on GitHub and `gitlab.com/acme/team/api!7` on
 * GitLab. The mark names the forge, so the address of a self-hosted GitLab
 * merge request can be rebuilt. Pure.
 */
import { canonicalPullRequestUrl, parsePullRequestRef, type ParsedPullRequestRef } from '@overdeck/contracts';

const REF = /^([a-z0-9.-]+(?::\d+)?)\/((?:[\w.-]+\/)+[\w.-]+)([#!])([1-9]\d*)$/;

export function pullRequestRefText(ref: ParsedPullRequestRef): string {
  return `${ref.host}/${ref.repository}${ref.forge === 'gitlab' ? '!' : '#'}${ref.number}`;
}

/** `github.com/acme/web#12`, `gitlab.com/acme/team/api!7`; null for text that is no PR address. */
export function pullRequestRefOf(url: string): string | null {
  const parsed = parsePullRequestRef(url);
  return parsed ? pullRequestRefText(parsed) : null;
}

/** Back to host, repository, number, forge and canonical address. */
export function parsePullRequestRefText(ref: string): ParsedPullRequestRef | null {
  const match = REF.exec(ref);
  if (!match) return null;
  const forge = match[3] === '!' ? 'gitlab' : 'github';
  const key = { host: match[1]!, repository: match[2]!, number: Number(match[4]) };
  if (!Number.isSafeInteger(key.number) || key.repository !== key.repository.toLowerCase()) return null;
  return { ...key, forge, url: canonicalPullRequestUrl(key, forge) };
}
