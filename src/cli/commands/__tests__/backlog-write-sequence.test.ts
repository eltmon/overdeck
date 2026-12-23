/**
 * PAN-5357 WI-2: `pan backlog write-sequence` adds no commit when only
 * `generatedAt` would change. Uses a real git repo so the commit count is
 * proof, not a mock assertion.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/overdeck/plan-artifact-push-report.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/overdeck/plan-artifact-push-report.js')>(
    '../../../lib/overdeck/plan-artifact-push-report.js',
  );
  return { ...actual, surfacePlanArtifactPush: vi.fn().mockResolvedValue(null) };
});

vi.mock('../../../lib/overdeck/plan-artifact-commit.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/overdeck/plan-artifact-commit.js')>(
    '../../../lib/overdeck/plan-artifact-commit.js',
  );
  return { ...actual, pushPlanArtifacts: vi.fn().mockResolvedValue({ pushed: false, skipped: true, reason: 'nothing ahead' }) };
});

const mockDecideProjectArtifactCommit = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/overdeck/project-artifact-policy.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/overdeck/project-artifact-policy.js')>(
    '../../../lib/overdeck/project-artifact-policy.js',
  );
  return { ...actual, decideProjectArtifactCommit: mockDecideProjectArtifactCommit };
});

import { backlogWriteSequenceCommand } from '../backlog-write-sequence.js';
import { writeSequenceMd, sequenceResultPath } from '../../../lib/backlog/sequence-io.js';
import type { SequenceDoc } from '../../../lib/backlog/types.js';
import { invalidateProjectsConfigCache, PROJECTS_CONFIG_FILE } from '../../../lib/projects.js';

let tmp: string;
let docsDir: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: tmp, encoding: 'utf8' });
}

function commitCount(): number {
  return Number(git('rev-list', '--count', 'HEAD').trim());
}

function writeDocFile(path: string, doc: SequenceDoc): void {
  writeFileSync(path, JSON.stringify(doc), 'utf-8');
}

const SAMPLE_DOC: SequenceDoc = {
  version: 1,
  project: 'overdeck',
  generatedAt: '2026-06-19T00:00:00Z',
  model: 'claude-opus-4-8',
  pass: 'creation',
  openCount: 1,
  zones: [],
  nodes: [
    { issue: 'PAN-1', rank: 1, size: 'M', importance: 'high', score: 90, condition: 'ok', dependsOn: [], zones: [], why: 'Foundation.', gate: 'auto', planning: 'auto' },
  ],
  edges: [],
};

describe('backlogWriteSequenceCommand', () => {
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'write-seq-cli-'));
    // The JSON input file lives outside the git repo so it never shows up as
    // an untracked file in `git status --porcelain`.
    docsDir = mkdtempSync(join(tmpdir(), 'write-seq-cli-doc-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@overdeck.local');
    git('config', 'user.name', 'Overdeck Test');
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(join(tmp, 'README.md'), 'seed\n', 'utf-8');
    git('add', '-A');
    git('commit', '-q', '-m', 'chore: seed');
    mockDecideProjectArtifactCommit.mockReset().mockResolvedValue({ commit: true, basis: 'config', branch: 'main' });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(docsDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('unchanged ranking produces no commit', async () => {
    const docFile = join(docsDir, 'doc.json');
    writeDocFile(docFile, SAMPLE_DOC);
    await backlogWriteSequenceCommand(docFile, { projectRoot: tmp });
    const countAfterFirst = commitCount();

    writeDocFile(docFile, { ...SAMPLE_DOC, generatedAt: '2026-06-20T00:00:00Z' });
    const logSpy = vi.spyOn(console, 'log');
    await backlogWriteSequenceCommand(docFile, { projectRoot: tmp });

    expect(commitCount()).toBe(countAfterFirst);
    expect(git('status', '--porcelain').trim()).toBe('');
    expect(logSpy.mock.calls.flat().join('\n')).toContain('not committed');
  });

  it('commits only sequence.md and the backlog .gitignore, never the scratch files (PAN-1999 FR-10)', async () => {
    const backlog = join(tmp, '.pan', 'backlog');
    mkdirSync(join(backlog, 'bodies'), { recursive: true });
    writeFileSync(join(backlog, 'manifest.json'), '[]', 'utf-8');
    writeFileSync(join(backlog, 'examined-manifest.json'), '[]', 'utf-8');
    writeFileSync(join(backlog, 'bodies', 'PAN-1.md'), 'body', 'utf-8');
    writeFileSync(join(backlog, '.gitignore'), 'manifest.json\nexamined-manifest.json\nsequence-result.json\nbodies/\n', 'utf-8');
    const docFile = join(docsDir, 'doc.json');
    writeDocFile(docFile, SAMPLE_DOC);

    await backlogWriteSequenceCommand(docFile, { projectRoot: tmp });

    const committed = git('show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort();
    expect(committed).toEqual(['.pan/backlog/.gitignore', '.pan/backlog/sequence.md']);
  });

  it('commits sequence.md alone when no .gitignore exists yet, leaving scratch files unstaged', async () => {
    const backlog = join(tmp, '.pan', 'backlog');
    mkdirSync(backlog, { recursive: true });
    writeFileSync(join(backlog, 'manifest.json'), '[]', 'utf-8');
    const docFile = join(docsDir, 'doc.json');
    writeDocFile(docFile, SAMPLE_DOC);

    await backlogWriteSequenceCommand(docFile, { projectRoot: tmp });

    expect(git('show', '--name-only', '--format=', 'HEAD').trim()).toBe('.pan/backlog/sequence.md');
    expect(git('status', '--porcelain')).toContain('.pan/backlog/manifest.json');
  });

  it('changed ranking commits once', async () => {
    const docFile = join(docsDir, 'doc.json');
    writeDocFile(docFile, SAMPLE_DOC);
    await backlogWriteSequenceCommand(docFile, { projectRoot: tmp });
    const countAfterFirst = commitCount();

    // score, not rank: with a single node, canonicalizeSequence renumbers any
    // rank straight back to 1, so a lone rank edit looks unchanged (PAN-6394).
    writeDocFile(docFile, { ...SAMPLE_DOC, generatedAt: '2026-06-20T00:00:00Z', nodes: [{ ...SAMPLE_DOC.nodes[0]!, score: 91 }] });
    await backlogWriteSequenceCommand(docFile, { projectRoot: tmp });

    expect(commitCount()).toBe(countAfterFirst + 1);
    expect(git('log', '-1', '--format=%s').trim()).toBe('chore(workspace): backlog sequence');
  });

  it('an unchanged re-run commits an earlier uncommitted write', async () => {
    const docFile = join(docsDir, 'doc.json');
    writeDocFile(docFile, SAMPLE_DOC);
    await backlogWriteSequenceCommand(docFile, { projectRoot: tmp });
    const countAfterFirst = commitCount();

    // Write directly so sequence.md changes without a commit. version: 2 because
    // writeSequenceMd itself never normalizes version — only parseSequenceJson
    // does — so a bypass write must already carry the shape a real write would.
    // score, not rank: with a single node, canonicalizeSequence renumbers any
    // rank straight back to 1, so a lone rank edit looks unchanged (PAN-6394).
    const uncommitted: SequenceDoc = { ...SAMPLE_DOC, version: 2, generatedAt: '2026-06-21T00:00:00Z', nodes: [{ ...SAMPLE_DOC.nodes[0]!, score: 91 }] };
    writeSequenceMd(tmp, uncommitted);
    expect(git('status', '--porcelain').trim()).not.toBe('');

    writeDocFile(docFile, uncommitted);
    const logSpy = vi.spyOn(console, 'log');
    await backlogWriteSequenceCommand(docFile, { projectRoot: tmp });

    expect(commitCount()).toBe(countAfterFirst + 1);
    expect(logSpy.mock.calls.flat().join('\n')).toContain('committed an earlier uncommitted sequence write');
  });

  it('refuses a dependency cycle: prints the validation error, exits 1, and leaves the prior file and commit untouched (cycle-refusal.ac1, cycle-refusal.ac2)', async () => {
    const docFile = join(docsDir, 'doc.json');
    writeDocFile(docFile, SAMPLE_DOC);
    await backlogWriteSequenceCommand(docFile, { projectRoot: tmp });
    const countAfterFirst = commitCount();
    const priorBytes = readFileSync(join(tmp, '.pan/backlog/sequence.md'), 'utf-8');

    const cyclic: SequenceDoc = {
      ...SAMPLE_DOC,
      generatedAt: '2026-06-20T00:00:00Z',
      nodes: [
        { ...SAMPLE_DOC.nodes[0]!, issue: 'PAN-1' },
        { ...SAMPLE_DOC.nodes[0]!, issue: 'PAN-2' },
      ],
      edges: [
        { from: 'PAN-2', to: 'PAN-1', type: 'unblocks', source: 'github-ref', confidence: 1 },
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'github-ref', confidence: 1 },
      ],
    };
    writeDocFile(docFile, cyclic);

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code}`);
    }) as never);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(backlogWriteSequenceCommand(docFile, { projectRoot: tmp })).rejects.toThrow('process.exit:1');

    expect(errorSpy.mock.calls.flat().join('\n')).toContain('Validation error: dependency cycle: PAN-1 \u2192 PAN-2 \u2192 PAN-1');
    expect(readFileSync(join(tmp, '.pan/backlog/sequence.md'), 'utf-8')).toBe(priorBytes);
    expect(commitCount()).toBe(countAfterFirst);

    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('deletes the result file after a successful write, and the commit contains no result-file entry (result-file-lifecycle.ac1)', async () => {
    const resultFile = sequenceResultPath(tmp);
    mkdirSync(join(tmp, '.pan/backlog'), { recursive: true });
    writeDocFile(resultFile, SAMPLE_DOC);

    await backlogWriteSequenceCommand(resultFile, { projectRoot: tmp });

    expect(existsSync(resultFile)).toBe(false);
    const changedFiles = git('show', '--name-only', '--format=', 'HEAD').trim().split('\n');
    expect(changedFiles.some((f) => f.endsWith('sequence-result.json'))).toBe(false);
    expect(changedFiles.some((f) => f.endsWith('sequence.md'))).toBe(true);
  });

  it('a validation error exits 1 and leaves the result file in place (result-file-lifecycle.ac2)', async () => {
    const resultFile = sequenceResultPath(tmp);
    mkdirSync(join(tmp, '.pan/backlog'), { recursive: true });
    writeFileSync(resultFile, JSON.stringify({ ...SAMPLE_DOC, nodes: [{ issue: 'PAN-1' }] }), 'utf-8');

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code}`);
    }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(backlogWriteSequenceCommand(resultFile, { projectRoot: tmp })).rejects.toThrow('process.exit:1');
    expect(existsSync(resultFile)).toBe(true);

    exitSpy.mockRestore();
  });

  it('a refused dependency cycle exits 1 and leaves the result file in place (result-file-lifecycle.ac2)', async () => {
    writeDocFile(join(docsDir, 'doc.json'), SAMPLE_DOC);
    await backlogWriteSequenceCommand(join(docsDir, 'doc.json'), { projectRoot: tmp });

    const resultFile = sequenceResultPath(tmp);
    const cyclic: SequenceDoc = {
      ...SAMPLE_DOC,
      generatedAt: '2026-06-23T00:00:00Z',
      nodes: [
        { ...SAMPLE_DOC.nodes[0]!, issue: 'PAN-1' },
        { ...SAMPLE_DOC.nodes[0]!, issue: 'PAN-2' },
      ],
      edges: [
        { from: 'PAN-2', to: 'PAN-1', type: 'unblocks', source: 'github-ref', confidence: 1 },
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'github-ref', confidence: 1 },
      ],
    };
    mkdirSync(join(tmp, '.pan/backlog'), { recursive: true });
    writeDocFile(resultFile, cyclic);

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code}`);
    }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(backlogWriteSequenceCommand(resultFile, { projectRoot: tmp })).rejects.toThrow('process.exit:1');
    expect(existsSync(resultFile)).toBe(true);

    exitSpy.mockRestore();
  });

  it('a successful write preserves a doc file outside .pan/backlog (result-file-lifecycle.ac3)', async () => {
    const docFile = join(docsDir, 'doc.json');
    writeDocFile(docFile, SAMPLE_DOC);

    await backlogWriteSequenceCommand(docFile, { projectRoot: tmp });

    expect(existsSync(docFile)).toBe(true);
  });

  it('PAN-6945: a kept-local decision writes the sequence but adds no commit', async () => {
    mockDecideProjectArtifactCommit.mockResolvedValue({ commit: false, basis: 'upstream', reason: 'main has no upstream' });
    const docFile = join(docsDir, 'doc.json');
    writeDocFile(docFile, SAMPLE_DOC);
    const countBefore = commitCount();
    const logSpy = vi.spyOn(console, 'log');
    const errorSpy = vi.spyOn(console, 'error');

    await backlogWriteSequenceCommand(docFile, { projectRoot: tmp });

    expect(existsSync(join(tmp, '.pan/backlog/sequence.md'))).toBe(true);
    expect(commitCount()).toBe(countBefore);
    expect(logSpy.mock.calls.flat().join('\n')).toContain('Wrote .pan/backlog/sequence.md');
    expect(errorSpy.mock.calls.flat().join('\n')).toContain('Backlog sequence saved in');
    expect(errorSpy.mock.calls.flat().join('\n')).toContain('not committed: main has no upstream');
  });

  it('PAN-6961: asks the policy about the project that contains projectRoot, at the plan home it chose', async () => {
    const nestedTmp = mkdtempSync(join(tmpdir(), 'write-seq-nested-'));
    const appRoot = join(nestedTmp, 'app');
    const infraRoot = join(appRoot, 'infra');
    mkdirSync(infraRoot, { recursive: true });
    const projectsBefore = existsSync(PROJECTS_CONFIG_FILE) ? readFileSync(PROJECTS_CONFIG_FILE, 'utf8') : null;
    try {
      mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
      writeFileSync(PROJECTS_CONFIG_FILE, [
        'projects:',
        '  app:',
        '    name: App',
        `    path: ${appRoot}`,
        '    issue_prefix: APP',
        '    pan_records:',
        '      repo: infra',
        '    workspace:',
        '      type: polyrepo',
        '      repos:',
        '        - name: infra',
        '          path: infra',
        '  infra:',
        '    name: Infra',
        `    path: ${infraRoot}`,
        '    issue_prefix: INF',
        '',
      ].join('\n'));
      invalidateProjectsConfigCache();
      mockDecideProjectArtifactCommit.mockReset().mockResolvedValue({ commit: false, basis: 'config', reason: 'x' });
      const docFile = join(docsDir, 'doc.json');
      writeDocFile(docFile, SAMPLE_DOC);

      await backlogWriteSequenceCommand(docFile, { projectRoot: appRoot });

      expect(mockDecideProjectArtifactCommit).toHaveBeenCalledWith(
        infraRoot,
        { project: expect.objectContaining({ name: 'App' }) },
      );
    } finally {
      if (projectsBefore === null) rmSync(PROJECTS_CONFIG_FILE, { force: true });
      else writeFileSync(PROJECTS_CONFIG_FILE, projectsBefore);
      invalidateProjectsConfigCache();
      rmSync(nestedTmp, { recursive: true, force: true });
    }
  });
});
