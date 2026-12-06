import { describe, expect, it, vi } from 'vitest';

import { agentProfileFor, isForeignProfileTab } from '../agent-profile.js';

// PAN-6042 D-9 (CP-P8 path A): agents use P8's resolved profile unless it is the operator's default.

const issue = { kind: 'issue', issueId: 'PAN-1' } as const;

describe('agentProfileFor', () => {
  it('uses the agents profile when P8 resolves the shared default', async () => {
    await expect(agentProfileFor(issue, async () => 'default')).resolves.toBe('agents');
  });

  it("uses a workspace's managed profile when P8 resolves one", async () => {
    const resolve = vi.fn(async () => 'm-issue-PAN-1');
    await expect(agentProfileFor(issue, resolve)).resolves.toBe('m-issue-PAN-1');
    expect(resolve).toHaveBeenCalledWith(issue);
  });

  it('falls back to the agents profile when resolution fails', async () => {
    await expect(agentProfileFor(issue, async () => Promise.reject(new Error('no store')))).resolves.toBe('agents');
  });

  it('marks a tab in another profile as foreign', () => {
    expect(isForeignProfileTab({ profileId: 'default' }, 'agents')).toBe(true);
    expect(isForeignProfileTab({ profileId: 'm-issue-PAN-1' }, 'm-issue-PAN-1')).toBe(false);
  });
});
