import { describe, expect, it } from 'vitest';
import { allUatActions, isStackPending, resolveUatActions, type UatIssueLifecycle } from './uat-actions';
import type { UatStackState } from './UatStackStatus';
import type { WorkspaceData, WorkspacePendingOperation } from './ZoneCOverviewTabs/queries';

function ids(result: ReturnType<typeof resolveUatActions>, key: 'inline' | 'menu'): string[] {
  return result[key].map(action => action.id);
}

describe('resolveUatActions', () => {
  it.each([
    ['healthy', 'active', ['open-uat', 'open-api'], ['open-uat', 'open-api', 'logs', 'restart', 'rebuild', 'stop', 'open-state-dir', 'copy-stack-name', 'reap']],
    ['starting', 'active', ['logs'], ['open-uat', 'open-api', 'logs', 'restart', 'rebuild', 'stop', 'open-state-dir', 'copy-stack-name', 'reap']],
    ['unhealthy', 'active', ['logs', 'rebuild'], ['open-uat', 'open-api', 'logs', 'rebuild', 'restart', 'stop', 'open-state-dir', 'copy-stack-name', 'reap']],
    ['stopped', 'idle', ['start', 'reap'], ['logs', 'rebuild', 'open-state-dir', 'copy-stack-name', 'reap']],
    ['stale', 'merged', ['reap'], ['logs', 'start', 'open-state-dir', 'copy-stack-name', 'reap']],
    ['absent', 'active', ['rebuild'], ['rebuild', 'open-state-dir', 'copy-stack-name', 'reap']],
  ] as Array<[UatStackState, UatIssueLifecycle, string[], string[]]>)(
    'returns documented actions for %s/%s',
    (stackState, issueLifecycle, inlineIds, menuIds) => {
      const result = resolveUatActions(stackState, issueLifecycle);
      expect(ids(result, 'inline')).toEqual(inlineIds);
      expect(ids(result, 'menu')).toEqual(menuIds);
      expect(result.menu.at(-1)).toMatchObject({ id: 'reap', tone: 'danger' });
    },
  );

  it('treats merged lifecycle as stale even when the stack state is healthy', () => {
    const result = resolveUatActions('healthy', 'merged');
    expect(ids(result, 'inline')).toEqual(['reap']);
    expect(result.inline[0]).toMatchObject({ label: 'Remove workspace', tone: 'primary' });
  });
});

describe('allUatActions (PAN-8031)', () => {
  it.each(['healthy', 'starting', 'unhealthy', 'stopped', 'stale', 'absent'] as UatStackState[])(
    'has every action of the buttons and of the menu once for %s, "Remove workspace" last',
    (state) => {
      const { inline, menu } = resolveUatActions(state);
      const all = allUatActions(state).map(action => action.id);
      const expected = new Set([...inline, ...menu].map(action => action.id).filter(id => id !== 'open-uat' && id !== 'open-api'));
      expect(new Set(all)).toEqual(expected);
      expect(all).toHaveLength(expected.size);
      expect(allUatActions(state).at(-1)).toMatchObject({ id: 'reap', label: 'Remove workspace', tone: 'danger' });
    },
  );

  it('puts the inline actions first and keeps their label', () => {
    expect(allUatActions('unhealthy').map(action => action.label)).toEqual([
      'Logs', 'Rebuild', 'Restart', 'Stop', 'Open state dir', 'Copy stack name', 'Remove workspace',
    ]);
    expect(allUatActions('stopped')[0]).toMatchObject({ id: 'start', label: 'Start' });
    expect(allUatActions('absent')[0]).toMatchObject({ id: 'rebuild', label: 'Build stack' });
  });
});

describe('isStackPending (PAN-8031)', () => {
  const workspace = (type: WorkspacePendingOperation['type'], status: WorkspacePendingOperation['status']): WorkspaceData =>
    ({ exists: true, issueId: 'PAN-1', pendingOperation: { type, status, startedAt: '2026-12-30T00:00:00Z' } });

  it.each(['containerize', 'start', 'rebuild-stack', 'start-stack', 'stop-stack', 'restart-stack', 'reap-workspace'] as const)(
    'is true while %s runs and false after it', (type) => {
      expect(isStackPending(workspace(type, 'running'))).toBe(true);
      expect(isStackPending(workspace(type, 'completed'))).toBe(false);
      expect(isStackPending(workspace(type, 'failed'))).toBe(false);
    },
  );

  it('is false for other work, and without a workspace', () => {
    expect(isStackPending(workspace('merge', 'running'))).toBe(false);
    expect(isStackPending(undefined)).toBe(false);
  });
});
