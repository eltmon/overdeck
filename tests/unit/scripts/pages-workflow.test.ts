import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

// PAN-6679: the Pages deploy workflow retries actions/deploy-pages up to 3
// times (gated on `outcome`, never `conclusion`, since `conclusion` reads
// success under continue-on-error), scopes `pages`/`id-token` permissions
// to the deploy job, and caps the job at 90 minutes.
describe('pages workflow deploy retry', () => {
  async function loadWorkflow(): Promise<Record<string, any>> {
    const workflow = await readFile(join(process.cwd(), '.github', 'workflows', 'pages.yml'), 'utf8');
    return parseYaml(workflow);
  }

  async function loadDeploySteps(): Promise<Array<Record<string, any>>> {
    const parsed = await loadWorkflow();
    return parsed.jobs.deploy.steps;
  }

  it('retries actions/deploy-pages@v4 three times with continue-on-error on attempts 1 and 2 only', async () => {
    const steps = await loadDeploySteps();
    const byId = new Map(steps.filter((step) => step.id).map((step) => [step.id, step]));

    for (const id of ['deploy1', 'deploy2', 'deploy3']) {
      const step = byId.get(id);
      expect(step, `missing step id: ${id}`).toBeDefined();
      expect(step!.uses).toBe('actions/deploy-pages@v4');
    }

    expect(byId.get('deploy1')!['continue-on-error']).toBe(true);
    expect(byId.get('deploy2')!['continue-on-error']).toBe(true);
    expect(byId.get('deploy3')!['continue-on-error']).toBeUndefined();
  });

  it('gates attempt 2, attempt 3, and both waits on outcome, never conclusion', async () => {
    const steps = await loadDeploySteps();
    const byId = new Map(steps.filter((step) => step.id).map((step) => [step.id, step]));
    const byName = new Map(steps.map((step) => [step.name, step]));

    expect(byId.get('deploy2')!.if).toBe("steps.deploy1.outcome == 'failure'");
    expect(byId.get('deploy3')!.if).toBe("steps.deploy2.outcome == 'failure'");
    expect(byName.get('Wait before deploy attempt 2')!.if).toBe("steps.deploy1.outcome == 'failure'");
    expect(byName.get('Wait before deploy attempt 2')!.run).toBe('sleep 30');
    expect(byName.get('Wait before deploy attempt 3')!.if).toBe("steps.deploy2.outcome == 'failure'");
    expect(byName.get('Wait before deploy attempt 3')!.run).toBe('sleep 30');

    for (const step of steps) {
      if (typeof step.if === 'string') {
        expect(step.if).not.toContain('conclusion');
      }
    }
  });

  it('coalesces the environment url across all three deploy attempts', async () => {
    const parsed = await loadWorkflow();
    const url = parsed.jobs.deploy.environment.url;

    expect(url).toContain('steps.deploy1.outputs.page_url');
    expect(url).toContain('steps.deploy2.outputs.page_url');
    expect(url).toContain('steps.deploy3.outputs.page_url');
  });

  it('scopes pages/id-token permissions to the deploy job and caps it at 90 minutes', async () => {
    const parsed = await loadWorkflow();

    expect(parsed.permissions).toEqual({ contents: 'read' });
    expect(parsed.jobs.deploy.permissions).toMatchObject({ pages: 'write', 'id-token': 'write' });
    expect(parsed.jobs.deploy['timeout-minutes']).toBe(90);
  });

  it('stamps the staged report after copying it, with the commit SHA', async () => {
    const steps = await loadDeploySteps();
    const stageStep = steps.find((step) => step.name === 'Stage token spend report');

    expect(stageStep).toBeDefined();
    const lines = (stageStep!.run as string).trim().split('\n');
    const cpIndex = lines.findIndex((line) => line.includes('cp -r docs/token-spend-report _site/'));
    const stampIndex = lines.findIndex((line) => line.includes('bash scripts/pages-stamp-build.sh'));

    expect(cpIndex).toBeGreaterThanOrEqual(0);
    expect(stampIndex).toBeGreaterThan(cpIndex);
    expect(lines[stampIndex]).toContain('_site/token-spend-report/index.html');
    expect(lines[stampIndex]).toContain('"$GITHUB_SHA"');
  });

  it('verifies the live report as the deploy job\'s last step, with no if, using all three page_url outputs', async () => {
    const steps = await loadDeploySteps();
    const lastStep = steps.at(-1);

    expect(lastStep?.name).toBe('Verify the live report serves this build');
    expect(lastStep?.if).toBeUndefined();
    expect(lastStep?.run).toContain('bash scripts/pages-verify-build.sh "${PAGE_URL}token-spend-report/" "$GITHUB_SHA"');
    expect(lastStep?.env?.PAGE_URL).toContain('steps.deploy1.outputs.page_url');
    expect(lastStep?.env?.PAGE_URL).toContain('steps.deploy2.outputs.page_url');
    expect(lastStep?.env?.PAGE_URL).toContain('steps.deploy3.outputs.page_url');
  });

  it('lists both new scripts in on.push.paths alongside the existing paths', async () => {
    const parsed = await loadWorkflow();
    const paths: string[] = parsed.on.push.paths;

    expect(paths).toContain('docs/token-spend-report/**');
    expect(paths).toContain('.github/workflows/pages.yml');
    expect(paths).toContain('scripts/pages-stamp-build.sh');
    expect(paths).toContain('scripts/pages-verify-build.sh');
  });

  it('declares the report-failure job needing deploy, gated on not-cancelled and not-success', async () => {
    const parsed = await loadWorkflow();
    const job = parsed.jobs['report-failure'];

    expect(job).toBeDefined();
    expect(job.needs).toBe('deploy');
    expect(job.if).toBe("${{ !cancelled() && needs.deploy.result != 'success' }}");
    expect(job.permissions).toEqual({ contents: 'read', issues: 'write' });
  });

  it("runs pages-report-failure.sh as report-failure's last step with GH_TOKEN, GH_REPO, RUN_URL and DEPLOY_SHA", async () => {
    const parsed = await loadWorkflow();
    const steps = parsed.jobs['report-failure'].steps;
    const lastStep = steps.at(-1);

    expect(lastStep?.run).toContain('bash scripts/pages-report-failure.sh');
    expect(lastStep?.env?.GH_TOKEN).toBe('${{ github.token }}');
    expect(lastStep?.env?.GH_REPO).toBe('${{ github.repository }}');
    expect(lastStep?.env?.RUN_URL).toBe('${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}');
    expect(lastStep?.env?.DEPLOY_SHA).toBe('${{ github.sha }}');
  });

  it('lists pages-report-failure.sh in on.push.paths and never interpolates ${{ }} inside a run: string', async () => {
    const parsed = await loadWorkflow();
    const paths: string[] = parsed.on.push.paths;
    expect(paths).toContain('scripts/pages-report-failure.sh');

    for (const job of Object.values<any>(parsed.jobs)) {
      for (const step of job.steps) {
        if (typeof step.run === 'string') {
          expect(step.run).not.toContain('${{');
        }
      }
    }
  });
});
