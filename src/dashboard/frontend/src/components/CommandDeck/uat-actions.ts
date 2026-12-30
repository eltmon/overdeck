import type { UatStackState } from './UatStackStatus';
import type { WorkspaceData, WorkspacePendingOperation } from './ZoneCOverviewTabs/queries';

export type UatActionId =
  | 'open-uat'
  | 'open-api'
  | 'logs'
  | 'restart'
  | 'rebuild'
  | 'stop'
  | 'start'
  | 'open-state-dir'
  | 'copy-stack-name'
  | 'reap';

export interface UatAction {
  id: UatActionId;
  label: string;
  icon: string;
  tone?: 'primary' | 'muted' | 'danger';
}

export type UatIssueLifecycle = 'active' | 'idle' | 'merged';

const ACTIONS: Record<UatActionId, UatAction> = {
  'open-uat': { id: 'open-uat', label: 'UAT', icon: 'external-link', tone: 'primary' },
  'open-api': { id: 'open-api', label: 'API', icon: 'external-link' },
  logs: { id: 'logs', label: 'Logs', icon: 'logs' },
  restart: { id: 'restart', label: 'Restart', icon: 'rotate-ccw' },
  rebuild: { id: 'rebuild', label: 'Rebuild', icon: 'hammer' },
  stop: { id: 'stop', label: 'Stop', icon: 'square' },
  start: { id: 'start', label: 'Start', icon: 'play', tone: 'primary' },
  'open-state-dir': { id: 'open-state-dir', label: 'Open state dir', icon: 'folder' },
  'copy-stack-name': { id: 'copy-stack-name', label: 'Copy stack name', icon: 'copy' },
  reap: { id: 'reap', label: 'Remove workspace', icon: 'trash', tone: 'danger' },
};

function action(id: UatActionId, overrides: Partial<UatAction> = {}): UatAction {
  return { ...ACTIONS[id], ...overrides };
}

function withReapLast(actions: UatAction[]): UatAction[] {
  const withoutReap = actions.filter(item => item.id !== 'reap');
  const reap = actions.find(item => item.id === 'reap');
  return reap ? [...withoutReap, { ...reap, tone: 'danger' }] : withoutReap;
}

export function resolveUatActions(
  stackState: UatStackState,
  issueLifecycle: UatIssueLifecycle = 'active',
): { inline: UatAction[]; menu: UatAction[] } {
  const effectiveState = issueLifecycle === 'merged' ? 'stale' : stackState;

  switch (effectiveState) {
    case 'healthy':
      return {
        inline: [action('open-uat'), action('open-api')],
        menu: withReapLast([
          action('open-uat'),
          action('open-api'),
          action('logs', { label: 'View logs' }),
          action('restart'),
          action('rebuild'),
          action('stop'),
          action('open-state-dir'),
          action('copy-stack-name'),
          action('reap'),
        ]),
      };
    case 'starting':
      return {
        inline: [action('logs')],
        menu: withReapLast([
          action('open-uat'),
          action('open-api'),
          action('logs', { label: 'View logs' }),
          action('restart'),
          action('rebuild'),
          action('stop'),
          action('open-state-dir'),
          action('copy-stack-name'),
          action('reap'),
        ]),
      };
    case 'unhealthy':
      return {
        inline: [action('logs', { tone: 'primary' }), action('rebuild')],
        menu: withReapLast([
          action('open-uat'),
          action('open-api'),
          action('logs', { label: 'View logs', tone: 'primary' }),
          action('rebuild'),
          action('restart'),
          action('stop'),
          action('open-state-dir'),
          action('copy-stack-name'),
          action('reap'),
        ]),
      };
    case 'stopped':
      return {
        inline: [action('start'), action('reap')],
        menu: withReapLast([
          action('logs', { label: 'View logs' }),
          action('rebuild'),
          action('open-state-dir'),
          action('copy-stack-name'),
          action('reap'),
        ]),
      };
    case 'stale':
      return {
        inline: [action('reap', { tone: 'primary' })],
        menu: withReapLast([
          action('logs', { label: 'View logs' }),
          action('start'),
          action('open-state-dir'),
          action('copy-stack-name'),
          action('reap'),
        ]),
      };
    case 'absent':
      // Stack never provisioned: Rebuild is the only action that creates the
      // stack from scratch (start/restart docker-compose no-op with no containers).
      return {
        inline: [action('rebuild', { label: 'Build stack', tone: 'primary' })],
        menu: withReapLast([
          action('rebuild', { label: 'Build stack' }),
          action('open-state-dir'),
          action('copy-stack-name'),
          action('reap'),
        ]),
      };
  }
}

/**
 * Every stack action of a state once, for a view that shows them all as buttons:
 * the inline ones first, then what only the menu has, "Remove workspace" last.
 * The addresses of the app and its API are links there, not actions.
 */
export function allUatActions(state: UatStackState): UatAction[] {
  const { inline, menu } = resolveUatActions(state);
  const inlineIds = new Set(inline.map(item => item.id));
  return withReapLast([...inline, ...menu.filter(item => !inlineIds.has(item.id))])
    .filter(item => item.id !== 'open-uat' && item.id !== 'open-api');
}

const STACK_OPERATIONS: ReadonlySet<WorkspacePendingOperation['type']> = new Set([
  'containerize',
  'start',
  'rebuild-stack',
  'start-stack',
  'stop-stack',
  'restart-stack',
  'reap-workspace',
]);

/** True while the server works on the workspace's stack. */
export function isStackPending(workspace: WorkspaceData | undefined): boolean {
  const operation = workspace?.pendingOperation;
  return operation?.status === 'running' && STACK_OPERATIONS.has(operation.type);
}
