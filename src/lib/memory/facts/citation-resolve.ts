/**
 * From what a person or an agent types after `--cite` to a stored citation (PAN-7923 WI-2).
 *
 * A reference that does not exist is refused with the reason. A tracker or GitHub that gives
 * no answer is not "does not exist": the citation is stored and a warning says so. An https
 * address is checked for its form only and never opened, because this runs with the
 * dashboard's rights and an agent chooses the address.
 *
 * Only `pan memory add|edit --cite` loads this module. The tracker, GitHub and conversation
 * modules load when a citation needs them.
 */
import { execFile } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { parsePullRequestRef, repoFromRemoteUrl, repoKeysEqual, type PullRequestRepo } from '@overdeck/contracts';
import { readRepoIdentity } from '../../code-links.js';
import { hostGitEnv } from '../../git/folder-git.js';
import { redactSensitiveText } from '../../secret-redaction.js';
import {
  citationProblem,
  fingerprintLines,
  formatCitation,
  linesOf,
  MAX_CITATIONS,
  MAX_CITED_LINES,
  parseCitation,
  type Citation,
} from './citations.js';
import type { MemoryFactScope } from './store.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/** What is asked outside of this checkout. A lookup throws when it finds nothing or gets no answer; `isNotFound` tells which. */
export interface CitationLookups {
  hasProjectForIssue(id: string): Promise<boolean>;
  readIssue(id: string): Promise<unknown>;
  readPullRequest(ref: PullRequestRepo & { number: number }): Promise<unknown>;
  hasConversation(name: string): Promise<boolean>;
  /** The message ids of a conversation; null when its transcript cannot be read. */
  readMessageIds(name: string): Promise<ReadonlySet<string> | null>;
}

export interface CitationContext {
  cwd: string;
  /** The project or workspace folder; null for the operator and machine stores. */
  checkoutRoot: string | null;
  scope: MemoryFactScope;
  lookups?: CitationLookups;
}

export type ResolvedCitation = { ok: true; citation: string; warning?: string } | { ok: false; reason: string };

const refuse = (reason: string): ResolvedCitation => ({ ok: false, reason });
const cannotRead = (input: string): ResolvedCitation => refuse(
  `cannot read the reference "${input}"; use a path, issue:, pr:, commit:, conversation: or https://`,
);

const defaultLookups: CitationLookups = {
  async hasProjectForIssue(id) {
    const { resolveProjectFromIssueSync } = await import('../../projects.js');
    return resolveProjectFromIssueSync(id) !== null;
  },
  async readIssue(id) {
    const [{ readLiveTrackerIssueState }, { withNetworkLane }] = await Promise.all([
      import('../../cloister/issue-closed.js'),
      import('../../network/network-call.js'),
    ]);
    return withNetworkLane('foreground', () => readLiveTrackerIssueState(id));
  },
  async readPullRequest({ host, repository, number }) {
    const [{ runGh }, { withNetworkLane }] = await Promise.all([
      import('../../github-quota/run-gh.js'),
      import('../../network/network-call.js'),
    ]);
    const repo = host === 'github.com' ? repository : `${host}/${repository}`;
    return withNetworkLane('foreground', () => (
      runGh(['pr', 'view', String(number), '--repo', repo, '--json', 'number'], { fallbackCaller: 'cli', timeout: 10_000 })
    ));
  },
  async hasConversation(name) {
    const { getConversationByName } = await import('../../overdeck/conversations.js');
    return getConversationByName(name) !== null;
  },
  async readMessageIds(name) {
    const [{ getConversationByName }, { readConversationRows }] = await Promise.all([
      import('../../overdeck/conversations.js'),
      import('../../conversations/conversation-rows.js'),
    ]);
    const conversation = getConversationByName(name);
    const rows = conversation ? await readConversationRows(conversation) : null;
    return rows && new Set(rows.messages.map((message) => message.id));
  },
};

/** Whether a tracker or GitHub said that the thing does not exist, as opposed to giving no answer. */
function isNotFound(error: unknown): boolean {
  for (let link = error, depth = 0; typeof link === 'object' && link !== null && depth < 6; depth += 1) {
    const { _tag, status, message, stderr, cause } = link as Record<string, unknown>;
    if (_tag === 'IssueNotFoundError' || status === 404) return true;
    // `gh`, and the App client, which has the status only in its message.
    if (/Could not resolve to|GitHub API GET \S+ failed: 404\b/.test(`${String(message)}\n${String(stderr)}`)) return true;
    link = cause;
  }
  return false;
}

function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return redactSensitiveText(text).split('\n').map((line) => line.trim()).find(Boolean) ?? 'no answer';
}

function stored(citation: Citation, notChecked?: string): ResolvedCitation {
  const text = formatCitation(citation);
  const problem = citationProblem(text);
  if (problem !== null) return refuse(problem);
  return {
    ok: true,
    citation: text,
    ...(notChecked === undefined ? {} : { warning: `Not checked: ${text} (${notChecked}); saved as given.` }),
  };
}

/** Store the citation unless `read` says that the thing does not exist. */
async function storedIfFound(citation: Citation, read: () => Promise<unknown>, missing: string): Promise<ResolvedCitation> {
  try {
    await read();
  } catch (error) {
    return isNotFound(error) ? refuse(missing) : stored(citation, firstLine(error));
  }
  return stored(citation);
}

/** Runs git in `dir`; null when it fails. Only `rev-parse`, `cat-file` and `remote get-url` run here, so no filter of the repository does. */
async function git(dir: string, args: readonly string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', dir, ...args], {
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      env: { ...(await hostGitEnv(dir) ?? process.env), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
    });
    return stdout;
  } catch {
    return null;
  }
}

async function fullCommit(dir: string, ref: string): Promise<string | null> {
  const sha = (await git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]))?.trim();
  return sha !== undefined && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

export type CommittedFile =
  | { ok: true; sha: string; lines: string[] }
  | { ok: false; missing: 'commit' }
  | { ok: false; missing: 'file'; sha: string };

/** The lines of the file at `real` (an existing real path) in commit `ref` of the repository that holds it. */
export async function readCommittedFile(real: string, ref: string): Promise<CommittedFile> {
  const top = (await git(dirname(real), ['rev-parse', '--show-toplevel']))?.trim();
  const sha = top ? await fullCommit(top, ref) : null;
  if (!top || sha === null) return { ok: false, missing: 'commit' };
  const path = relative(await realpath(top), real).split(sep).join('/');
  const text = await git(top, ['cat-file', 'blob', `${sha}:${path}`]);
  return text === null ? { ok: false, missing: 'file', sha } : { ok: true, sha, lines: linesOf(text) };
}

/** `path` relative to `root` with `/`, or null when it is outside. Text only: never touches the disk. */
function relativeInside(root: string, path: string): string | null {
  const rel = relative(root, path);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel.split(sep).join('/');
}

interface FileInput { path: string; start?: number; end?: number; commit?: string }

const STORED_FILE = /^repo:([^\s#]+)@([0-9a-f]{7,40})(?:#L(\d+)(?:-L(\d+))?(?:~[0-9a-f]*)?)?$/i;
const SHORT_FILE = /^(.+?)(?::(\d+)(?:-(\d+))?)?$/;

function parseFileInput(input: string): FileInput | null {
  const full = STORED_FILE.exec(input);
  const match = full ?? SHORT_FILE.exec(input);
  if (!match) return null;
  let path = match[1];
  if (full) {
    try {
      path = decodeURIComponent(path);
    } catch {
      return null;
    }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(path)) {
    return null; // another kind, or an address that is not https
  }
  if (path.includes('\0')) return null;
  const [first, last] = full ? [match[3], match[4]] : [match[2], match[3]];
  const lines = first === undefined ? {} : { start: Number(first), end: Number(last ?? first) };
  if (lines.start !== undefined && lines.end < lines.start) return null;
  return { path, ...lines, ...(full ? { commit: match[2].toLowerCase() } : {}) };
}

/**
 * The folder that a typed path is relative to and that git runs in: the current folder, or the checkout
 * root when the fact belongs to another project (`--project`).
 */
async function workFolder({ cwd, checkoutRoot }: CitationContext): Promise<string> {
  const here = await realpath(cwd).catch(() => resolve(cwd));
  if (checkoutRoot === null) return here;
  const root = await realpath(checkoutRoot).catch(() => resolve(checkoutRoot));
  return relativeInside(root, here) === null ? root : here;
}

async function resolveFile(input: string, ctx: CitationContext): Promise<ResolvedCitation> {
  const file = parseFileInput(input);
  if (file === null) return cannotRead(input);
  if (ctx.scope !== 'project' || ctx.checkoutRoot === null) {
    return refuse('a file can be cited only in a project fact; cite its https address instead');
  }
  const { start, end } = file;
  if (start !== undefined && end !== undefined && end - start >= MAX_CITED_LINES) {
    return refuse(`a citation can have at most ${MAX_CITED_LINES} lines`);
  }

  const root = await realpath(ctx.checkoutRoot).catch(() => resolve(ctx.checkoutRoot as string));
  // The path in the stored form is relative to the checkout root.
  const wanted = resolve(file.commit === undefined ? ctx.cwd : root, file.path);
  const lexical = relativeInside(root, wanted) ?? relativeInside(resolve(ctx.checkoutRoot), wanted);
  if (lexical === null) return refuse(`${file.path} is outside of this project; cite an https address instead`);

  // A link that leads outside gives the same answer as a missing file, so nobody learns which files exist elsewhere.
  const real = await realpath(resolve(root, lexical)).catch(() => null);
  const path = real === null ? null : relativeInside(root, real);
  if (real === null || path === null || !(await stat(real).then((entry) => entry.isFile(), () => false))) {
    return refuse(`no file ${lexical || '.'} in this checkout`);
  }

  const committed = await readCommittedFile(real, file.commit ?? 'HEAD');
  if (!committed.ok) {
    if (committed.missing === 'file') return refuse(`${path} is not in commit ${committed.sha.slice(0, 7)}`);
    return refuse(file.commit === undefined
      ? `${path} is in no commit; commit the file first, then cite it`
      : `commit ${file.commit.slice(0, 7)} is not in this repository`);
  }
  const { sha, lines: committedLines } = committed;
  if (start === undefined || end === undefined) return stored({ kind: 'file', path, sha });

  // The author saw the file on disk, unless the reference names a commit.
  const seenLines = file.commit === undefined ? linesOf(await readFile(real, 'utf8')) : committedLines;
  const missing = start < 1 ? start : end > seenLines.length ? Math.max(start, seenLines.length + 1) : null;
  if (missing !== null) {
    return refuse(`${path} has ${seenLines.length} ${seenLines.length === 1 ? 'line' : 'lines'}; line ${missing} does not exist`);
  }
  const fingerprint = fingerprintLines(committedLines.slice(start - 1, end));
  if (fingerprint !== fingerprintLines(seenLines.slice(start - 1, end))) {
    const lines = start === end ? `line ${start} differs` : `lines ${start}-${end} differ`;
    return refuse(`${path} ${lines} from commit ${sha.slice(0, 7)}; commit the file first, then cite it`);
  }
  return stored({ kind: 'file', path, sha, start, end, fingerprint });
}

async function resolveIssue(input: string, lookups: CitationLookups): Promise<ResolvedCitation> {
  const citation = parseCitation(`issue:${input.slice('issue:'.length).toUpperCase()}`);
  if (citation?.kind !== 'issue') return cannotRead(input);
  if (!(await lookups.hasProjectForIssue(citation.id))) return refuse(`no project here has issues named ${citation.id}`);
  return storedIfFound(citation, () => lookups.readIssue(citation.id), `issue ${citation.id} does not exist`);
}

async function resolvePullRequest(input: string, ctx: CitationContext, lookups: CitationLookups): Promise<ResolvedCitation> {
  const origin = repoFromRemoteUrl(await git(ctx.cwd, ['remote', 'get-url', 'origin']));
  const full = parseCitation(input);
  let ref: (PullRequestRepo & { number: number }) | null;
  if (full?.kind === 'pr') {
    const forge = repoFromRemoteUrl(`https://${full.host}/${full.repository}`)?.forge ?? 'github';
    ref = { host: full.host, repository: full.repository, number: full.number, forge };
  } else {
    const text = input.slice('pr:'.length);
    ref = parsePullRequestRef(/^\d+$/.test(text) ? `#${text}` : text, origin);
  }
  if (ref === null) return cannotRead(input);
  const { host, repository, number, forge } = ref;
  const citation: Citation = { kind: 'pr', host, repository, number };
  if (forge === 'gitlab') return stored(citation, 'Overdeck cannot look up GitLab merge requests here');
  // `gh` would send a request to any host that the reference names, and an agent chooses the reference.
  if (host !== 'github.com' && host !== origin?.host) return stored(citation, `Overdeck does not ask ${host}`);
  return storedIfFound(
    citation,
    () => lookups.readPullRequest({ host, repository, number, forge }),
    `pull request #${number} does not exist in ${repository}`,
  );
}

async function resolveCommit(input: string, ctx: CitationContext): Promise<ResolvedCitation> {
  const match = /^commit:(?:([^\s@]+)@)?([0-9a-f]{7,40})$/i.exec(input);
  if (!match) return cannotRead(input);
  const sha = await fullCommit(ctx.cwd, match[2].toLowerCase());
  const repo = sha === null ? null : (await readRepoIdentity(ctx.cwd))?.repo ?? null;
  // A commit of another repository cannot be checked here.
  if (sha === null || (match[1] !== undefined && (repo === null || !repoKeysEqual(match[1], repo)))) {
    return refuse(`commit ${match[2].slice(0, 7)} is not in this repository`);
  }
  return stored({ kind: 'commit', repo, sha });
}

async function resolveConversation(input: string, lookups: CitationLookups): Promise<ResolvedCitation> {
  const citation = parseCitation(input);
  if (citation?.kind !== 'conversation') return cannotRead(input);
  const { name, messageId } = citation;
  if (!(await lookups.hasConversation(name))) return refuse(`no conversation "${name}"`);
  if (messageId === undefined) return stored(citation);
  let ids: ReadonlySet<string> | null;
  try {
    ids = await lookups.readMessageIds(name);
  } catch (error) {
    return stored(citation, firstLine(error));
  }
  if (ids === null) return stored(citation, 'its transcript cannot be read');
  return ids.has(messageId) ? stored(citation) : refuse(`no message "${messageId}" in conversation "${name}"`);
}

/** Read one reference, check that it exists, and return its stored form. */
export async function resolveCitation(input: string, context: CitationContext): Promise<ResolvedCitation> {
  const ctx = { ...context, cwd: await workFolder(context) };
  const lookups = ctx.lookups ?? defaultLookups;
  const text = input.trim();
  if (/^https:/i.test(text)) {
    const problem = citationProblem(text);
    return problem === null ? stored({ kind: 'url', url: text }) : refuse(problem);
  }
  if (text.startsWith('issue:')) return resolveIssue(text, lookups);
  if (text.startsWith('pr:')) return resolvePullRequest(text, ctx, lookups);
  if (text.startsWith('commit:')) return resolveCommit(text, ctx);
  if (text.startsWith('conversation:')) return resolveConversation(text, lookups);
  return resolveFile(text, ctx);
}

/** Resolve every reference in order, without duplicates; the first refusal ends it. */
export async function resolveCitations(
  inputs: readonly string[],
  ctx: CitationContext,
): Promise<{ ok: true; citations: string[]; warnings: string[] } | { ok: false; reason: string }> {
  if (inputs.length > MAX_CITATIONS) return { ok: false, reason: `a fact can have at most ${MAX_CITATIONS} citations` };
  const citations = new Set<string>();
  const warnings = new Set<string>();
  for (const input of inputs) {
    const result = await resolveCitation(input, ctx);
    if (!result.ok) return result;
    citations.add(result.citation);
    if (result.warning !== undefined) warnings.add(result.warning);
  }
  return { ok: true, citations: [...citations], warnings: [...warnings] };
}
