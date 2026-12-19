/**
 * `pan review-branch <repo> <head>` (PAN-6703): a PR-shaped review of a local
 * branch, without a pull request. Resolves the repository and the refs,
 * picks the base (the stack parent, else the PR target branch), counts the
 * changed files, prints the branch review URL and opens it in the browser.
 *
 * It runs the same library functions as the dashboard routes in-process
 * (PRD Decision D9), so it needs no dashboard credential and an isolated agent
 * can run it. Failing to open a browser is a warning, not an error.
 */
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { branchReviewPath, type ReviewReposResponse } from '@overdeck/contracts'
import { exitCli } from '../exit.js'
import {
  compareRefs,
  parseCompareMode,
  resolveAllowedDiffRoots,
  resolveCommit,
  resolveCompareRepo,
  validateRefShape,
  type AllowedDiffRoots,
} from '../../lib/diffs/compare.js'
import { configuredBaseFor, listReviewRepos } from '../../lib/diffs/review-base.js'
import { reviewBaseFor } from '../../lib/diffs/branch-review.js'

export interface ReviewBranchOptions {
  base?: string
  mode?: string
  /** False with `--no-open`. */
  open?: boolean
  json?: boolean
}

export interface ReviewBranchDeps {
  cwd: () => string
  listProjects: () => Promise<ReviewReposResponse>
  allowedRoots: () => Promise<AllowedDiffRoots>
  configuredBaseFor: (repoRoot: string) => Promise<string | null>
  dashboardUrl: () => Promise<string>
  openBrowser: (url: string) => Promise<void>
  log: (line: string) => void
  error: (line: string) => void
  exit: (code: number) => Promise<never>
}

async function openUrlInBrowser(url: string): Promise<void> {
  const [{ Effect }, { openBrowser }, { layer: nodeServicesLayer }] = await Promise.all([
    import('effect'),
    import('../../lib/browser.js'),
    import('@effect/platform-node/NodeServices'),
  ])
  await Effect.runPromise(openBrowser(url).pipe(Effect.provide(nodeServicesLayer)))
}

const defaultDeps: ReviewBranchDeps = {
  cwd: () => process.cwd(),
  listProjects: listReviewRepos,
  allowedRoots: resolveAllowedDiffRoots,
  configuredBaseFor,
  dashboardUrl: async () => (await import('../../lib/config.js')).getDashboardApiUrl(),
  openBrowser: openUrlInBrowser,
  log: (line) => console.log(line),
  error: (line) => console.error(line),
  exit: (code) => exitCli(code),
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** A path (relative to cwd), a project key with one review repo, or `<key>/<repo>`; a string is the error to print. */
async function resolveRepoArgument(arg: string, deps: ReviewBranchDeps): Promise<{ path: string } | { error: string }> {
  const candidate = resolve(deps.cwd(), arg)
  if (await pathExists(candidate)) return { path: candidate }

  const { projects } = await deps.listProjects()
  const project = projects.find((entry) => entry.key === arg)
  if (project && project.repos.length === 1) return { path: project.repos[0].path }
  if (project && project.repos.length > 1) {
    return { error: `Project ${arg} has several repos: ${project.repos.map((repo) => repo.name).join(', ')}. Pass ${arg}/<repo>.` }
  }

  const slash = arg.indexOf('/')
  if (slash > 0) {
    const owner = projects.find((entry) => entry.key === arg.slice(0, slash))
    const member = owner?.repos.find((repo) => repo.name === arg.slice(slash + 1))
    if (member) return { path: member.path }
  }
  return { error: `Not a repository path or project: ${arg}` }
}

export async function runReviewBranch(
  repoArg: string,
  head: string,
  options: ReviewBranchOptions,
  deps: ReviewBranchDeps = defaultDeps,
): Promise<void> {
  const repoArgument = await resolveRepoArgument(repoArg, deps)
  if ('error' in repoArgument) {
    deps.error(repoArgument.error)
    return deps.exit(1)
  }

  const repo = await resolveCompareRepo(repoArgument.path, await deps.allowedRoots())
  if (!repo.ok) {
    deps.error(repo.failure.error)
    return deps.exit(1)
  }
  const repoRoot = repo.value

  const mode = parseCompareMode(options.mode ?? 'three-dot')
  if (!mode.ok) {
    deps.error(mode.failure.error)
    return deps.exit(1)
  }

  const headShape = validateRefShape(head)
  if (!headShape.ok) {
    deps.error(headShape.failure.error)
    return deps.exit(1)
  }
  const headSha = await resolveCommit(repoRoot, head)
  if (!headSha.ok) {
    deps.error(headSha.failure.error)
    return deps.exit(1)
  }

  let base: string
  let stackedOn: string | null = null
  if (options.base !== undefined) {
    const baseShape = validateRefShape(options.base)
    if (!baseShape.ok) {
      deps.error(baseShape.failure.error)
      return deps.exit(1)
    }
    base = options.base
  } else {
    const picked = await reviewBaseFor(repoRoot, head, await deps.configuredBaseFor(repoRoot))
    if (!picked) {
      deps.error(`No base branch found in ${repoRoot}; pass --base <ref>.`)
      return deps.exit(1)
    }
    base = picked.ref
    stackedOn = picked.stackedOn
  }
  const baseSha = await resolveCommit(repoRoot, base)
  if (!baseSha.ok) {
    deps.error(baseSha.failure.error)
    return deps.exit(1)
  }

  const compared = await compareRefs({
    repoRoot,
    base: { ref: base, sha: baseSha.value },
    head: { ref: head, sha: headSha.value },
    mode: mode.value,
  })
  if (!compared.ok) {
    deps.error(compared.failure.error)
    return deps.exit(1)
  }
  const files = compared.value.files.length

  const url = `${(await deps.dashboardUrl()).replace(/\/+$/, '')}${branchReviewPath({ repo: repoRoot, base, head, mode: mode.value })}`

  if (options.json) {
    deps.log(JSON.stringify({ url, repoRoot, base, head, mode: mode.value, files, stackedOn }))
  } else {
    deps.log(`${head} vs ${base} (${mode.value}): ${files} ${files === 1 ? 'file' : 'files'} changed`)
    if (stackedOn) deps.log(`stacked on ${stackedOn}`)
    deps.log(url)
  }

  if (options.open === false) return
  try {
    await deps.openBrowser(url)
  } catch (error) {
    deps.error(`Could not open a browser: ${error instanceof Error ? error.message : String(error)}. Open the URL above.`)
  }
}

export async function reviewBranchCommand(repo: string, head: string, options: ReviewBranchOptions): Promise<void> {
  await runReviewBranch(repo, head, options)
}
