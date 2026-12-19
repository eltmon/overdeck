import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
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
    ];
    const lastStep = steps.at(-1);

    expect(lastStep?.name).toBe('Wait for npm to make the packages installable');
    expect(lastStep?.run).toContain(
      '--mode wait --state-dir "$RUNNER_TEMP/npm-publish-state" "$TGZ" packages/contracts apps/desktop packages/okf packages/timelapse',
    );
    const publishIndexes = publishStepNames.map((name) => steps.findIndex((step) => step.name === name));
    const waitIndex = steps.length - 1;
    for (const index of publishIndexes) {
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(waitIndex);
    }
  });

  it('checks the timelapse package version in the release guard', async () => {
    const parsed = await loadWorkflow();
    const steps: Array<Record<string, any>> = parsed.jobs.classify.steps;
    const step = steps.find((s) => s.name === 'Verify tag matches pan release stable output');

    expect(step, 'missing step: Verify tag matches pan release stable output').toBeDefined();
    expect(step!.run).toContain("require('./packages/timelapse/package.json').version");
    expect(step!.run).toContain('packages/timelapse/package.json version is');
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
