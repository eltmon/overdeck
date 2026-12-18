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
});
