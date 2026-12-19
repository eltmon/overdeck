/**
 * Default base and review repositories for the branch review view (PAN-6703).
 *
 * - `resolveDefaultBase` picks the ref a branch is reviewed against when it has
 *   no stack parent (PRD Decision D3): the configured PR target, then the branch
 *   `origin/HEAD` points at, then `main`, then `master`. For each name the
 *   remote-tracking ref wins over the local branch, because a pull request
 *   targets the remote branch.
 * - `configuredBaseFor` reads the configured name from `projects.yaml`.
 * - `listReviewRepos` lists the git repositories each project offers for review.
 *
 * Every git call is `execFile` with an argument array; nothing here is sync, so
 * the dashboard server can call it (NFR-1, NFR-2).
 */

import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import type { ReviewReposResponse } from '@overdeck/contracts'
import { gitEnvForFolder } from '../git/folder-git.js'
import { listProjectsAsync } from '../projects.js'
import { validateRefShape } from './compare.js'

/** Run git with an argument array in `cwd` and resolve with stdout. */
export async function runGit(cwd: string, args: string[], maxBuffer = 10 * 1024 * 1024): Promise<string> {
  const env = await gitEnvForFolder(cwd)
  return new Promise((resolvePromise, reject) => {
    execFile('git', args, { cwd, ...(env ? { env } : {}), encoding: 'utf-8', maxBuffer }, (error, stdout) => {
      if (error) reject(error)
      else resolvePromise(stdout)
    })
  })
}

/** `runGit`, with a failed command read as empty output. */
export async function gitOrEmpty(repoRoot: string, args: string[]): Promise<string> {
  try {
    return await runGit(repoRoot, args)
  } catch {
    return ''
  }
}

async function realpathOrNull(path: string): Promise<string | null> {
  try {
    return await realpath(path)
  } catch {
    return null
  }
}

function isInsidePath(parent: string, child: string): boolean {
  return child === parent || child.startsWith(`${parent}${sep}`)
}

/** The commit sha a full ref (`refs/heads/x`) names, or null when it names none. */
export async function commitShaOf(repoRoot: string, fullRef: string): Promise<string | null> {
  const sha = (await gitOrEmpty(repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${fullRef}^{commit}`])).trim()
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null
}

/** The default base of a repository (PRD Decision D3), or null when no candidate exists. */
export async function resolveDefaultBase(
  repoRoot: string,
  configured: string | null,
): Promise<{ ref: string; sha: string } | null> {
  const originHead = (await gitOrEmpty(repoRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])).trim()
  const originHeadName = originHead.startsWith('origin/') ? originHead.slice('origin/'.length) : ''

  const candidates: string[] = []
  for (const name of [configured, originHeadName, 'main', 'master']) {
    if (!name || candidates.includes(name)) continue
    if (!validateRefShape(name).ok) continue
    candidates.push(name)
  }

  for (const name of candidates) {
    const remoteSha = await commitShaOf(repoRoot, `refs/remotes/origin/${name}`)
    if (remoteSha) return { ref: `origin/${name}`, sha: remoteSha }
    const localSha = await commitShaOf(repoRoot, `refs/heads/${name}`)
    if (localSha) return { ref: name, sha: localSha }
  }
  return null
}

/**
 * The configured PR target name for a repository (PRD Decision D3's `cfg`).
 * An exact polyrepo member path reads its repo-level fields first; the project
 * root, or a path inside it or its workspaces dir, reads the workspace-level
 * fields only. A path no project owns returns null.
 */
export async function configuredBaseFor(repoRoot: string): Promise<string | null> {
  const real = await realpathOrNull(repoRoot)
  if (!real) return null
  const projects = await listProjectsAsync()

  for (const { config } of projects) {
    if (!config.path) continue
    const workspace = config.workspace
    for (const repo of workspace?.repos ?? []) {
      const memberPath = await realpathOrNull(resolve(config.path, repo.path))
      if (memberPath !== real) continue
      return repo.pr_target ?? workspace?.pr_target ?? repo.default_branch ?? workspace?.default_branch ?? null
    }
  }

  // The innermost containing root wins, so a project nested in another's tree reads its own config.
  let best: { length: number; value: string | null } | null = null
  for (const { config } of projects) {
    if (!config.path) continue
    const roots = [
      await realpathOrNull(config.path),
      await realpathOrNull(resolve(config.path, config.workspace?.workspaces_dir ?? 'workspaces')),
    ]
    for (const root of roots) {
      if (!root || !isInsidePath(root, real)) continue
      if (best && best.length >= root.length) continue
      best = { length: root.length, value: config.workspace?.pr_target ?? config.workspace?.default_branch ?? null }
    }
  }
  return best?.value ?? null
}

/**
 * Every registered project with its review repositories: one per polyrepo
 * member, or the project root named `.`. Paths are realpath'd; a path that does
 * not exist is left out.
 */
export async function listReviewRepos(): Promise<ReviewReposResponse> {
  const projects: ReviewReposResponse['projects'] = []
  for (const { key, config } of await listProjectsAsync()) {
    if (!config.path) continue
    const members = config.workspace?.repos ?? []
    const wanted = members.length > 0
      ? members.map((repo) => ({ name: repo.name, path: resolve(config.path, repo.path) }))
      : [{ name: '.', path: config.path }]
    const repos: ReviewReposResponse['projects'][number]['repos'] = []
    for (const repo of wanted) {
      const path = await realpathOrNull(repo.path)
      if (path) repos.push({ name: repo.name, path })
    }
    projects.push({ key, name: config.name || key, repos })
  }
  return { projects }
}
