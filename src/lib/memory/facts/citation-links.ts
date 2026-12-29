/**
 * How a citation reads and where it opens (PAN-7923 WI-5), for `pan memory show` and the
 * Knowledge page. Git runs asynchronously, because the dashboard server uses this module.
 */
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { canonicalPullRequestUrl, codeLinkWebUrl, repoFromRemoteUrl, type MemoryCitationView } from '@overdeck/contracts';
import { readRepoIdentity } from '../../code-links.js';
import { checkFileCitation, locateCitedFile } from './citation-check.js';
import { parseCitation, type Citation, type FileCitation } from './citations.js';

export type CitationLink = Omit<MemoryCitationView, 'state'>;

type RepoIdentity = Awaited<ReturnType<typeof readRepoIdentity>>;

/** What was read for one answer, so that many citations of one folder or file read it once. */
export interface CitationReads {
  repos: Map<string, Promise<RepoIdentity>>;
  files: Map<string, string[] | null>;
}

export function newCitationReads(): CitationReads {
  return { repos: new Map(), files: new Map() };
}

function forgeOf(repo: string): 'github' | 'gitlab' | null {
  return repoFromRemoteUrl(`https://${repo}`)?.forge ?? null;
}

async function fileUrl(checkoutRoot: string, citation: FileCitation, reads: CitationReads): Promise<string | null> {
  const located = locateCitedFile(checkoutRoot, citation.path);
  if (located === 'unknown') return null;
  let file: string;
  let folder: string;
  if (located === 'gone') {
    // The forge still has the file at the cited commit.
    folder = dirname(join(checkoutRoot, citation.path));
    while (!existsSync(folder)) folder = dirname(folder);
    file = join(realpathSync(folder), relative(folder, join(checkoutRoot, citation.path)));
  } else {
    file = located.real;
    folder = dirname(file);
  }
  let identity = reads.repos.get(folder);
  if (identity === undefined) {
    identity = readRepoIdentity(folder);
    reads.repos.set(folder, identity);
  }
  const found = await identity;
  if (found === null) return null;
  const { top, repo } = found;
  const url = codeLinkWebUrl({ repo, path: relative(top, file).split(sep).join('/'), ref: citation.sha });
  const { start, end } = citation;
  // Other hosts get the address of the repository, which has no lines.
  if (start === undefined || !url.includes('/blob/')) return url;
  if (end === undefined || end === start) return `${url}#L${start}`;
  return `${url}#L${start}-${forgeOf(repo) === 'gitlab' ? '' : 'L'}${end}`;
}

async function describe(checkoutRoot: string | null, citation: Citation, reads: CitationReads): Promise<Omit<CitationLink, 'ref'>> {
  switch (citation.kind) {
    case 'file': {
      const { path, sha, start, end } = citation;
      const lines = start === undefined ? '' : end === undefined || end === start ? `:${start}` : `:${start}-${end}`;
      return { label: `${path}${lines} at ${sha.slice(0, 7)}`, url: checkoutRoot === null ? null : await fileUrl(checkoutRoot, citation, reads), path: null };
    }
    case 'issue':
      return { label: citation.id, url: null, path: `/issues/${encodeURIComponent(citation.id)}` };
    case 'pr':
      return {
        label: `${citation.repository}#${citation.number}`,
        url: canonicalPullRequestUrl(citation, forgeOf(`${citation.host}/${citation.repository}`) ?? 'github'),
        path: null,
      };
    case 'commit': {
      const { repo, sha } = citation;
      const forge = repo === null ? null : forgeOf(repo);
      return {
        label: `commit ${sha.slice(0, 7)}`,
        url: forge === null ? null : `https://${repo}/${forge === 'gitlab' ? '-/' : ''}commit/${sha}`,
        path: null,
      };
    }
    case 'url':
      return { label: citation.url, url: citation.url, path: null };
    case 'conversation':
      return {
        label: `conversation ${citation.name}${citation.messageId === undefined ? '' : `, message ${citation.messageId}`}`,
        url: null,
        path: `/conv/${encodeURIComponent(citation.name)}`,
      };
  }
}

/** `checkoutRoot` is what cited paths are relative to; null for the operator and machine stores. */
export async function citationLink(checkoutRoot: string | null, text: string, reads: CitationReads = newCitationReads()): Promise<CitationLink> {
  const citation = parseCitation(text);
  if (citation === null) return { ref: text, label: text, url: null, path: null };
  return { ref: text, ...(await describe(checkoutRoot, citation, reads)) };
}

/** A citation with its link and whether the evidence is still as it was. */
export async function citationView(checkoutRoot: string | null, text: string, reads: CitationReads): Promise<MemoryCitationView> {
  const citation = parseCitation(text);
  const state = checkoutRoot !== null && citation?.kind === 'file' ? checkFileCitation(checkoutRoot, citation, reads.files) : 'unknown';
  return { ...(await citationLink(checkoutRoot, text, reads)), state };
}
