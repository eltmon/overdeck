import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

// PAN-5595: the npm publish steps call scripts/npm-publish-retry-safe.sh
// instead of inlining npm view / npm publish, so staged versions (E409) are
// handled consistently and the job no longer goes green while a package is
// still staged.
// PAN-6593: each publish step only publishes (--mode publish); one final
// step waits for every package together, so npm's automated reviews
// overlap instead of adding up serially.
async function loadWorkflow(): Promise<Record<string, any>> {
  const workflow = await readFile(join(process.cwd(), '.github', 'workflows', 'release.yml'), 'utf8');
  return parseYaml(workflow);
}

describe('release workflow npm publishes', () => {
  async function loadNpmJob(): Promise<Record<string, any>> {
    const parsed = await loadWorkflow();
    return parsed.jobs.npm;
  }

  async function loadNpmJobSteps(): Promise<Array<Record<string, any>>> {
    const job = await loadNpmJob();
    return job.steps;
  }

  it('calls npm-publish-retry-safe.sh --mode publish from each publish step with the expected package argument', async () => {
    const steps = await loadNpmJobSteps();
    const byName = new Map(steps.map((step) => [step.name, step]));

    const expectations: Array<[string, string]> = [
      ['Publish CLI to npm', '"$TGZ"'],
      ['Publish contracts to npm', 'packages/contracts'],
      ['Publish desktop to npm', 'apps/desktop'],
      // PAN-6403: skips with a warning until the package's one-time bootstrap.
      ['Publish okf viewer to npm', '--skip-unpublished packages/okf'],
      // PAN-6672: skips with a warning until the package's one-time bootstrap.
      ['Publish timelapse to npm', '--skip-unpublished packages/timelapse'],
      // PAN-6949: skips with a warning until the package's one-time bootstrap.
      ['Publish xbrief to npm', '--skip-unpublished packages/xbrief'],
    ];

    for (const [stepName, pkgArg] of expectations) {
      const step = byName.get(stepName);
      expect(step, `missing step: ${stepName}`).toBeDefined();
      expect(step!.run).toContain(
        'bash scripts/npm-publish-retry-safe.sh --mode publish --state-dir "$RUNNER_TEMP/npm-publish-state" --tag "$NPM_TAG"',
      );
      expect(step!.run).toContain(pkgArg);
      expect(step!.env?.NPM_TAG).toBe('${{ needs.classify.outputs.npm_tag }}');
    }
  });

  it('waits for every package in one final step, after the publish steps', async () => {
    const steps = await loadNpmJobSteps();
    const publishStepNames = [
      'Publish CLI to npm',
      'Publish contracts to npm',
      'Publish desktop to npm',
      'Publish okf viewer to npm',
      'Publish timelapse to npm',
      'Publish xbrief to npm',
    ];
    const lastStep = steps.at(-1);

    expect(lastStep?.name).toBe('Wait for npm to make the packages installable');
    expect(lastStep?.run).toContain(
      '--mode wait --state-dir "$RUNNER_TEMP/npm-publish-state" "$TGZ" packages/contracts apps/desktop packages/okf packages/timelapse packages/xbrief',
    );
    const publishIndexes = publishStepNames.map((name) => steps.findIndex((step) => step.name === name));
    const waitIndex = steps.length - 1;
    for (const index of publishIndexes) {
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(waitIndex);
    }
  });

  it('checks the timelapse and xbrief package versions in the release guard', async () => {
    const parsed = await loadWorkflow();
    const steps: Array<Record<string, any>> = parsed.jobs.classify.steps;
    const step = steps.find((s) => s.name === 'Verify tag matches pan release stable output');

    expect(step, 'missing step: Verify tag matches pan release stable output').toBeDefined();
    expect(step!.run).toContain("require('./packages/timelapse/package.json').version");
    expect(step!.run).toContain('packages/timelapse/package.json version is');
    expect(step!.run).toContain("require('./packages/xbrief/package.json').version");
    expect(step!.run).toContain('packages/xbrief/package.json version is');
  });

  it('sets the npm job timeout to 120 minutes', async () => {
    const job = await loadNpmJob();
    expect(job['timeout-minutes']).toBe(120);
  });

  it('contains no npm publish or npm view calls in the npm job', async () => {
    const steps = await loadNpmJobSteps();
    for (const step of steps) {
      if (typeof step.run === 'string') {
        expect(step.run).not.toContain('npm publish');
        expect(step.run).not.toContain('npm view');
      }
    }
  });

  it('ships scripts/npm-publish-retry-safe.sh', () => {
    expect(existsSync(join(process.cwd(), 'scripts', 'npm-publish-retry-safe.sh'))).toBe(true);
  });
});

// PAN-6997: a failed publish of a secondary package (@overdeck/okf,
// @overdeck/timelapse, @overdeck/xbrief) only warns; the npm job surfaces what it could not
// confirm as a job output, and the release job appends that text to a copy
// of the committed notes instead of editing them in place.
describe('release workflow secondary packages and release notes (PAN-6997)', () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function makeRoot(): string {
    const root = mkdtempSync(join(tmpdir(), 'release-workflow-'));
    tempRoots.push(root);
    return root;
  }

  it('passes --secondary only to the okf, timelapse and xbrief publish steps', async () => {
    const workflow = await loadWorkflow();
    const steps: Array<Record<string, any>> = workflow.jobs.npm.steps;
    const byName = new Map(steps.map((step) => [step.name, step]));

    expect(byName.get('Publish okf viewer to npm')!.run).toContain('--secondary --skip-unpublished packages/okf');
    expect(byName.get('Publish timelapse to npm')!.run).toContain(
      '--secondary --skip-unpublished packages/timelapse',
    );
    expect(byName.get('Publish xbrief to npm')!.run).toContain('--secondary --skip-unpublished packages/xbrief');

    for (const name of ['Publish CLI to npm', 'Publish contracts to npm', 'Publish desktop to npm']) {
      expect(byName.get(name)!.run).not.toContain('--secondary');
    }
  });

  it("exposes the wait step's not_published_notes as an npm job output", async () => {
    const workflow = await loadWorkflow();
    const npmJob = workflow.jobs.npm;

    expect(npmJob.outputs.not_published_notes).toBe('${{ steps.wait.outputs.not_published_notes }}');
    const lastStep = npmJob.steps.at(-1);
    expect(lastStep.id).toBe('wait');
    expect(lastStep.name).toBe('Wait for npm to make the packages installable');
  });

  it('appends the not-published notes to a copy of the committed notes', async () => {
    const workflow = await loadWorkflow();
    const releaseJob = workflow.jobs.release;
    const steps: Array<Record<string, any>> = releaseJob.steps;
    const resolveStep = steps.find((step) => step.name === 'Resolve release notes');
    const createStep = steps.find((step) => step.name === 'Create GitHub Release');

    expect(resolveStep, 'missing step: Resolve release notes').toBeDefined();
    expect(resolveStep!.env?.NOT_PUBLISHED_NOTES).toBe('${{ needs.npm.outputs.not_published_notes }}');
    expect(createStep!.with.body_path).toBe('${{ runner.temp }}/release-notes.md');

    // Actions runs a `run:` block as `bash -e {0}`, i.e. a script file, not `bash -e -c`.
    const root = makeRoot();
    mkdirSync(join(root, '.release'), { recursive: true });
    writeFileSync(join(root, '.release', 'v9.9.9.md'), '## Summary\n');
    const script = join(root, 'resolve-notes.sh');
    writeFileSync(script, resolveStep!.run);

    execFileSync('bash', ['-e', script], {
      cwd: root,
      env: {
        ...process.env,
        GITHUB_REF_NAME: 'v9.9.9',
        RUNNER_TEMP: root,
        NOT_PUBLISHED_NOTES: '## Not published to npm\n\n- x',
      },
    });

    const copy = readFileSync(join(root, 'release-notes.md'), 'utf-8');
    expect(copy.startsWith('## Summary')).toBe(true);
    expect(copy).toContain('## Not published to npm');
    expect(readFileSync(join(root, '.release', 'v9.9.9.md'), 'utf-8')).toBe('## Summary\n');

    execFileSync('bash', ['-e', script], {
      cwd: root,
      env: {
        ...process.env,
        GITHUB_REF_NAME: 'v9.9.9',
        RUNNER_TEMP: root,
        NOT_PUBLISHED_NOTES: '',
      },
    });

    expect(readFileSync(join(root, 'release-notes.md'), 'utf-8')).toBe(
      readFileSync(join(root, '.release', 'v9.9.9.md'), 'utf-8'),
    );
  });
});

describe('release workflow package (PAN-7828)', () => {
  it('checks the files of the tarball after the tests and before anybody gets it', async () => {
    const steps = (await loadWorkflow()).jobs.pack.steps as Array<{ run?: string; uses?: string }>;
    const at = (has: (step: { run?: string; uses?: string }) => boolean | undefined) => steps.findIndex(has);
    const [tests, pack, check, upload] = [
      at((step) => step.run?.trim() === 'npm test'),
      at((step) => step.run?.includes('npm pack')),
      at((step) => step.run?.includes('scripts/package-files.mjs')),
      at((step) => step.uses?.startsWith('actions/upload-artifact')),
    ];
    expect(tests).toBeGreaterThan(-1);
    expect([pack > tests, check > pack, upload > check]).toEqual([true, true, true]);
  });
});

describe('release workflow source map upload (PAN-7822)', () => {
  it('hands hog the key, the project and the host under the names it reads', async () => {
    const steps = (await loadWorkflow()).jobs.pack.steps as Array<{
      name?: string;
      env?: Record<string, string>;
    }>;
    const step = steps.find((s) => s.name === 'Upload dashboard sourcemaps to PostHog');

    expect(step?.env).toEqual({
      HOG_PERSONAL_API_KEY: '${{ secrets.HOG_PERSONAL_API_KEY }}',
      HOG_PROJECT_ID: '${{ secrets.HOG_PROJECT_ID }}',
      HOG_HOST: 'https://us.posthog.com',
      HOG_NO_TELEMETRY: '1',
      OVERDECK_TELEMETRY: '0',
    });
  });
});
