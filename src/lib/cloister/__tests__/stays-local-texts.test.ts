/** PAN-8021 local-done.ac5: what a stays-local issue's agent is told. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../projects/push-policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects/push-policy.js')>()),
  issuePushPolicy: () => 'operator',
}));
vi.mock('../../projects/stays-local.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects/stays-local.js')>()),
  issueStaysLocal: () => true,
}));
vi.mock('../../deft/issue-pipeline.js', () => ({ isDeftPipelineIssue: async () => false }));

import { buildConflictRepairPrompt } from '../conflict-repair.js';
import { buildAcFailureInstructions, buildFinalFailureInstructions } from '../verification-feedback.js';
import { buildWorkAgentPrompt } from '../work-agent-prompt.js';

describe('the texts for a stays-local issue', () => {
  it('the work prompt says that nothing is pushed, that pan done starts the review, and what a ticket never holds', async () => {
    const text = await buildWorkAgentPrompt({ issueId: 'PAN-7', env: 'LOCAL', workspacePath: '/ws/feature-pan-7', skipDynamicContext: true });
    expect(text).toContain('5. Do NOT push. This project sets `push_policy: never`');
    expect(text.replace(/\s+/g, ' ')).toContain('Never write a path, branch or commit of this repository into a ticket.');
    expect(text).toContain('then starts verification and the review of your local branch at once');
    expect(text).not.toContain('push_policy: operator');
    expect(text).not.toMatch(/operator('s)? push/);
    expect(text).not.toContain('Immediately run `pan task push');
    expect(text).not.toContain('{{');
  });

  it('the verification feedback and the conflict repair ask nobody to push', () => {
    for (const text of [buildAcFailureInstructions('PAN-7'), buildFinalFailureInstructions('PAN-7'), buildConflictRepairPrompt({ issueId: 'PAN-7', head: 'abc', conflictPaths: [] })]) {
      expect(text).toMatch(/nothing is pushed/i);
      expect(text).toContain('pan done PAN-7');
      expect(text).not.toContain('operator pushes');
      expect(text).not.toContain('push wait');
    }
    expect(buildFinalFailureInstructions('PAN-7')).toContain('starts verification and the review again');
  });
});
