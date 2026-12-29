/**
 * Citations of a curated memory fact (PAN-7923): where to check what the fact says.
 * One citation is one token, `<kind>:<value>`, stored in the fact's `citations` list.
 * This module holds the stored forms and the privacy rules. It is pure: `store.ts`
 * uses it on the launch path, so no file system, git or network call belongs here.
 *
 * An entry of an unknown kind is kept as it is, because a later version may add a
 * kind and the fact must not leave the index because of it.
 */
import { createHash } from 'node:crypto';
import { isSafeRepoKey, isSafeRepoRelativePath } from '@overdeck/contracts';
import { redactSensitiveText } from '../../secret-redaction.js';

export const MAX_CITATIONS = 10;
export const MAX_CITATION_LENGTH = 500;
export const MAX_CITED_LINES = 100;

/** `path` is relative to the checkout root and decoded; `end` equals `start` for one line. */
export type FileCitation = { kind: 'file'; path: string; sha: string; start?: number; end?: number; fingerprint?: string };

export type Citation =
  | FileCitation
  | { kind: 'issue'; id: string }
  | { kind: 'pr'; host: string; repository: string; number: number }
  /** `repo` is a repo key such as `github.com/owner/repo`; null without a linkable origin. */
  | { kind: 'commit'; repo: string | null; sha: string }
  | { kind: 'url'; url: string }
  | { kind: 'conversation'; name: string; messageId?: string };

const KIND = /^([a-z][a-z0-9-]*):(.*)$/;
const WHITESPACE_OR_CONTROL = /[\s\p{Cc}]/u;
const FILE = /^repo:([^\s#]+)@([0-9a-f]{40})(?:#L(\d+)(?:-L(\d+))?(?:~([0-9a-f]{16}))?)?$/;
const ISSUE = /^issue:([A-Za-z0-9][A-Za-z0-9_-]*)$/;
const PULL_REQUEST = /^pr:([a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?)\/((?:[\w.-]+\/)+[\w.-]+)#([1-9]\d*)$/;
const COMMIT = /^commit:(?:([^\s@]+)@)?([0-9a-f]{40})$/;
const CONVERSATION = /^conversation:([^\s#]+)(?:#([^\s#]+))?$/;
const WINDOWS_DRIVE = /^[A-Za-z]:\//;
const LOCAL_HOST = /^(?:(?:.+\.)?localhost|127\.\d+\.\d+\.\d+|\[::1\])\.?$/;
const SECRET_PARAMETER_WORDS = new Set([
  'token', 'key', 'sig', 'signature', 'secret', 'password', 'credential', 'auth', 'jwt',
]);

function decodePath(encoded: string): string | null {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

/** Whether a parameter name such as `X-Amz-Signature` or `accessToken` has a word that names a secret. */
function namesSecret(parameter: string): boolean {
  return parameter
    .replace(/([a-z0-9])([A-Z])|([A-Z])(?=[A-Z][a-z])/g, '$1$3-$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((word) => SECRET_PARAMETER_WORDS.has(word));
}

function addressProblem(text: string): string | null {
  if (!text.startsWith('https://')) return 'an address must start with https://';
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return 'the https address is not valid';
  }
  if (url.username !== '' || url.password !== '') return 'the address holds a user name or password';
  if (LOCAL_HOST.test(url.hostname)) return 'the address works only on this computer';
  // A fragment can hold parameters too (`#access_token=…`, `#/page?token=…`); a plain `#token` is a heading.
  const names = [
    ...url.searchParams.keys(),
    ...url.hash.slice(1).split(/[?&]/).filter((part) => part.includes('=')).flatMap((part) => [...new URLSearchParams(part).keys()]),
  ];
  return names.some(namesSecret) ? 'the address holds a token or another secret parameter' : null;
}

function repoPathProblem(value: string): string | null {
  const encoded = value.replace(/#.*$/, '').replace(/@[0-9a-f]{40}$/, '');
  const path = decodePath(encoded);
  if (path === null) return 'the path has a percent sign that is not encoded as %25';
  return isSafeRepoRelativePath(path) && !WINDOWS_DRIVE.test(path) ? null : 'the path is not inside the repository';
}

/**
 * Why `text` may not be stored as a citation; null when it may. The reason never repeats
 * the text, because it can hold the secret. A null says nothing about whether this version
 * can read the entry: `parseCitation` does.
 */
export function citationProblem(text: string): string | null {
  if (text.length > MAX_CITATION_LENGTH) return `a citation can have at most ${MAX_CITATION_LENGTH} characters`;
  if (WHITESPACE_OR_CONTROL.test(text)) return 'a citation cannot hold spaces or control characters';
  const match = KIND.exec(text);
  if (!match) return 'a citation needs a kind in front, such as repo:, issue: or https:';
  const [, kind, value] = match;
  if (kind === 'http' || kind === 'file') return `${kind}: addresses cannot be cited; use https://`;
  if (kind === 'https') {
    const problem = addressProblem(text);
    if (problem !== null) return problem;
  } else if (/^[/~]/.test(value)) {
    return 'a citation cannot hold a local path';
  }
  if (redactSensitiveText(text) !== text) return 'the citation holds secret-like content';
  return kind === 'repo' ? repoPathProblem(value) : null;
}

/** Read a stored citation; null for an unknown kind, a malformed entry, or one that may not be stored. */
export function parseCitation(text: string): Citation | null {
  if (citationProblem(text) !== null) return null;
  if (text.startsWith('https://')) return { kind: 'url', url: text };

  const file = FILE.exec(text);
  if (file) {
    const path = decodePath(file[1]);
    if (path === null) return null;
    if (file[3] === undefined) return { kind: 'file', path, sha: file[2] };
    const start = Number(file[3]);
    const end = file[4] === undefined ? start : Number(file[4]);
    if (start < 1 || end < start || !Number.isSafeInteger(end)) return null;
    return { kind: 'file', path, sha: file[2], start, end, ...(file[5] === undefined ? {} : { fingerprint: file[5] }) };
  }

  const issue = ISSUE.exec(text);
  if (issue) return { kind: 'issue', id: issue[1] };

  const pullRequest = PULL_REQUEST.exec(text);
  if (pullRequest) {
    const number = Number(pullRequest[3]);
    return Number.isSafeInteger(number) ? { kind: 'pr', host: pullRequest[1], repository: pullRequest[2], number } : null;
  }

  const commit = COMMIT.exec(text);
  if (commit) {
    const repo = commit[1] ?? null;
    return repo === null || isSafeRepoKey(repo) ? { kind: 'commit', repo, sha: commit[2] } : null;
  }

  const conversation = CONVERSATION.exec(text);
  if (conversation) {
    return { kind: 'conversation', name: conversation[1], ...(conversation[2] === undefined ? {} : { messageId: conversation[2] }) };
  }
  return null;
}

/** The stored form of a citation. */
export function formatCitation(citation: Citation): string {
  switch (citation.kind) {
    case 'file': {
      const { sha, start, end, fingerprint } = citation;
      const path = citation.path.replace(/[\s%#]/gu, (character) => encodeURIComponent(character));
      if (start === undefined) return `repo:${path}@${sha}`;
      const lines = end === undefined || end === start ? `L${start}` : `L${start}-L${end}`;
      return `repo:${path}@${sha}#${lines}${fingerprint === undefined ? '' : `~${fingerprint}`}`;
    }
    case 'issue':
      return `issue:${citation.id}`;
    case 'pr':
      return `pr:${citation.host}/${citation.repository}#${citation.number}`;
    case 'commit':
      return citation.repo === null ? `commit:${citation.sha}` : `commit:${citation.repo}@${citation.sha}`;
    case 'url':
      return citation.url;
    case 'conversation':
      return `conversation:${citation.name}${citation.messageId === undefined ? '' : `#${citation.messageId}`}`;
  }
}

/** First 16 hex digits of the sha256 of the lines, each without a trailing CR, joined by LF. */
export function fingerprintLines(lines: readonly string[]): string {
  return createHash('sha256').update(lines.map((line) => line.replace(/\r$/, '')).join('\n')).digest('hex').slice(0, 16);
}

/** The lines of a file; a line break at the end of the file starts no further line. */
export function linesOf(text: string): string[] {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}
