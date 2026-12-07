import { describe, expect, it } from 'vitest';

import { BrowserExecutionHostError } from '../host-errors.js';
import { parseExecutionHostInput, resolveExecutionHost, validateExecutionHost, type ExecutionHostDeps } from '../execution-host.js';

// PAN-6047 WI-9c (D-4, D-10, D-12, D-26): where a tab browses from.

const LINKS = [
  { environmentId: 'env-fly', label: 'fly-box', access: 'operator', revokedAt: null },
  { environmentId: 'env-lap', label: 'laptop', access: 'operator', revokedAt: null },
  { environmentId: 'env-fenced', label: 'kiosk', access: 'agent-fenced', revokedAt: null },
  { environmentId: 'env-gone', label: 'old', access: 'operator', revokedAt: '2026-12-01T00:00:00.000Z' },
];

const deps = (overrides: Partial<ExecutionHostDeps> = {}): ExecutionHostDeps => ({
  network: () => ({ linkedRouting: 'linked', linkedRoutingExceptions: [] }),
  links: () => LINKS,
  linkedRemoteAgents: () => [
    { issueId: 'PAN-1', environmentId: 'env-lap', startedAt: '2026-12-06T08:00:00.000Z' },
    { issueId: 'PAN-1', environmentId: 'env-fly', startedAt: '2026-12-06T09:00:00.000Z' },
  ],
  ...overrides,
});

describe('resolveExecutionHost (D-10)', () => {
  it('answers in order: incognito, linked_routing local, @env conversation, issue agent, exceptions', () => {
    expect(resolveExecutionHost({ kind: 'conversation', name: '@env-fly/fix' }, 'incognito', deps())).toEqual({ kind: 'local' });
    expect(
      resolveExecutionHost({ kind: 'conversation', name: '@env-fly/fix' }, 'default', deps({ network: () => ({ linkedRouting: 'local', linkedRoutingExceptions: [] }) })),
    ).toEqual({ kind: 'local' });
    expect(resolveExecutionHost({ kind: 'conversation', name: '@env-fly/fix' }, 'default', deps())).toEqual({
      kind: 'linked',
      environmentId: 'env-fly',
      label: 'fly-box',
    });
    // The newest active linked remote agent of the issue.
    expect(resolveExecutionHost({ kind: 'issue', issueId: 'pan-1' }, 'default', deps())).toEqual({
      kind: 'linked',
      environmentId: 'env-fly',
      label: 'fly-box',
    });
    expect(
      resolveExecutionHost({ kind: 'issue', issueId: 'PAN-1' }, 'default', deps({ network: () => ({ linkedRouting: 'linked', linkedRoutingExceptions: ['env-fly'] }) })),
    ).toEqual({ kind: 'local' });
  });

  it('keeps an issue local when only a linked conversation names it, and for unusable links', () => {
    expect(resolveExecutionHost({ kind: 'issue', issueId: 'PAN-2' }, 'default', deps())).toEqual({ kind: 'local' });
    expect(resolveExecutionHost({ kind: 'conversation', name: 'plain' }, 'default', deps())).toEqual({ kind: 'local' });
    for (const env of ['env-fenced', 'env-gone', 'env-missing']) {
      expect(resolveExecutionHost({ kind: 'conversation', name: `@${env}/x` }, 'default', deps()), env).toEqual({ kind: 'local' });
    }
    expect(resolveExecutionHost({ kind: 'floating' }, 'default', deps())).toEqual({ kind: 'local' });
  });
});

describe('validateExecutionHost (D-4, D-12, D-26)', () => {
  const reasonOf = (run: () => unknown) => {
    try {
      run();
      return 'ok';
    } catch (error) {
      return error instanceof BrowserExecutionHostError ? error.reason : String(error);
    }
  };

  it('takes the label from the link store and refuses missing, revoked, fenced and incognito', () => {
    expect(validateExecutionHost({ kind: 'linked', environmentId: 'env-fly', label: 'forged' }, 'default', deps())).toEqual({
      kind: 'linked',
      environmentId: 'env-fly',
      label: 'fly-box',
    });
    expect(reasonOf(() => validateExecutionHost({ kind: 'linked', environmentId: 'env-gone', label: '' }, 'default', deps()))).toBe('machine_not_found');
    expect(reasonOf(() => validateExecutionHost({ kind: 'linked', environmentId: 'nope', label: '' }, 'default', deps()))).toBe('machine_not_found');
    expect(reasonOf(() => validateExecutionHost({ kind: 'linked', environmentId: 'env-fenced', label: '' }, 'default', deps()))).toBe(
      'machine_access_insufficient',
    );
    expect(reasonOf(() => validateExecutionHost({ kind: 'linked', environmentId: 'env-fly', label: '' }, 'incognito', deps()))).toBe(
      'execution_host_unsupported',
    );
    expect(validateExecutionHost({ kind: 'local' }, 'incognito', deps())).toEqual({ kind: 'local' });
  });

  it('reads only kind and environmentId from a request body', () => {
    expect(parseExecutionHostInput({ kind: 'linked', environmentId: ' env-fly ', label: 'x' })).toEqual({ kind: 'linked', environmentId: 'env-fly', label: '' });
    expect(parseExecutionHostInput({ kind: 'local' })).toEqual({ kind: 'local' });
    expect(parseExecutionHostInput({ kind: 'linked' })).toBeNull();
    expect(parseExecutionHostInput('local')).toBeNull();
  });
});
