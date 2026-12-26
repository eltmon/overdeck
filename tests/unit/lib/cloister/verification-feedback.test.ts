import { afterEach, describe, expect, it, vi } from 'vitest';

// PAN-7128: ordinary issues unless a test marks one operator-push.
const policy = vi.hoisted(() => ({ value: 'agent' as 'agent' | 'operator' }));
vi.mock('../../../../src/lib/projects/push-policy.js', () => ({ issuePushPolicy: () => policy.value }));

import {
  buildAcFailureInstructions,
  buildFinalFailureInstructions,
  incompleteItemsNextStep,
} from '../../../../src/lib/cloister/verification-feedback.js';
import { buildConflictRepairPrompt } from '../../../../src/lib/cloister/conflict-repair.js';

afterEach(() => {
  policy.value = 'agent';
});

describe('terminal verification feedback', () => {
  it('returns corrected work to the normal pipeline instead of forbidding resubmission', () => {
    const instructions = buildFinalFailureInstructions('PAN-2597');

    expect(instructions).toContain('pan done PAN-2597');
    expect(instructions).toContain('resets verification');
    expect(instructions).not.toContain('final allowed verification attempt');
    expect(instructions).not.toContain('Do not re-request review');
  });
});

describe('AC-failure verification feedback (PAN-6315)', () => {
  it('names pan task done and the Item trailer, never the nonexistent pan task close', () => {
    const instructions = buildAcFailureInstructions('PAN-2597');

    expect(instructions).toContain('pan task done PAN-2597');
    expect(instructions).toContain('Item: <item-id>');
    expect(instructions).not.toContain('pan task close');

    const pushIndex = instructions.indexOf('push');
    const taskDoneIndex = instructions.indexOf('pan task done');
    expect(pushIndex).toBeGreaterThanOrEqual(0);
    expect(taskDoneIndex).toBeGreaterThanOrEqual(0);
    expect(pushIndex).toBeLessThan(taskDoneIndex);
  });
});

describe('verification feedback for an operator-push issue (PAN-7128)', () => {
  it('says commit locally and pan done, never pan review request (ac4)', () => {
    policy.value = 'operator';
    for (const text of [buildAcFailureInstructions('PAN-7'), buildFinalFailureInstructions('PAN-7'), incompleteItemsNextStep('PAN-7', ['a', 'a.ac1'])]) {
      expect(text).toContain('pan done PAN-7');
      expect(text).not.toContain('pan review request');
      expect(text).not.toContain('push the feature branch');
    }
    expect(incompleteItemsNextStep('PAN-7', ['a'])).toContain('on a local commit');
  });

  it('keeps the push and review request steps for an ordinary issue', () => {
    expect(buildAcFailureInstructions('PAN-7')).toContain('pan review request PAN-7');
    expect(incompleteItemsNextStep('PAN-7', ['a'])).toContain('on a pushed commit');
  });

  it('tells a conflict repair of an operator-push issue to commit locally and run pan done', () => {
    policy.value = 'operator';
    const prompt = buildConflictRepairPrompt({ issueId: 'PAN-7', head: 'abc123', conflictPaths: ['a.ts'] });
    expect(prompt).toContain('5. Commit locally, then run `pan done PAN-7`');
    expect(prompt).not.toContain('pan review request');
  });
});
