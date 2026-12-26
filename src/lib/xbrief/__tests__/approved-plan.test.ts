/**
 * readApprovedPlan (PAN-7128 D-8): the plan comes from the local plan store or
 * from the plan-integrity reference commit, never from the agent-editable
 * workspace copy. Real temp git repos; global git config isolated.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatPlanFinalizedTrailer, planFinalizedHash } from '../plan-finalized.js';
import { ApprovedPlanUnavailableError, readApprovedPlan } from '../approved-plan.js';
import { writeLocalPlanSpec } from '../local-plan-store.js';

const ISSUE = 'PAN-1';
const SPEC = '.pan/specs/2026-12-23-PAN-1-test-plan.xbrief.json';

let root: string;
let repo: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function write(rel: string, content: string): void {
  const path = join(repo, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function spec(kind: string, title = 'Plan'): string {
  return `${JSON.stringify({
    xBRIEFInfo: { version: '0.8', created: '2026-12-23T00:00:00Z' },
    plan: { id: 'pan-1', title, status: 'proposed', items: [{ id: 'x', title: 'Item x', status: 'pending', metadata: { kind } }] },
  }, null, 2)}\n`;
}

function commit(subject: string, trailer?: string): void {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '--allow-empty', '-m', subject, ...(trailer ? ['-m', trailer] : []));
}

function finalize(content: string): void {
  write(SPEC, content);
  commit('chore(plan): complete planning for PAN-1', formatPlanFinalizedTrailer(planFinalizedHash(content)));
}

const read = (planHome = repo) => readApprovedPlan({ issueId: ISSUE, planHome, targetBranch: 'main' });
const kindOf = (doc: Awaited<ReturnType<typeof read>>) => doc.plan.items[0]?.metadata?.kind;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'approved-plan-')));
  repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(root, 'home'), { recursive: true });
  writeFileSync(join(root, 'empty-gitconfig'), '');
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@overdeck.local');
  git(repo, 'config', 'user.name', 'Overdeck Test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  write('README.md', 'hello\n');
  commit('init');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function withOrigin(): void {
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(repo, 'remote', 'add', 'origin', join(root, 'origin.git'));
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'switch', '-q', '-c', 'feature/pan-1');
}

describe('readApprovedPlan (PAN-7128)', () => {
  it('returns the finalized kind after the workspace spec is edited to research, committed or not (ac1)', async () => {
    withOrigin();
    finalize(spec('backend'));
    write(SPEC, spec('research'));
    expect(kindOf(await read())).toBe('backend');
    commit('chore: edit the plan');
    expect(kindOf(await read())).toBe('backend');
  });

  it('returns the local plan store spec without running git (ac2)', async () => {
    writeLocalPlanSpec(ISSUE, spec('decision', 'Stored'));
    // A plan home that does not exist: any git process would fail the read.
    const doc = await read(join(root, 'no-such-plan-home'));
    expect(doc.plan.title).toBe('Stored');
    expect(kindOf(doc)).toBe('decision');
  });

  it('returns the spec at the newest Plan-Finalized commit when the plan home has no origin (ac3)', async () => {
    finalize(spec('backend', 'First'));
    write('src/code.ts', 'export const x = 1;\n');
    commit('feat: code');
    finalize(spec('research', 'Second'));
    write(SPEC, spec('backend', 'Edited'));
    commit('chore: edit the plan');

    const doc = await read();
    expect(doc.plan.title).toBe('Second');
    expect(kindOf(doc)).toBe('research');
  });

  it('throws ApprovedPlanUnavailableError when no reference can be found (ac4)', async () => {
    withOrigin();
    await expect(read()).rejects.toBeInstanceOf(ApprovedPlanUnavailableError);
    await expect(read(join(root, 'no-such-plan-home'))).rejects.toBeInstanceOf(ApprovedPlanUnavailableError);
  });
});
