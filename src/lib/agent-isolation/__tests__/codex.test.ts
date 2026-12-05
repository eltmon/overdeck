import { describe, expect, it } from 'vitest';

import { codexLaunchPermissions } from '../codex.js';

describe('codexLaunchPermissions (PAN-5754 D-13)', () => {
  it('clamps full-access to workspace-write for an isolated launch', () => {
    expect(codexLaunchPermissions('full-access', true)).toEqual({ approvalPolicy: 'on-request', sandboxMode: 'workspace-write', approvalsReviewer: undefined });
  });

  it('keeps full-access for a launch that is not isolated', () => {
    expect(codexLaunchPermissions('full-access', false)).toEqual({ approvalPolicy: 'never', sandboxMode: 'danger-full-access', approvalsReviewer: undefined });
  });

  it('maps the other modes the same way either way', () => {
    for (const isolated of [true, false]) {
      expect(codexLaunchPermissions(undefined, isolated).sandboxMode).toBe('workspace-write');
      expect(codexLaunchPermissions('read-only', isolated).sandboxMode).toBe('read-only');
      expect(codexLaunchPermissions('auto-review', isolated)).toEqual({ approvalPolicy: 'on-request', sandboxMode: 'workspace-write', approvalsReviewer: 'auto_review' });
    }
  });
});
