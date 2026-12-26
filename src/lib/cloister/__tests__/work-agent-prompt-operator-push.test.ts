/**
 * PAN-7128 WI-24: the work prompt for an operator-push issue has no push step
 * and finishes with pan done after local commits; an ordinary issue keeps its
 * push steps word for word; both say how research and decision items close.
 */
import { describe, expect, it, vi } from 'vitest';

const policy = vi.hoisted(() => ({ value: 'agent' as 'agent' | 'operator' }));
vi.mock('../../projects/push-policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects/push-policy.js')>()),
  issuePushPolicy: () => policy.value,
}));
vi.mock('../../deft/issue-pipeline.js', () => ({ isDeftPipelineIssue: async () => false }));

import { buildWorkAgentPrompt } from '../work-agent-prompt.js';

const prompt = (value: 'agent' | 'operator') => {
  policy.value = value;
  return buildWorkAgentPrompt({ issueId: 'PAN-7', env: 'LOCAL', workspacePath: '/ws/feature-pan-7', skipDynamicContext: true });
};

const ORDINARY_STEP_5 = '5. Immediately run `pan task push PAN-7` (it pushes the issue branch of every repository in\n'
  + '   the workspace, and works for ssh remotes that the agent sandbox cannot reach with `git push`). Every completed\n'
  + '   item commit must exist on origin before you complete its status.';

describe('work prompt and push_policy (PAN-7128)', () => {
  it('has no push step for an operator-push issue and finishes with pan done (ac1)', async () => {
    const text = await prompt('operator');
    expect(text).not.toContain('Immediately run `pan task push');
    expect(text).not.toMatch(/^pan task push /m);
    expect(text).not.toContain('git push -u origin');
    expect(text).toContain('5. Do NOT push.');
    expect(text).toContain('`pan done` does not push or open a pull request here.');
    expect(text).toContain('commit the fixes locally and run `pan done PAN-7` again');
  });

  it('keeps the ordinary push steps exactly (ac2)', async () => {
    const text = await prompt('agent');
    expect(text).toContain(ORDINARY_STEP_5);
    expect(text).toContain('pan task push PAN-7                       # Push the issue branch (works for ssh remotes)');
    expect(text).toContain('**`pan done` creates a GitHub PR automatically.**');
    expect(text).toContain('Every machine follows the push step above.');
    expect(text).not.toContain('push_policy: operator');
  });

  it.each(['agent', 'operator'] as const)('says research and decision items close with --evidence or --result (%s, ac3)', async (value) => {
    const text = await prompt(value);
    expect(text).toContain('An item whose kind is `research` or `decision` makes no\ncommit');
    expect(text).toContain('--evidence <path to the document>');
    expect(text).toContain('--result "<what was decided>"');
  });
});
