import { describe, expect, it } from 'vitest';

import { buildAcFailureInstructions, buildFinalFailureInstructions } from '../../../../src/lib/cloister/verification-feedback.js';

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
