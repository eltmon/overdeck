/**
 * Tests for review-context.ts (PAN-1059)
 */
import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'path';

// ── fs/promises mocks ──────────────────────────────────────────────────────
const mockMkdir = vi.fn(async () => {});
const mockWriteFile = vi.fn(async () => {});
const mockReadFile = vi.fn(async () => '');

vi.mock('fs/promises', () => ({
  mkdir: (...args: unknown[]) => mockMkdir(...args),
  writeFile: (...args: unknown[]) => mockWriteFile(...args),
  readFile: (...args: unknown[]) => mockReadFile(...args),
}));

// ── fs (sync) mocks ────────────────────────────────────────────────────────
const mockExistsSync = vi.fn(() => false);
vi.mock('fs', () => ({
  existsSync: (...args: unknown[]) => mockExistsSync(...args),
}));

// ── child_process mock ─────────────────────────────────────────────────────
const mockExecAsync = vi.fn();
const mockReadPlan = vi.fn();
vi.mock('child_process', () => ({
  exec: vi.fn((cmd: string, opts: unknown, cb: unknown) => {
    // promisify calls exec(cmd, opts, callback)
    const callback = typeof opts === 'function' ? opts : cb;
    mockExecAsync(cmd).then(
      (result: { stdout: string; stderr: string }) => (callback as Function)(null, result),
      (err: Error) => (callback as Function)(err),
    );
    return { on: vi.fn() };
  }),
}));

// ── xbrief / config mocks ──────────────────────────────────────────────────
vi.mock('../../xbrief/io.js', () => ({
  findPlan: vi.fn(() => null),
  findPlanSync: vi.fn(() => null),
  readPlan: (...args: unknown[]) => mockReadPlan(...args),
  readPlanProgram: (...args: unknown[]) => mockReadPlan(...args),
}));
vi.mock('../../xbrief/lifecycle-io.js', () => ({
  findXBriefByIssueSync: vi.fn(() => null),
}));
vi.mock('../../config.js', () => ({
  getDevrootPath: vi.fn(() => null),
}));

// ── stub-ui scanner mock ───────────────────────────────────────────────────
vi.mock('../lint-stub-ui.js', () => ({
  scanStubUi: vi.fn(),
}));

// ── CodeRabbit ingestion mock ───────────────────────────────────────────────
const mockFetchCodeRabbitFindings = vi.fn();
// PAN-6772: the trusted git dir is covered in tests/unit/lib/workspace-git-dir-observers.test.ts;
// here each root runs with the plain environment.
vi.mock('../../git/trusted-git-env.js', async () => {
  const { resolveWorkspaceRepoRoots } = await import('../../project-repos.js');
  return {
    resolveTrustedWorkspaceRepoRoots: async (issueId: string, workspace: string) =>
      resolveWorkspaceRepoRoots(issueId, workspace).map((root) => ({ ...root, gitEnv: { ...process.env } })),
  };
});
vi.mock('../author-replies.js', () => ({ readAuthorReplies: async () => null, formatAuthorReplies: () => [] }));
vi.mock('../coderabbit-ingestion.js', () => ({
  fetchCodeRabbitFindings: (...args: unknown[]) => mockFetchCodeRabbitFindings(...args),
}));

// ── import after mocks ─────────────────────────────────────────────────────
import { buildReviewContext, formatTier1Summary, REVIEW_LARGE_CHANGESET_FILES, REVIEW_LARGE_CHANGESET_LINES } from '../review-context.js';
import { findPlanSync } from '../../xbrief/io.js';
import { resolveWorkspaceRepoRoots } from '../../project-repos.js';
import { scanStubUi } from '../lint-stub-ui.js';

// ── helpers ────────────────────────────────────────────────────────────────
function mockGitOutput(map: Record<string, { stdout: string; stderr?: string }>) {
  mockExecAsync.mockImplementation(async (cmd: string) => {
    for (const [key, val] of Object.entries(map)) {
      if (cmd.includes(key)) return { stdout: val.stdout, stderr: val.stderr ?? '' };
    }
    throw new Error(`Unexpected exec: ${cmd}`);
  });
}

describe('buildReviewContext', () => {
  const workspace = '/tmp/fake-workspace';
  const runId = 'agent-pan-1059-review-abc12345';
  const issueId = 'PAN-1059';

  beforeEach(() => {
    vi.clearAllMocks();
    mockReadPlan.mockReturnValue(Effect.fail(new Error('no plan')));
    mockExistsSync.mockImplementation((p: string) => p === workspace);
    vi.mocked(scanStubUi).mockResolvedValue([]);
    mockFetchCodeRabbitFindings.mockResolvedValue([]);
  });

  it('throws when workspace does not exist', async () => {
    mockExistsSync.mockReturnValue(false);

    await expect(buildReviewContext({ runId, issueId, workspace })).rejects.toThrow(
      'Workspace directory does not exist',
    );
  });

  it('runs git commands and writes manifest to correct path', async () => {
    mockGitOutput({
      'rev-parse HEAD': { stdout: 'abc12345def67890\n' },
      'branch --show-current': { stdout: 'feature-pan-1059\n' },
      'merge-base origin/main HEAD': { stdout: 'deadbeef\n' },
      '--name-status': { stdout: 'M\tsrc/lib/foo.ts\nA\tsrc/lib/bar.ts\n' },
      '--numstat': { stdout: '10\t2\tsrc/lib/foo.ts\n5\t0\tsrc/lib/bar.ts\n' },
      'diff --stat': { stdout: '2 files changed, 15 insertions(+), 2 deletions(-)\n' },
      'diff "deadbeef"...HEAD\n': { stdout: '+some diff content\n' },
      'git diff "deadbeef"...HEAD': { stdout: '+some diff content\n' },
    });

    const manifest = await buildReviewContext({ runId, issueId, workspace });

    expect(mockMkdir).toHaveBeenCalledWith(
      join(workspace, '.pan', 'review', runId),
      { recursive: true },
    );
    expect(mockWriteFile).toHaveBeenCalledWith(
      join(workspace, '.pan', 'review', runId, 'context.json'),
      expect.any(String),
      'utf-8',
    );
    expect(manifest.runId).toBe(runId);
    expect(manifest.issueId).toBe(issueId);
    expect(manifest.headSha).toBe('abc12345def67890');
    expect(manifest.changedFiles).toHaveLength(2);
    expect(manifest.nonGoals).toEqual([]);
    expect(manifest.traces).toEqual([]);
    expect(manifest.manifestPath).toBe(join(workspace, '.pan', 'review', runId, 'context.json'));
  });

  it('includes plan NonGoals in the manifest', async () => {
    vi.mocked(findPlanSync).mockReturnValue(join(workspace, '.pan', 'spec.vbrief.json'));
    mockReadPlan.mockReturnValue(Effect.succeed({
      xBRIEFInfo: { version: '0.5', created: '2026-06-12T00:00:00Z' },
      plan: {
        id: issueId.toLowerCase(),
        title: 'Plan',
        status: 'proposed',
        narratives: {
          NonGoals: '- Do not add a new dashboard route\n- Do not change issue lifecycle statuses',
        },
        items: [],
        edges: [],
      },
    }));
    mockGitOutput({
      'rev-parse HEAD': { stdout: 'abc12345\n' },
      'branch --show-current': { stdout: 'feature-pan-1059\n' },
      'merge-base origin/main HEAD': { stdout: 'base\n' },
      '--name-status': { stdout: '' },
      '--numstat': { stdout: '' },
      'diff --stat': { stdout: '' },
    });

    const manifest = await buildReviewContext({ runId, issueId, workspace });

    expect(manifest.nonGoals).toEqual([
      'Do not add a new dashboard route',
      'Do not change issue lifecycle statuses',
    ]);
    const written = JSON.parse(String(mockWriteFile.mock.calls.at(-1)?.[1]));
    expect(written.nonGoals).toEqual(manifest.nonGoals);
  });

  it("includes plan item traces in the manifest", async () => {
    vi.mocked(findPlanSync).mockReturnValue(join(workspace, '.pan', 'spec.vbrief.json'));
    mockReadPlan.mockReturnValue(Effect.succeed({
      xBRIEFInfo: { version: '0.5', created: '2026-06-12T00:00:00Z' },
      plan: {
        id: issueId.toLowerCase(),
        title: 'Plan',
        status: 'proposed',
        items: [
          {
            id: 'wire-command',
            title: 'Wire command',
            status: 'pending',
            metadata: { traces: ['FR-1', 'NFR-2'] },
          },
        ],
        edges: [],
      },
    }));
    mockGitOutput({
      'rev-parse HEAD': { stdout: 'abc12345\n' },
      'branch --show-current': { stdout: 'feature-pan-1059\n' },
      'merge-base origin/main HEAD': { stdout: 'base\n' },
      '--name-status': { stdout: '' },
      '--numstat': { stdout: '' },
      'diff --stat': { stdout: '' },
    });

    const manifest = await buildReviewContext({ runId, issueId, workspace });

    expect(manifest.traces).toEqual([
      { itemId: 'wire-command', title: 'Wire command', traces: ['FR-1', 'NFR-2'] },
    ]);
    const written = JSON.parse(String(mockWriteFile.mock.calls.at(-1)?.[1]));
    expect(written.traces).toEqual(manifest.traces);
  });

  it('includes acceptance criteria nested under items in the manifest (xBRIEF v0.6+, PAN-6315)', async () => {
    vi.mocked(findPlanSync).mockReturnValue(join(workspace, '.pan', 'spec.vbrief.json'));
    mockReadPlan.mockReturnValue(Effect.succeed({
      xBRIEFInfo: { version: '0.8', created: '2026-06-12T00:00:00Z' },
      plan: {
        id: issueId.toLowerCase(),
        title: 'Plan',
        status: 'proposed',
        items: [
          {
            id: 'wire-command',
            title: 'Wire command',
            status: 'pending',
            items: [
              { id: 'wire-command.ac1', title: 'Given X when Y then Z', status: 'pending', metadata: { kind: 'acceptance_criterion' } },
            ],
          },
        ],
        edges: [],
      },
    }));
    mockGitOutput({
      'rev-parse HEAD': { stdout: 'abc12345\n' },
      'branch --show-current': { stdout: 'feature-pan-1059\n' },
      'merge-base origin/main HEAD': { stdout: 'base\n' },
      '--name-status': { stdout: '' },
      '--numstat': { stdout: '' },
      'diff --stat': { stdout: '' },
    });

    const manifest = await buildReviewContext({ runId, issueId, workspace });

    expect(manifest.acceptanceCriteria).toContain('Given X when Y then Z');
  });

  it('still returns acceptance criteria from legacy subItems (xBRIEF v0.5)', async () => {
    vi.mocked(findPlanSync).mockReturnValue(join(workspace, '.pan', 'spec.vbrief.json'));
    mockReadPlan.mockReturnValue(Effect.succeed({
      xBRIEFInfo: { version: '0.5', created: '2026-06-12T00:00:00Z' },
      plan: {
        id: issueId.toLowerCase(),
        title: 'Plan',
        status: 'proposed',
        items: [
          {
            id: 'wire-command',
            title: 'Wire command',
            status: 'pending',
            subItems: [
              { id: 'wire-command.ac1', title: 'Given A when B then C', status: 'pending', metadata: { kind: 'acceptance_criterion' } },
            ],
          },
        ],
        edges: [],
      },
    }));
    mockGitOutput({
      'rev-parse HEAD': { stdout: 'abc12345\n' },
      'branch --show-current': { stdout: 'feature-pan-1059\n' },
      'merge-base origin/main HEAD': { stdout: 'base\n' },
      '--name-status': { stdout: '' },
      '--numstat': { stdout: '' },
      'diff --stat': { stdout: '' },
    });

    const manifest = await buildReviewContext({ runId, issueId, workspace });

    expect(manifest.acceptanceCriteria).toContain('Given A when B then C');
  });

  it('sorts changed files by risk score descending', async () => {
    mockGitOutput({
      'rev-parse HEAD': { stdout: 'abc12345\n' },
      'branch --show-current': { stdout: 'main\n' },
      'merge-base origin/main HEAD': { stdout: 'base\n' },
      '--name-status': {
        stdout: [
          'M\tsrc/auth/token.ts',   // HIGH risk
          'A\tsrc/README.md',       // LOW risk
          'M\tsrc/api/routes.ts',   // MED risk
        ].join('\n') + '\n',
      },
      '--numstat': { stdout: '' },
      'diff --stat': { stdout: '' },
      'git diff "base"...HEAD': { stdout: '' },
    });

    const manifest = await buildReviewContext({ runId, issueId, workspace });

    expect(manifest.changedFiles[0].path).toBe('src/auth/token.ts');   // HIGH=5
    expect(manifest.changedFiles[1].path).toBe('src/api/routes.ts');   // MED=3
    expect(manifest.changedFiles[2].path).toBe('src/README.md');       // LOW=1
  });

  it('marks diff as truncated (raw diff no longer embedded)', async () => {
    mockGitOutput({
      'rev-parse HEAD': { stdout: 'abc\n' },
      'branch --show-current': { stdout: 'main\n' },
      'merge-base origin/main HEAD': { stdout: 'base\n' },
      '--name-status': { stdout: '' },
      '--numstat': { stdout: '' },
      'diff --stat': { stdout: '2 files changed, 200 insertions(+), 0 deletions(-)\n' },
    });

    const manifest = await buildReviewContext({ runId, issueId, workspace });

    expect(manifest.diff.truncated).toBe(true);
    expect(manifest.diff.stat).toContain('2 files changed');
  });

  it('gracefully handles git failures', async () => {
    mockExecAsync.mockRejectedValue(new Error('not a git repo'));
    mockExistsSync.mockImplementation((p: string) => p === workspace);

    const manifest = await buildReviewContext({ runId, issueId, workspace });

    expect(manifest.changedFiles).toEqual([]);
    expect(manifest.headSha).toBe('unknown');
    expect(manifest.diff.stat).toContain('Unable');
  });

  it('includes stubUiFindings on the manifest', async () => {
    vi.mocked(scanStubUi).mockResolvedValue([
      {
        patternId: 'empty-array-return',
        patternLabel: 'Hook/function returns an empty array',
        filePath: 'src/dashboard/frontend/src/components/Inspector/FilesTab.tsx',
        lineNumber: 42,
        addedLine: '  return [];',
        severity: 'block',
      },
    ]);
    mockGitOutput({
      'rev-parse HEAD': { stdout: 'abc12345\n' },
      'branch --show-current': { stdout: 'feature-pan-1500\n' },
      'merge-base origin/main HEAD': { stdout: 'base\n' },
      '--name-status': { stdout: '' },
      '--numstat': { stdout: '' },
      'diff --stat': { stdout: '' },
    });

    const manifest = await buildReviewContext({ runId, issueId, workspace });

    expect(manifest.stubUiFindings).toHaveLength(1);
    expect(manifest.stubUiFindings[0]?.patternId).toBe('empty-array-return');
    const written = JSON.parse(String(mockWriteFile.mock.calls.at(-1)?.[1]));
    expect(written.stubUiFindings).toEqual(manifest.stubUiFindings);
  });

  it('survives a throwing scanStubUi with stubUiFindings: []', async () => {
    vi.mocked(scanStubUi).mockRejectedValue(new Error('scanner boom'));
    mockGitOutput({
      'rev-parse HEAD': { stdout: 'abc12345\n' },
      'branch --show-current': { stdout: 'feature-pan-1500\n' },
      'merge-base origin/main HEAD': { stdout: 'base\n' },
      '--name-status': { stdout: '' },
      '--numstat': { stdout: '' },
      'diff --stat': { stdout: '' },
    });

    const manifest = await buildReviewContext({ runId, issueId, workspace });

    expect(manifest.stubUiFindings).toEqual([]);
    const written = JSON.parse(String(mockWriteFile.mock.calls.at(-1)?.[1]));
    expect(written.stubUiFindings).toEqual([]);
  });
});

describe('getDiffBase', () => {
  it('compares with what origin has, or with the ref it is given (PAN-8021)', async () => {
    const { getDiffBase } = await import('../review-context.js');
    mockExecAsync.mockReset().mockResolvedValue({ stdout: 'abc\n', stderr: '' });
    await getDiffBase('/w', 'main');
    await getDiffBase('/w', 'main', undefined, 'refs/heads/main');
    expect(mockExecAsync.mock.calls.map(([command]) => command)).toEqual(['git merge-base origin/main HEAD', 'git merge-base refs/heads/main HEAD']);
  });
});

describe('riskScore (via buildReviewContext file ranking)', () => {
  const workspace = '/tmp/fake-workspace';
  const runId = 'test-run';

  beforeEach(() => {
    vi.clearAllMocks();
    mockReadPlan.mockReturnValue(Effect.fail(new Error('no plan')));
    mockExistsSync.mockImplementation((p: string) => p === workspace);
    mockExecAsync.mockRejectedValue(new Error('no git'));
  });

  const highRiskPaths = [
    'src/auth/login.ts',
    'src/utils/password-hash.ts',
    'lib/token-validator.ts',
    'src/admin/permissions.ts',
    'utils/crypto.ts',
    'src/stripe/billing.ts',
    'db/query-builder.ts',
    'src/exec-runner.ts',
    'api/eval-service.ts',
  ];

  const lowRiskPaths = [
    'src/auth/auth.test.ts',
    'README.md',
    'docs/setup.txt',
    'fixtures/mock-data.json',
    'src/lib/__mocks__/stub.ts',
  ];

  for (const p of highRiskPaths) {
    it(`scores ${p} as HIGH risk`, async () => {
      mockExistsSync.mockImplementation((path: string) => path === workspace);

      // Override git to return just this file
      mockExecAsync.mockImplementation(async (cmd: string) => {
        if (cmd.includes('merge-base')) return { stdout: 'base\n', stderr: '' };
        if (cmd.includes('name-status')) return { stdout: `M\t${p}\n`, stderr: '' };
        return { stdout: '', stderr: '' };
      });

      const manifest = await buildReviewContext({ runId: 'r', issueId: 'X-1', workspace });
      expect(manifest.changedFiles[0]?.riskScore).toBe(5);
    });
  }

  for (const p of lowRiskPaths) {
    it(`scores ${p} as LOW risk`, async () => {
      mockExistsSync.mockImplementation((path: string) => path === workspace);

      mockExecAsync.mockImplementation(async (cmd: string) => {
        if (cmd.includes('merge-base')) return { stdout: 'base\n', stderr: '' };
        if (cmd.includes('name-status')) return { stdout: `M\t${p}\n`, stderr: '' };
        return { stdout: '', stderr: '' };
      });

      const manifest = await buildReviewContext({ runId: 'r', issueId: 'X-1', workspace });
      expect(manifest.changedFiles[0]?.riskScore).toBe(1);
    });
  }
});

const baseManifest = {
  issueId: 'PAN-1059',
  branch: 'feature-pan-1059',
  headSha: 'abc123',
  changedFiles: [],
  largeChangeset: { fileCount: 0, changedLines: 0, isLarge: false },
  acceptanceCriteria: [],
  nonGoals: [],
  traces: [],
  policyNotes: [],
  stubUiFindings: [],
  codeRabbitFindings: [],
  diff: { stat: '1 file changed, 1 insertion(+)', truncated: false },
};

describe('large changeset guardrail', () => {

  it('flags a changeset with more than REVIEW_LARGE_CHANGESET_FILES files', () => {
    const files = Array.from({ length: REVIEW_LARGE_CHANGESET_FILES + 1 }, (_, i) => ({
      path: `src/lib/f${i}.ts`,
      status: 'M' as const,
      additions: 1,
      deletions: 0,
      riskScore: 2,
    }));
    const summary = formatTier1Summary({ ...baseManifest, changedFiles: files, largeChangeset: { fileCount: files.length, changedLines: files.length, isLarge: true } });
    expect(summary).toContain('LARGE CHANGESET');
    expect(summary).toContain('highest-risk files first');
    expect(summary).toContain('BLOCKING coverage gap');
  });

  it('flags a changeset with more than REVIEW_LARGE_CHANGESET_LINES changed lines', () => {
    const files = [{
      path: 'src/lib/big.ts',
      status: 'M' as const,
      additions: REVIEW_LARGE_CHANGESET_LINES + 1,
      deletions: 0,
      riskScore: 2,
    }];
    const summary = formatTier1Summary({ ...baseManifest, changedFiles: files, largeChangeset: { fileCount: 1, changedLines: REVIEW_LARGE_CHANGESET_LINES + 1, isLarge: true } });
    expect(summary).toContain('LARGE CHANGESET');
    expect(summary).toContain('changed regions');
  });

  it('omits the guardrail for small changesets', () => {
    const files = Array.from({ length: REVIEW_LARGE_CHANGESET_FILES }, (_, i) => ({
      path: `src/lib/f${i}.ts`,
      status: 'M' as const,
      additions: 1,
      deletions: 0,
      riskScore: 2,
    }));
    const changedLines = files.reduce((sum, f) => sum + f.additions + f.deletions, 0);
    const summary = formatTier1Summary({ ...baseManifest, changedFiles: files, largeChangeset: { fileCount: files.length, changedLines, isLarge: false } });
    expect(summary).not.toContain('LARGE CHANGESET');
    expect(summary).not.toContain('BLOCKING coverage gap');
  });
});

describe('CodeRabbit findings integration', () => {
  const workspace = '/tmp/fake-workspace';
  const runId = 'agent-pan-2374-review-abc12345';
  const issueId = 'PAN-2374';

  beforeEach(() => {
    vi.clearAllMocks();
    mockReadPlan.mockReturnValue(Effect.fail(new Error('no plan')));
    mockExistsSync.mockImplementation((p: string) => p === workspace);
    vi.mocked(scanStubUi).mockResolvedValue([]);
    mockFetchCodeRabbitFindings.mockResolvedValue([]);
  });

  it('persists codeRabbitFindings into the manifest and written context.json', async () => {
    const findings = [{ body: 'Consider extracting this.', url: 'https://example.com/1' }];
    mockFetchCodeRabbitFindings.mockResolvedValue(findings);
    mockGitOutput({
      'rev-parse HEAD': { stdout: 'abc12345\n' },
      'branch --show-current': { stdout: 'feature-pan-2374\n' },
      'merge-base origin/main HEAD': { stdout: 'base\n' },
      '--name-status': { stdout: '' },
      '--numstat': { stdout: '' },
      'diff --stat': { stdout: '' },
    });

    const manifest = await buildReviewContext({ runId, issueId, workspace });

    expect(manifest.codeRabbitFindings).toEqual(findings);
    expect(mockFetchCodeRabbitFindings).toHaveBeenCalledWith(expect.objectContaining({ workspace, branch: 'feature-pan-2374' }));
    const written = JSON.parse(String(mockWriteFile.mock.calls.at(-1)?.[1]));
    expect(written.codeRabbitFindings).toEqual(findings);
  });

  it('catches CodeRabbit ingestion failures and stores an empty array', async () => {
    mockFetchCodeRabbitFindings.mockRejectedValue(new Error('gh auth failed'));
    mockGitOutput({
      'rev-parse HEAD': { stdout: 'abc12345\n' },
      'branch --show-current': { stdout: 'feature-pan-2374\n' },
      'merge-base origin/main HEAD': { stdout: 'base\n' },
      '--name-status': { stdout: '' },
      '--numstat': { stdout: '' },
      'diff --stat': { stdout: '' },
    });

    const manifest = await buildReviewContext({ runId, issueId, workspace });

    expect(manifest.codeRabbitFindings).toEqual([]);
  });

  it('renders an advisory CodeRabbit section in formatTier1Summary when findings exist', () => {
    const summary = formatTier1Summary({
      ...baseManifest,
      issueId,
      codeRabbitFindings: [
        { path: 'src/lib/foo.ts', line: 7, body: 'Unused import.', url: 'https://example.com/1' },
        { body: 'Consider extracting this.', url: 'https://example.com/2' },
      ],
    });

    expect(summary).toContain('CodeRabbit findings (ADVISORY — non-gating; context, not acceptance criteria):');
    expect(summary).toContain('  - src/lib/foo.ts:7 Unused import.');
    expect(summary).toContain('  - general Consider extracting this.');
  });

  it('produces byte-identical Tier-1 summary when CodeRabbit findings are empty', () => {
    const withEmptyFindings = formatTier1Summary({
      ...baseManifest,
      issueId,
      codeRabbitFindings: [],
    });
    const withoutFindings = formatTier1Summary({
      issueId,
      branch: baseManifest.branch,
      headSha: baseManifest.headSha,
      changedFiles: baseManifest.changedFiles,
      largeChangeset: baseManifest.largeChangeset,
      acceptanceCriteria: baseManifest.acceptanceCriteria,
      nonGoals: baseManifest.nonGoals,
      traces: baseManifest.traces,
      policyNotes: baseManifest.policyNotes,
      stubUiFindings: baseManifest.stubUiFindings,
      codeRabbitFindings: [],
      diff: baseManifest.diff,
    });

    expect(withEmptyFindings).toBe(withoutFindings);
  });

  it('does not leave a lone surrogate when a 200-unit preview cut splits an emoji (PAN-4383 pattern)', () => {
    const body = 'x'.repeat(199) + '🛠️ Refactor suggestion' + 'y'.repeat(300);
    const summary = formatTier1Summary({
      ...baseManifest,
      issueId,
      codeRabbitFindings: [{ body, url: 'https://example.com/1' }],
    });

    expect(summary).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(summary).toContain('x'.repeat(199) + '...');
    expect(JSON.stringify(summary)).not.toMatch(/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])/i);
  });
});

describe('Semgrep sast findings in the review context (PAN-4590)', () => {
  const workspace = '/tmp/fake-workspace';
  const runId = 'agent-pan-4590-review-abc12345';
  const issueId = 'PAN-4590';
  const finding = {
    path: 'src/app.py', startLine: 3, endLine: 3, ruleId: 'rule.shell', severity: 'ERROR' as const, message: 'avoid shell=True',
  };
  const suppression = { kind: 'nosemgrep' as const, path: 'src/app.py', line: 9, detail: 'x()  # nosemgrep' };

  function sastRecord(head: string) {
    const repoKey = resolveWorkspaceRepoRoots(issueId, workspace)[0]!.repoKey;
    return JSON.stringify({
      version: 1, ranAt: '2026-11-16T00:00:00.000Z', mode: 'advisory', severity: 'ERROR', configs: ['p/default'], skipped: false,
      repos: [{ repoKey, head, status: 'scanned' }], findings: [finding], suppressions: [suppression],
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockReadPlan.mockReturnValue(Effect.fail(new Error('no plan')));
    mockExistsSync.mockImplementation((p: string) => p === workspace);
    vi.mocked(scanStubUi).mockResolvedValue([]);
    mockFetchCodeRabbitFindings.mockResolvedValue([]);
    mockGitOutput({
      'rev-parse HEAD': { stdout: 'abc12345\n' },
      'branch --show-current': { stdout: 'feature-pan-4590\n' },
      'merge-base origin/main HEAD': { stdout: 'base\n' },
      '--name-status': { stdout: '' },
      '--numstat': { stdout: '' },
      'diff --stat': { stdout: '' },
    });
  });

  it('reuses the gate record for the same head', async () => {
    mockReadFile.mockImplementation(async (path: unknown) => (String(path).endsWith(join('.overdeck', 'sast-latest.json')) ? sastRecord('abc12345') : ''));
    const manifest = await buildReviewContext({ runId, issueId, workspace });
    expect(manifest.semgrepFindings).toEqual({ status: 'fresh', mode: 'advisory', findings: [finding], suppressions: [suppression] });
    expect(JSON.parse(String(mockWriteFile.mock.calls.at(-1)?.[1])).semgrepFindings.status).toBe('fresh');
  });

  it('marks a record for another head stale', async () => {
    mockReadFile.mockImplementation(async (path: unknown) => (String(path).endsWith('sast-latest.json') ? sastRecord('0ldhead') : ''));
    const manifest = await buildReviewContext({ runId, issueId, workspace });
    expect(manifest.semgrepFindings).toMatchObject({ status: 'stale', findings: [], suppressions: [] });
  });

  it('records absent when the gate never ran', async () => {
    mockReadFile.mockImplementation(async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
    const manifest = await buildReviewContext({ runId, issueId, workspace });
    expect(manifest.semgrepFindings).toEqual({ status: 'absent', findings: [], suppressions: [] });
  });

  it('renders findings and suppressions in the Tier-1 summary', () => {
    const summary = formatTier1Summary({
      ...baseManifest,
      semgrepFindings: { status: 'fresh', mode: 'blocking', findings: [finding], suppressions: [suppression] },
    });
    expect(summary).toContain('Semgrep findings on changed lines (blocking gate; scanner evidence, confirm or dismiss each): 1');
    expect(summary).toContain('  - src/app.py:3 [ERROR] rule.shell avoid shell=True');
    expect(summary).toContain('New Semgrep suppressions or rule changes (justify or flag each):');
    expect(summary).toContain('  - nosemgrep src/app.py:9: x()  # nosemgrep');
  });

  it('says when the scan was skipped or stale', () => {
    expect(formatTier1Summary({ ...baseManifest, semgrepFindings: { status: 'fresh', skipped: true, findings: [], suppressions: [] } }))
      .toContain('the sast gate could not scan the workspace');
    expect(formatTier1Summary({ ...baseManifest, semgrepFindings: { status: 'fresh', findings: [finding], suppressions: [], unscanned: ['api'] } }))
      .toContain('Not scanned (scanner missing or failed): api');
    expect(formatTier1Summary({ ...baseManifest, semgrepFindings: { status: 'stale', findings: [], suppressions: [] } }))
      .toContain('the last sast gate scan was for other commits');
  });

  it('adds nothing when Semgrep findings are absent or missing (older manifests)', () => {
    const without = formatTier1Summary(baseManifest);
    expect(formatTier1Summary({ ...baseManifest, semgrepFindings: { status: 'absent', findings: [], suppressions: [] } })).toBe(without);
    expect(without).not.toContain('Semgrep');
  });
});
