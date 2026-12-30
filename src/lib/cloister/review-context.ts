/**
 * Review Context Manifest Builder (PAN-1059)
 *
 * Builds a shared `.pan/review/<runId>/context.json` before spawning
 * any sub-reviewers. All four convoy agents read this file instead of
 * independently running `git diff` and reading every changed file,
 * eliminating ~4× redundant I/O and the token cost that goes with it.
 */

import { exec } from 'child_process';
import { existsSync } from 'fs';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { promisify } from 'util';
import { Effect } from 'effect';
import { PAN_DIRNAME } from '../pan-dir/types.js';
import { findPlanSync, readPlan } from '../xbrief/io.js';
import { externalReviewPlanPath } from '../xbrief/external-review-plan.js';
import { scanStubUi, type StubUiFinding } from './lint-stub-ui.js';
import type { ListBranchPullRequests } from '../github-pr-lookup.js';
import { resolveProjectReposForIssue } from '../project-repos.js';
import { issueStaysLocal, targetRefOf } from '../projects/stays-local.js';
import { resolveGitHubPullRequestRepo } from '../tracker-utils.js';
import { formatAuthorReplies, readAuthorReplies, type AuthorReplies } from './author-replies.js';
import { fetchCodeRabbitFindings, resolveOwnerRepo, type CodeRabbitFinding } from './coderabbit-ingestion.js';
import { SAST_LATEST_RELATIVE_PATH, sastFindingsForReview, type ReviewSemgrepFindings, type SastLatestRecord } from './sast-gate.js';
import { findXBriefByIssueSync } from '../xbrief/lifecycle-io.js';
import { getDevrootPath } from '../config.js';
import { resolveTrustedWorkspaceRepoRoots } from '../git/trusted-git-env.js';
import { truncateWellFormed } from '../well-formed-text.js';

const execAsync = promisify(exec);

export const REVIEW_LARGE_CHANGESET_FILES = 25;
export const REVIEW_LARGE_CHANGESET_LINES = 1500;

// The manifest no longer embeds raw diff text (PAN-1125).
// Reviewers receive a concise inline summary in their spawn prompt and read
// individual files on demand. The manifest carries metadata only: stat,
// changedFiles, acceptanceCriteria, and policyNotes.

const RISK_HIGH = 5;
const RISK_MED  = 3;
const RISK_LOW  = 1;

// Patterns that raise a file's risk score
const HIGH_RISK_PATTERNS = [
  /auth/i, /password/i, /token/i, /secret/i, /crypt/i,
  /permission/i, /privilege/i, /admin/i, /acl/i, /rbac/i,
  /payment/i, /billing/i, /stripe/i,
  /sql/i, /query/i, /inject/i,
  /exec\b/i, /spawn/i, /shell/i, /eval\b/i,
];

const MED_RISK_PATTERNS = [
  /config/i, /env/i, /setting/i, /migration/i,
  /middleware/i, /route/i, /api/i,
];

const LOW_RISK_PATTERNS = [
  /test/i, /spec/i, /mock/i, /fixture/i, /stub/i,
  /\.md$/, /\.txt$/, /\.json$/, /README/i,
];

export interface ChangedFile {
  path: string;
  status: 'M' | 'A' | 'D' | 'R' | 'C' | 'U';
  additions: number;
  deletions: number;
  riskScore: number;
}

export interface ReviewItemTrace {
  itemId: string;
  title: string;
  traces: string[];
}

/** Per-repo git context for polyrepo workspaces (PAN-2948). Additive — absent
 * or single-entry for monorepo workspaces, so existing consumers are untouched. */
export interface ReviewRepoContext {
  repoKey: string;
  branch: string;
  headSha: string;
  diffBase: string;
  fileCount: number;
}

export interface ReviewContextManifest {
  runId: string;
  issueId: string;
  generatedAt: string;
  branch: string;
  headSha: string;
  /** Present when the workspace is polyrepo: one entry per sub-repo reviewed. */
  repos?: ReviewRepoContext[];
  diff: {
    stat: string;
    truncated: boolean;
  };
  changedFiles: ChangedFile[];
  largeChangeset: {
    fileCount: number;
    changedLines: number;
    isLarge: boolean;
  };
  acceptanceCriteria: string[];
  nonGoals: string[];
  traces: ReviewItemTrace[];
  policyNotes: string[];
  stubUiFindings: StubUiFinding[];
  codeRabbitFindings: CodeRabbitFinding[];
  /** The author's replies to the last verdict, filtered and quoted (PAN-7298); null in a first round. */
  authorReplies?: AuthorReplies | null;
  /** PAN-4590: the `sast` gate's findings and new suppressions for these heads. */
  semgrepFindings: ReviewSemgrepFindings;
  manifestPath: string;
}

function riskScore(filePath: string): number {
  if (LOW_RISK_PATTERNS.some(p => p.test(filePath))) return RISK_LOW;
  if (HIGH_RISK_PATTERNS.some(p => p.test(filePath))) return RISK_HIGH;
  if (MED_RISK_PATTERNS.some(p => p.test(filePath))) return RISK_MED;
  return 2; // default: between low and medium
}

/** PAN-6772: `env` is the repository's trusted git environment (`trustedGitEnv`), when the caller has one. */
function gitOpts(cwd: string, env: NodeJS.ProcessEnv | undefined, maxBuffer?: number) {
  return { cwd, encoding: 'utf-8' as const, ...(maxBuffer ? { maxBuffer } : {}), ...(env ? { env } : {}) };
}

async function getHeadSha(cwd: string, env?: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execAsync('git rev-parse HEAD', gitOpts(cwd, env));
    return stdout.trim();
  } catch {
    return 'unknown';
  }
}

async function getCurrentBranch(cwd: string, env?: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execAsync('git branch --show-current', gitOpts(cwd, env));
    return stdout.trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

/** The commit the branch left its target at. `targetRef`: PAN-8021: the ref to compare with (`targetRefOf`); what origin has by default. */
export async function getDiffBase(cwd: string, targetBranch = 'main', env?: NodeJS.ProcessEnv, targetRef = `origin/${targetBranch}`): Promise<string> {
  try {
    const { stdout } = await execAsync(`git merge-base ${targetRef} HEAD`, gitOpts(cwd, env));
    return stdout.trim();
  } catch {
    try {
      const { stdout } = await execAsync(`git merge-base ${targetBranch} HEAD`, gitOpts(cwd, env));
      return stdout.trim();
    } catch {
      return targetBranch;
    }
  }
}

export async function getChangedFiles(cwd: string, base: string, pathPrefix = '', env?: NodeJS.ProcessEnv): Promise<ChangedFile[]> {
  // --name-status gives us the status letter + path
  let nameStatus = '';
  try {
    const { stdout } = await execAsync(
      `git diff --name-status "${base}"...HEAD`,
      gitOpts(cwd, env, 4 * 1024 * 1024),
    );
    nameStatus = stdout;
  } catch {
    return [];
  }

  // --numstat gives us additions + deletions per file
  const numstatMap = new Map<string, { additions: number; deletions: number }>();
  try {
    const { stdout } = await execAsync(
      `git diff --numstat "${base}"...HEAD`,
      gitOpts(cwd, env, 4 * 1024 * 1024),
    );
    for (const line of stdout.split('\n')) {
      const parts = line.split('\t');
      if (parts.length >= 3) {
        const additions = parseInt(parts[0], 10) || 0;
        const deletions = parseInt(parts[1], 10) || 0;
        // Binary files show '-'; treat as 0
        numstatMap.set(parts[2], { additions, deletions });
      }
    }
  } catch {
    // numstat failure is non-fatal; additions/deletions default to 0
  }

  const files: ChangedFile[] = [];
  for (const line of nameStatus.split('\n')) {
    if (!line.trim()) continue;
    const [statusChar, ...pathParts] = line.split('\t');
    const path = pathParts[pathParts.length - 1] ?? '';
    if (!path) continue;

    const statusLetter = (statusChar?.[0] ?? 'M') as ChangedFile['status'];
    const counts = numstatMap.get(path) ?? { additions: 0, deletions: 0 };
    const prefixedPath = `${pathPrefix}${path}`;

    files.push({
      path: prefixedPath,
      status: statusLetter,
      additions: counts.additions,
      deletions: counts.deletions,
      riskScore: riskScore(prefixedPath),
    });
  }

  // Sort descending by risk score so reviewers see hotspots first
  return files.sort((a, b) => b.riskScore - a.riskScore);
}

export async function getDiffStat(cwd: string, base: string, env?: NodeJS.ProcessEnv): Promise<{ stat: string; truncated: boolean }> {
  let stat = '';

  try {
    const { stdout } = await execAsync(
      `git diff --stat "${base}"...HEAD`,
      gitOpts(cwd, env, 4 * 1024 * 1024),
    );
    stat = stdout.trim() || 'No changes';
  } catch {
    stat = 'Unable to compute diff stat';
  }

  // We no longer embed raw diff text in the manifest (PAN-1125).
  // Reviewers read individual files via Read/Grep as needed.
  return { stat, truncated: true };
}

interface PlanReviewRequirements {
  acceptanceCriteria: string[];
  nonGoals: string[];
  traces: ReviewItemTrace[];
}

async function extractPlanReviewRequirements(workspace: string, issueId: string): Promise<PlanReviewRequirements> {
  // Try workspace-local spec first
  const planPath = externalReviewPlanPath(issueId, workspace) ?? findPlanSync(workspace);
  if (planPath) {
    try {
      const doc = await Effect.runPromise(readPlan(planPath));
      return {
        acceptanceCriteria: flattenAC(doc),
        nonGoals: flattenNonGoals(doc),
        traces: flattenTraces(doc),
      };
    } catch {
      // Fall through to lifecycle lookup
    }
  }

  // Try project-root lifecycle directories
  try {
    const projectRoot = getDevrootPath();
    if (!projectRoot) return { acceptanceCriteria: [], nonGoals: [], traces: [] };
    const found = findXBriefByIssueSync(projectRoot, issueId);
    if (found) {
      return {
        acceptanceCriteria: flattenAC(found.document),
        nonGoals: flattenNonGoals(found.document),
        traces: flattenTraces(found.document),
      };
    }
  } catch {
    // Non-fatal
  }

  return { acceptanceCriteria: [], nonGoals: [], traces: [] };
}

interface PanItem {
  id?: string;
  title?: string;
  acceptanceCriteria?: string[];
  items?: Array<{ title?: string; description?: string }>;
  subItems?: Array<{ title?: string; description?: string }>;
  metadata?: Record<string, unknown>;
}

function flattenAC(doc: { plan?: { items?: PanItem[] } }): string[] {
  const acs: string[] = [];
  for (const item of doc?.plan?.items ?? []) {
    // Planning agent writes acceptanceCriteria directly on items
    if (Array.isArray(item.acceptanceCriteria)) {
      acs.push(...item.acceptanceCriteria);
    }
    // xBRIEF v0.6+ nests ACs under items; v0.5 used subItems
    for (const sub of item.items ?? item.subItems ?? []) {
      const text = sub.title ?? sub.description ?? '';
      if (text) acs.push(text);
    }
  }
  return acs;
}

function flattenNonGoals(doc: { plan?: { narratives?: Record<string, string | undefined> } }): string[] {
  const raw = doc.plan?.narratives?.NonGoals?.trim();
  if (!raw || raw.toLowerCase() === 'none') return [];
  return raw
    .split('\n')
    .map(line => line.trim().replace(/^[-*]\s*/, '').trim())
    .filter(Boolean);
}

function flattenTraces(doc: { plan?: { items?: PanItem[] } }): ReviewItemTrace[] {
  const traces: ReviewItemTrace[] = [];
  for (const item of doc.plan?.items ?? []) {
    const raw = item.metadata?.traces;
    if (!Array.isArray(raw)) continue;
    const itemTraces = raw.filter((trace): trace is string => typeof trace === 'string' && trace.trim().length > 0);
    if (itemTraces.length === 0) continue;
    traces.push({
      itemId: item.id ?? '<unknown>',
      title: item.title ?? '',
      traces: itemTraces,
    });
  }
  return traces;
}

/** PAN-4590: reuse the verification gate's scan; the review path never runs Semgrep. */
async function readSemgrepFindings(workspace: string, heads: ReadonlyMap<string, string>): Promise<ReviewSemgrepFindings> {
  let record: SastLatestRecord | null = null;
  try {
    record = JSON.parse(await readFile(join(workspace, SAST_LATEST_RELATIVE_PATH), 'utf-8')) as SastLatestRecord;
  } catch {
    // No record: the gate is off or has not run.
  }
  return sastFindingsForReview(record, heads);
}

async function readPolicyNotes(workspace: string): Promise<string[]> {
  const notes: string[] = [];

  // Pull CRITICAL rules from CLAUDE.md
  const claudeMdPath = join(workspace, 'CLAUDE.md');
  if (existsSync(claudeMdPath)) {
    try {
      const content = await readFile(claudeMdPath, 'utf-8');
      const criticalLines = content
        .split('\n')
        .filter(l => l.startsWith('## CRITICAL') || l.startsWith('**NEVER') || l.startsWith('**CRITICAL'))
        .map(l => l.replace(/^#+\s*/, '').replace(/^\*+/, '').trim())
        .filter(Boolean);
      notes.push(...criticalLines.slice(0, 10));
    } catch {
      // Non-fatal
    }
  }

  return notes;
}

export interface BuildReviewContextOpts {
  runId: string;
  issueId: string;
  workspace: string;
  branch?: string;
  /** PAN-7497: the pull requests of a branch, shared with the steps before. */
  listPullRequests?: ListBranchPullRequests;
}

/**
 * PAN-7497: the GitHub repository of the checkout, from the project when the issue has one repository there. `gh` is
 * asked only for a checkout of a wrapper or a member.
 */
export async function repositoryOfCheckout(issueId: string, checkout: string): ReturnType<typeof resolveOwnerRepo> {
  const repos = resolveProjectReposForIssue(issueId) ?? [];
  const known = repos.length === 1 && repos[0]!.forge === 'github' && repos[0]!.layout !== 'members' ? resolveGitHubPullRequestRepo(issueId) : null;
  return known ?? resolveOwnerRepo(checkout);
}

/**
 * Build and persist the review context manifest for a review run.
 *
 * Returns the manifest object and its path on disk.
 * Throws if the workspace directory does not exist.
 */
/**
 * Format a concise Tier-1 inline summary from manifest fields.
 *
 * This summary is embedded directly into each convoy reviewer's spawn prompt
 * so they receive scope, priority, and constraints without reading a large
 * manifest file first (PAN-1125).
 */
export function formatTier1Summary(
  manifest: Pick<
    ReviewContextManifest,
    | 'issueId' | 'branch' | 'headSha' | 'repos' | 'changedFiles' | 'acceptanceCriteria' | 'nonGoals' | 'traces' | 'policyNotes' | 'stubUiFindings' | 'codeRabbitFindings' | 'diff' | 'largeChangeset'
  > & Partial<Pick<ReviewContextManifest, 'semgrepFindings' | 'authorReplies'>>,
): string {
  const lines: string[] = [];

  lines.push(`Issue: ${manifest.issueId}`);
  lines.push(`Branch: ${manifest.branch}`);
  lines.push(`Head: ${manifest.headSha}`);

  if (manifest.repos && manifest.repos.length > 1) {
    lines.push('Polyrepo workspace — changed-file paths are prefixed with the sub-repo name:');
    for (const repo of manifest.repos) {
      lines.push(`  ${repo.repoKey}: ${repo.branch} @ ${repo.headSha.slice(0, 8)} (${repo.fileCount} files changed)`);
    }
  }

  const highRisk = manifest.changedFiles.filter((f) => f.riskScore >= 5);
  const medRisk = manifest.changedFiles.filter((f) => f.riskScore >= 3 && f.riskScore < 5);
  const lowRisk = manifest.changedFiles.filter((f) => f.riskScore < 3);
  lines.push(
    `Files changed: ${manifest.changedFiles.length} (${highRisk.length} high-risk, ${medRisk.length} medium, ${lowRisk.length} low)`,
  );

  if (manifest.changedFiles.length > 0) {
    lines.push('');
    lines.push('Changed files (risk-ranked):');
    for (const f of manifest.changedFiles.slice(0, 15)) {
      const riskLabel = f.riskScore >= 5 ? 'HIGH' : f.riskScore >= 3 ? 'MED' : 'LOW';
      lines.push(`  ${f.path.padEnd(40)} (+${f.additions}/-${f.deletions})  risk: ${riskLabel}`);
    }
    if (manifest.changedFiles.length > 15) {
      lines.push(`  ... and ${manifest.changedFiles.length - 15} more (see manifest)`);
    }
  }

  if (manifest.largeChangeset?.isLarge) {
    lines.push('');
    lines.push(`LARGE CHANGESET: ${manifest.largeChangeset.fileCount} files, ${manifest.largeChangeset.changedLines} changed lines.`);
    lines.push('Read the highest-risk files first, then medium-risk. Read only changed regions, not whole files.');
    lines.push('If you approach the context limit, write a report on what you reviewed and flag any uncovered high-risk files as a BLOCKING coverage gap.');
    lines.push('Do not read everything and overflow; do not approve changes you have not reviewed.');
  }

  if (manifest.acceptanceCriteria.length > 0) {
    lines.push('');
    lines.push('Acceptance criteria:');
    for (const [i, ac] of manifest.acceptanceCriteria.slice(0, 7).entries()) {
      lines.push(`  ${i + 1}. ${ac}`);
    }
    if (manifest.acceptanceCriteria.length > 7) {
      lines.push(`  ... and ${manifest.acceptanceCriteria.length - 7} more (see manifest)`);
    }
  }

  if (manifest.nonGoals.length > 0) {
    lines.push('');
    lines.push('NonGoals / must-not constraints:');
    for (const [i, nonGoal] of manifest.nonGoals.slice(0, 7).entries()) {
      lines.push(`  ${i + 1}. ${nonGoal}`);
    }
    if (manifest.nonGoals.length > 7) {
      lines.push(`  ... and ${manifest.nonGoals.length - 7} more (see manifest)`);
    }
  }

  if (manifest.traces.length > 0) {
    lines.push('');
    lines.push('Requirement traces:');
    for (const trace of manifest.traces.slice(0, 7)) {
      lines.push(`  ${trace.itemId}: ${trace.traces.join(', ')}`);
    }
    if (manifest.traces.length > 7) {
      lines.push(`  ... and ${manifest.traces.length - 7} more (see manifest)`);
    }
  }

  if (manifest.policyNotes.length > 0) {
    lines.push('');
    lines.push('Policy notes:');
    for (const note of manifest.policyNotes.slice(0, 5)) {
      lines.push(`  - ${note}`);
    }
    if (manifest.policyNotes.length > 5) {
      lines.push(`  ... and ${manifest.policyNotes.length - 5} more (see manifest)`);
    }
  }

  if (manifest.stubUiFindings.length > 0) {
    lines.push('');
    lines.push('Stub UI findings (BLOCKING if unmitigated):');
    for (const finding of manifest.stubUiFindings.slice(0, 10)) {
      lines.push(`  - ${finding.patternLabel} @ ${finding.filePath}:${finding.lineNumber}`);
    }
    if (manifest.stubUiFindings.length > 10) {
      lines.push(`  ... and ${manifest.stubUiFindings.length - 10} more (see manifest)`);
    }
  }

  if (manifest.codeRabbitFindings.length > 0) {
    lines.push('');
    lines.push('CodeRabbit findings (ADVISORY — non-gating; context, not acceptance criteria):');
    for (const finding of manifest.codeRabbitFindings.slice(0, 10)) {
      const location = finding.path ? `${finding.path}${typeof finding.line === 'number' ? `:${finding.line}` : ''}` : 'general';
      const bodyPreview = truncateWellFormed(finding.body, 200);
      lines.push(`  - ${location} ${bodyPreview}${finding.body.length > 200 ? '...' : ''}`);
    }
    if (manifest.codeRabbitFindings.length > 10) {
      lines.push(`  ... and ${manifest.codeRabbitFindings.length - 10} more (see manifest)`);
    }
  }

  lines.push(...formatSemgrepSection(manifest.semgrepFindings));
  lines.push(...formatAuthorReplies(manifest.authorReplies));

  lines.push('');
  lines.push(`Diff stat: ${manifest.diff.stat}`);

  return lines.join('\n');
}

/** PAN-4590: Semgrep evidence for the reviewers; empty when the gate never ran. */
function formatSemgrepSection(semgrep: ReviewSemgrepFindings | undefined): string[] {
  if (!semgrep || semgrep.status === 'absent') return [];
  if (semgrep.status === 'stale') {
    return ['', 'Semgrep: the last sast gate scan was for other commits, so no findings are listed for this head.'];
  }
  const lines: string[] = [''];
  const findings = Array.isArray(semgrep.findings) ? semgrep.findings : [];
  const suppressions = Array.isArray(semgrep.suppressions) ? semgrep.suppressions : [];
  const unscanned = Array.isArray(semgrep.unscanned) ? semgrep.unscanned : [];
  if (semgrep.skipped) {
    lines.push(`Semgrep: the sast gate could not scan ${unscanned.join(', ') || 'the workspace'} (scanner missing or failed); treat it as unscanned.`);
  } else {
    lines.push(`Semgrep findings on changed lines (${semgrep.mode ?? 'advisory'} gate; scanner evidence, confirm or dismiss each): ${findings.length}`);
    for (const f of findings.slice(0, 10)) {
      lines.push(`  - ${f.path}:${f.startLine} [${f.severity}] ${f.ruleId} ${truncateWellFormed(f.message ?? '', 160)}`);
    }
    if (findings.length > 10) lines.push(`  ... and ${findings.length - 10} more (see manifest)`);
    if (unscanned.length > 0) lines.push(`  Not scanned (scanner missing or failed): ${unscanned.join(', ')}`);
  }
  if (suppressions.length > 0) {
    lines.push('New Semgrep suppressions or rule changes (justify or flag each):');
    for (const s of suppressions.slice(0, 10)) {
      lines.push(`  - ${s.kind} ${s.path}${s.line ? `:${s.line}` : ''}: ${truncateWellFormed(s.detail ?? '', 160)}`);
    }
    if (suppressions.length > 10) lines.push(`  ... and ${suppressions.length - 10} more (see manifest)`);
  }
  return lines;
}

/**
 * Build and write the shared review context manifest (diff, acceptance
 * criteria, advisory findings) that every reviewer reads. The git probes are
 * best-effort and fall back to sentinel strings; the only rejection is a
 * missing workspace directory.
 */
export async function buildReviewContext(opts: BuildReviewContextOpts): Promise<ReviewContextManifest> {
  const { runId, issueId, workspace } = opts;

  if (!existsSync(workspace)) {
    throw new Error(`Workspace directory does not exist: ${workspace}`);
  }

  // PAN-2948: a polyrepo workspace root is a one-commit wrapper repo whose
  // .gitignore excludes the code sub-repos — diffing it always yields an empty
  // manifest. Resolve the actual repo roots and build per-repo, aggregating
  // with repo-prefixed paths. Monorepo resolves to one root at the workspace.
  // PAN-6772: every git process runs through the git dir the registered
  // checkout records for the root, never the root's own `.git` file; a root
  // that is no worktree of it throws here, before any git runs.
  const roots = await resolveTrustedWorkspaceRepoRoots(issueId, workspace);
  // PAN-6944: a members workspace is reviewed like a wrapper: every member's
  // diff, paths prefixed by project key so equal file names stay distinct.
  const isPolyrepo = roots.some(root => root.isPolyrepo || root.layout === 'members');

  const perRepo = await Promise.all(roots.map(async root => {
    const prefix = isPolyrepo ? `${root.repoKey}/` : '';
    const [headSha, branch, diffBase] = await Promise.all([
      getHeadSha(root.dir, root.gitEnv),
      getCurrentBranch(root.dir, root.gitEnv),
      getDiffBase(root.dir, root.targetBranch, root.gitEnv, targetRefOf(issueId, root.targetBranch)),
    ]);
    const [changedFiles, diffStat, stubUiFindings] = await Promise.all([
      getChangedFiles(root.dir, diffBase, prefix, root.gitEnv),
      getDiffStat(root.dir, diffBase, root.gitEnv),
      scanStubUi(root.dir, diffBase, root.gitEnv).catch((err) => {
        console.warn(`[buildReviewContext] scanStubUi failed for ${root.repoKey}: ${err instanceof Error ? err.message : String(err)}`);
        return [] as StubUiFinding[];
      }),
    ]);
    return {
      root,
      headSha,
      branch,
      diffBase,
      changedFiles,
      diffStat,
      stubUiFindings: prefix
        ? stubUiFindings.map(finding => ({ ...finding, filePath: `${prefix}${finding.filePath}` }))
        : stubUiFindings,
    };
  }));

  // Primary repo drives the top-level branch/headSha: the first root with
  // changes (for MYN that's fe), falling back to the first root.
  const primary = perRepo.find(repo => repo.changedFiles.length > 0) ?? perRepo[0];
  const headSha = primary.headSha;
  // Polyrepo: opts.branch describes the wrapper ("master") — the primary
  // sub-repo's branch is the one reviewers should see.
  const currentBranch = isPolyrepo ? primary.branch : (opts.branch ?? primary.branch);
  const changedFiles = perRepo
    .flatMap(repo => repo.changedFiles)
    .sort((a, b) => b.riskScore - a.riskScore);
  const diff = isPolyrepo
    ? {
        stat: perRepo
          .filter(repo => repo.changedFiles.length > 0)
          .map(repo => `── ${repo.root.repoKey} ──\n${repo.diffStat.stat}`)
          .join('\n') || 'No changes',
        truncated: true,
      }
    : primary.diffStat;
  const stubUiFindings = perRepo.flatMap(repo => repo.stubUiFindings);
  const repoContexts: ReviewRepoContext[] = perRepo.map(repo => ({
    repoKey: repo.root.repoKey,
    branch: repo.branch,
    headSha: repo.headSha,
    diffBase: repo.diffBase,
    fileCount: repo.changedFiles.length,
  }));

  const { listPullRequests } = opts;
  const staysLocal = issueStaysLocal(issueId); // PAN-8021: it has no pull request to read comments from.
  let repositoryRead: ReturnType<typeof repositoryOfCheckout> | undefined;
  const repository = () => (repositoryRead ??= repositoryOfCheckout(issueId, primary.root.dir));
  const [planRequirements, policyNotes, codeRabbitFindings, semgrepFindings, authorReplies] = await Promise.all([
    extractPlanReviewRequirements(workspace, issueId),
    readPolicyNotes(workspace),
    staysLocal ? [] : fetchCodeRabbitFindings({ workspace, branch: currentBranch, repository, listPullRequests }).catch((err) => {
      console.warn(`[buildReviewContext] CodeRabbit ingestion failed: ${err instanceof Error ? err.message : String(err)}`);
      return [] as CodeRabbitFinding[];
    }),
    readSemgrepFindings(workspace, new Map(perRepo.map(repo => [repo.root.repoKey, repo.headSha]))),
    staysLocal ? null : readAuthorReplies(workspace, primary.root.dir, currentBranch, { repository, listPullRequests }),
  ]);

  const fileCount = changedFiles.length;
  const changedLines = changedFiles.reduce((sum, f) => sum + f.additions + f.deletions, 0);
  const largeChangeset = {
    fileCount,
    changedLines,
    isLarge: fileCount > REVIEW_LARGE_CHANGESET_FILES || changedLines > REVIEW_LARGE_CHANGESET_LINES,
  };

  const manifestDir = join(workspace, PAN_DIRNAME, 'review', runId);
  await mkdir(manifestDir, { recursive: true });
  const manifestPath = join(manifestDir, 'context.json');

  const manifest: ReviewContextManifest = {
    runId,
    issueId,
    generatedAt: new Date().toISOString(),
    branch: currentBranch,
    headSha,
    ...(isPolyrepo ? { repos: repoContexts } : {}),
    diff,
    changedFiles,
    largeChangeset,
    acceptanceCriteria: planRequirements.acceptanceCriteria,
    nonGoals: planRequirements.nonGoals,
    traces: planRequirements.traces,
    policyNotes,
    stubUiFindings,
    codeRabbitFindings,
    semgrepFindings,
    authorReplies,
    manifestPath,
  };

  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');

  return manifest;
}
