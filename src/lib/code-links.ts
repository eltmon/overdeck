/**
 * Portable code links for local files and folders (PAN-6657).
 *
 * `codeLinkForPath` turns an absolute path into a portable link
 * (`<base>/open#repo=…&path=…`, PAN-6707) that names the repository by its origin repo
 * key and the path relative to the git top level, so the link opens in each
 * viewer's own checkout. Shared by `pan open --link` and the explorer's
 * `pan.explorerCodeLink` RPC. Purely local: git and the file system only.
 *
 * Git runs through promisified `execFile` with a 5 s timeout and no prompts;
 * never `execSync`, because the dashboard server reaches this module.
 */
import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { dirname, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { codeLinkUrl, repoKeyFromRemoteUrl } from '@overdeck/contracts';

import { hostGitEnv } from './git/folder-git.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 5_000;

export type CodeLinkWarning = 'untracked' | 'unpushed';
export type CodeLinkFailure = 'not-found' | 'not-a-repo' | 'no-origin' | 'origin-not-linkable';
export type CodeLinkResult =
  | {
      ok: true;
      url: string;
      repo: string;
      path: string;
      ref?: string;
      kind: 'file' | 'dir';
      warnings: CodeLinkWarning[];
    }
  | { ok: false; reason: CodeLinkFailure };

/** Runs git in `dir`; resolves stdout, or null when git fails or times out. */
async function git(dir: string, args: readonly string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', dir, ...args], {
      timeout: GIT_TIMEOUT_MS,
      env: { ...(await hostGitEnv(dir) ?? process.env), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    });
    return stdout;
  } catch {
    return null;
  }
}

type IdentityStep =
  | { ok: true; top: string; repo: string }
  | { ok: false; reason: 'not-a-repo' | 'no-origin' | 'origin-not-linkable' };

async function identityStep(dir: string): Promise<IdentityStep> {
  const topOut = (await git(dir, ['rev-parse', '--show-toplevel']))?.trim();
  if (!topOut) return { ok: false, reason: 'not-a-repo' };
  let top: string;
  try {
    top = await realpath(topOut);
  } catch {
    return { ok: false, reason: 'not-a-repo' };
  }
  const origin = (await git(top, ['remote', 'get-url', 'origin']))?.trim();
  if (!origin) return { ok: false, reason: 'no-origin' };
  const repo = repoKeyFromRemoteUrl(origin);
  if (repo === null) return { ok: false, reason: 'origin-not-linkable' };
  return { ok: true, top, repo };
}

/** The git top level (real path) and origin repo key of the repository holding `dir`; null when either is missing. */
export async function readRepoIdentity(dir: string): Promise<{ top: string; repo: string } | null> {
  const step = await identityStep(dir);
  return step.ok ? { top: step.top, repo: step.repo } : null;
}

/** The portable link for a local file or folder, with warnings when other checkouts may not see the same thing. */
export async function codeLinkForPath(
  absPath: string,
  position?: { line?: number; column?: number },
): Promise<CodeLinkResult> {
  let real: string;
  let kind: 'file' | 'dir';
  try {
    real = await realpath(absPath);
    kind = (await stat(real)).isDirectory() ? 'dir' : 'file';
  } catch {
    return { ok: false, reason: 'not-found' };
  }

  const identity = await identityStep(kind === 'dir' ? real : dirname(real));
  if (!identity.ok) return { ok: false, reason: identity.reason };
  const { top, repo } = identity;

  const path = relative(top, real).split(sep).join('/');
  const ref = (await git(top, ['rev-parse', '--verify', '--quiet', 'HEAD']))?.trim() || undefined;

  const warnings: CodeLinkWarning[] = [];
  if (kind === 'file' && (await git(top, ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', path])) === null) {
    warnings.push('untracked');
  }
  if (ref !== undefined) {
    const remoteBranches = await git(top, ['branch', '-r', '--contains', ref]);
    if (remoteBranches !== null && remoteBranches.trim() === '') warnings.push('unpushed');
  }

  const url = codeLinkUrl({
    repo,
    path,
    ...(position?.line !== undefined ? { line: position.line } : {}),
    ...(position?.column !== undefined ? { column: position.column } : {}),
    ...(ref !== undefined ? { ref } : {}),
  });
  return { ok: true, url, repo, path, ...(ref !== undefined ? { ref } : {}), kind, warnings };
}

/** Why no link could be built. Never prints the origin URL, which may hold credentials. */
export function codeLinkFailureMessage(reason: CodeLinkFailure, displayPath: string): string {
  switch (reason) {
    case 'not-found':
      return `Not found: ${displayPath}`;
    case 'not-a-repo':
      return `${displayPath} isn't in a git repository, so it has no portable link`;
    case 'no-origin':
      return `${displayPath} is in a repository with no origin remote, so it has no portable link`;
    case 'origin-not-linkable':
      return `${displayPath} is in a repository whose origin isn't a hosted repository Overdeck can link to`;
  }
}

/** The warning line for a link other checkouts may not open the same way. */
export function codeLinkWarningMessage(warning: CodeLinkWarning, result: { path: string; ref?: string }): string {
  if (warning === 'untracked') {
    return `warning: ${result.path} isn't committed, so the link opens only where the file exists`;
  }
  return `warning: commit ${(result.ref ?? '').slice(0, 7)} isn't on any remote branch, so other checkouts may not have it`;
}
