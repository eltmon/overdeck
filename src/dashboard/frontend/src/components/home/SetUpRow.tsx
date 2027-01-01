import { AlertTriangle, Check, Info, Loader2 } from 'lucide-react';
import type { StartAccount } from '@overdeck/contracts';
import { openSettingsSection } from '../../lib/settingsSection';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { useChooseAccount } from '../../lib/waitingStart';
import { useSetupInstalls, type SetupInstallStatus, type SetupInstallTarget, type SetupInstallTargets } from './useSetupInstalls';
import { useSetupTerminals, type SetupTerminal } from './useSetupTerminals';

/**
 * SetUpRow (PAN-6557, PAN-8103) — one setup step, in the Get set up card and in the setup banner.
 *
 * A step has at most one button, except for an account to use instead (`insteadUse`): it installs on the server and shows the progress, opens the window of
 * a sign-in, opens an official page, or opens Settings. No step shows a command to copy.
 */

export type SetUpAction =
  | { kind: 'install'; target: SetupInstallTarget; button: 'install' | 'setUp' }
  | { kind: 'terminal'; terminal: SetupTerminal; button: 'signIn' | 'setUp' }
  | { kind: 'page'; url: string; button: 'openPage' | 'openDockerPage' }
  | { kind: 'settings'; section: string };

export interface SetUpRowData {
  id: string;
  done: boolean;
  /** 'info': a neutral note (info icon), never a failure (PAN-6202 FR-7). */
  tone?: 'info';
  label: string;
  /** What the user should know before pressing the button. */
  note?: string;
  action?: SetUpAction;
  /** An account that is signed in already; its button comes first and makes it the default (PAN-8322). */
  insteadUse?: { account: StartAccount; name: string };
}

export interface SetUpRowStrings {
  setUp: string;
  install: string;
  signIn: string;
  openSettings: string;
  openPage: string;
  openDockerPage: string;
  installing: string;
  installFailed: string;
  openFailed: string;
  waitingOffline: string;
  waitingLowData: string;
  tryAgain: string;
  reasonPlatform: string;
}

/** The status of a target; the first start gets tmux together with the other tools. */
function statusOf(targets: SetupInstallTargets | null, target: SetupInstallTarget): SetupInstallStatus | undefined {
  const tools = targets?.tools?.job;
  const inTools = target === 'tmux' && (tools?.state === 'running' || tools?.state === 'waiting') && tools.missing?.names.includes('tmux');
  return inTools ? targets?.tools : targets?.[target];
}

type RowView =
  | { kind: 'quiet'; message?: string }
  | { kind: 'running'; detail: string | null }
  | { kind: 'button'; label: string; message?: string; onClick: () => void }
  | { kind: 'link'; label: string; url: string };

function installView(
  target: SetupInstallTarget,
  label: string,
  strings: SetUpRowStrings,
  { targets, requestErrors, install }: ReturnType<typeof useSetupInstalls>,
): RowView {
  const status = statusOf(targets, target);
  const job = status?.job;
  const start = (message: string): RowView => ({ kind: 'button', label: strings.tryAgain, message, onClick: () => install(target) });
  if (job?.state === 'running') return { kind: 'running', detail: job.detail };
  if (status?.block) return { kind: 'quiet', message: strings.reasonPlatform };
  if (requestErrors[target]) return start(strings.installFailed + requestErrors[target]);
  if (job?.state === 'waiting') return start(job.reason === 'offline' ? strings.waitingOffline : strings.waitingLowData);
  if (job?.state === 'failed') return start(strings.installFailed + job.message);
  return { kind: 'button', label, onClick: () => install(target) };
}

function RowIcon({ row, running }: { row: SetUpRowData; running: boolean }) {
  if (running) return <Loader2 className="w-4 h-4 animate-spin text-primary shrink-0" aria-label="installing" />;
  if (row.done) return <Check className="w-4 h-4 text-muted-foreground shrink-0" aria-label="done" />;
  if (row.tone === 'info') return <Info className="w-4 h-4 text-muted-foreground shrink-0" aria-label="note" />;
  return <AlertTriangle className="w-4 h-4 text-warning-foreground shrink-0" aria-label="to do" />;
}

/** "Use ChatGPT" */
function UseAccountButton({ target: { account, name }, choose }: { target: NonNullable<SetUpRowData['insteadUse']>; choose: ReturnType<typeof useChooseAccount> }) {
  return (
    <button
      type="button"
      disabled={choose.isPending}
      onClick={() => choose.mutate({ account })}
      className="px-2.5 py-1 text-xs font-medium rounded-sm border border-primary bg-primary text-primary-foreground hover:opacity-90 disabled:opacity-50 shrink-0"
    >
      {SIMPLE_STRINGS.setup.switchAccount.replace('{name}', name)}
    </button>
  );
}

const BUTTON = 'px-2.5 py-1 text-xs font-medium rounded-sm bg-card border border-border text-foreground hover:bg-card-2 shrink-0';

/** `onSignIn`: a caller with a sign-in route of its own opens the window itself. */
export function SetUpRow({ row, strings, onSignIn }: { row: SetUpRowData; strings: SetUpRowStrings; onSignIn?: () => void }) {
  const installs = useSetupInstalls();
  const terminals = useSetupTerminals();
  const choose = useChooseAccount();

  const viewOf = (action: SetUpAction): RowView => {
    if (action.kind === 'install') return installView(action.target, strings[action.button], strings, installs);
    if (action.kind === 'page') return { kind: 'link', label: strings[action.button], url: action.url };
    if (action.kind === 'settings') {
      return { kind: 'button', label: strings.openSettings, onClick: () => openSettingsSection(action.section) };
    }
    const error = terminals.errors[action.terminal];
    return {
      kind: 'button',
      label: strings[action.button],
      ...(error ? { message: strings.openFailed + error } : {}),
      onClick: onSignIn ?? (() => terminals.open(action.terminal, row.label)),
    };
  };
  const view: RowView = row.done || !row.action ? { kind: 'quiet' } : viewOf(row.action);
  const message = choose.isError ? SIMPLE_STRINGS.setup.switchAccountFailed : 'message' in view ? view.message : undefined;
  const lineClass = 'mt-1 ml-7 break-words text-xs';

  return (
    <div className="py-2" data-setup-row={row.id}>
      <div className="flex items-center gap-3 min-w-0">
        <RowIcon row={row} running={view.kind === 'running'} />
        <span className="flex-1 text-sm text-foreground min-w-0">{row.label}</span>
        {row.insteadUse && !row.done && <UseAccountButton target={row.insteadUse} choose={choose} />}
        {view.kind === 'running' && <span className="text-xs text-muted-foreground shrink-0">{strings.installing}</span>}
        {view.kind === 'button' && <button type="button" onClick={view.onClick} className={BUTTON}>{view.label}</button>}
        {view.kind === 'link' && <a href={view.url} target="_blank" rel="noreferrer" className={BUTTON}>{view.label}</a>}
      </div>
      {row.note && !row.done && <div className={`${lineClass} text-muted-foreground`}>{row.note}</div>}
      {view.kind === 'running' && view.detail && (
        <div className="mt-1 ml-7 truncate font-mono text-xs text-muted-foreground" title={view.detail}>{view.detail}</div>
      )}
      {message && <div role="status" className={`${lineClass} text-foreground`}>{message}</div>}
    </div>
  );
}
