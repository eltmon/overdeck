/**
 * Per-commit metadata for the dashboard codebase timelapse (PAN-6669 WI-4):
 * the issue and PR number a squash-merge subject names, and who made the
 * commit (the `Overdeck-Conversation` / `Overdeck-Agent` attribution of
 * project-changes.ts). It reads the same first-parent chain as
 * `readGitEvents` from `@overdeck/timelapse/node`, with the same clock
 * (`%ct`, committer time in epoch seconds), so its shas match the events.
 *
 * Async `execFile` with argument arrays only: the dashboard server calls this.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { hostGitEnv } from '../git/folder-git.js';
import { attributeCommit, type CommitAttribution } from '../overdeck/project-changes.js';
import { RALLY_ID } from '../issue-id-pattern.js';

const execFileAsync = promisify(execFile);

// Copied from src/lib/cloister/factory-release-git.ts (release tooling, not imported):
// merged PRs on main are squash commits titled `PAN-<n>: <title> (#<pr>)`.
const ISSUE_PATTERN = new RegExp(`^(${RALLY_ID}(?=:)|[A-Z]+-\\d+)[:\\s]`);
const PR_PATTERN = /\(#(\d+)\)\s*$/;

const RECORD_SEPARATOR = '\x1e';
const FIELD_SEPARATOR = '\x1f';
const VALUE_SEPARATOR = '\x1d';

const LOG_FORMAT = [
  '%H', '%ct', '%s',
  '%(trailers:key=Overdeck-Conversation,valueonly,separator=%x1d)',
  '%(trailers:key=Overdeck-Agent,valueonly,separator=%x1d)',
  '%B',
].join('%x1f') + '%x1e';

export interface CommitMeta {
  sha: string;
  /** Committer time, epoch seconds (the clock `readGitEvents` uses). */
  t: number;
  subject: string;
  body: string;
  attribution: CommitAttribution;
  /** The subject's leading issue id (`PAN-12: …`), upper-cased. */
  subjectIssue: string | null;
  /** The subject's trailing `(#<pr>)`. */
  prNumber: number | null;
}

/** Variables that would point git at another repository than `repo`. */
const REPO_OVERRIDE_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'];

function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of REPO_OVERRIDE_VARS) delete env[name];
  return env;
}

function trailerValues(raw: string): string[] {
  return raw.split(VALUE_SEPARATOR).map((v) => v.trim()).filter((v) => v !== '');
}

/** Parses one `--format` record of {@link LOG_FORMAT}. */
function parseCommitMetaRecord(record: string): CommitMeta | null {
  const trimmed = record.replace(/^\n/, '');
  if (trimmed.trim() === '') return null;
  const [sha = '', ct = '', subject = '', conversations = '', agents = '', ...bodyParts] = trimmed.split(FIELD_SEPARATOR);
  const t = Number(ct);
  if (!/^[0-9a-f]{40,64}$/.test(sha) || !Number.isFinite(t)) return null;
  const body = bodyParts.join(FIELD_SEPARATOR);
  const pr = PR_PATTERN.exec(subject)?.[1];
  return {
    sha,
    t,
    subject,
    body,
    attribution: attributeCommit({
      conversationTrailers: trailerValues(conversations),
      agentTrailers: trailerValues(agents),
      body,
    }),
    subjectIssue: ISSUE_PATTERN.exec(subject)?.[1]?.toUpperCase() ?? null,
    prNumber: pr === undefined ? null : Number(pr),
  };
}

/**
 * First-parent commits of `ref` (only those after `from` when it is set),
 * keyed by sha. Rejects with git's error when `ref` or `from` does not resolve.
 */
export async function readCommitMeta(input: { repo: string; ref: string; from?: string }): Promise<Map<string, CommitMeta>> {
  const range = input.from === undefined ? input.ref : `${input.from}..${input.ref}`;
  const { stdout } = await execFileAsync(
    'git',
    ['-C', input.repo, '-c', 'log.showSignature=false', 'log', '--first-parent', '--no-color', `--format=${LOG_FORMAT}`, '--end-of-options', range, '--'],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: await hostGitEnv(input.repo) ?? gitEnv() },
  );
  const commits = new Map<string, CommitMeta>();
  for (const record of stdout.split(RECORD_SEPARATOR)) {
    const meta = parseCommitMetaRecord(record);
    if (meta) commits.set(meta.sha, meta);
  }
  return commits;
}
