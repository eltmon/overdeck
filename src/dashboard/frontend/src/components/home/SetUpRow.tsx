import { AlertTriangle, Check, Info, Loader2 } from 'lucide-react';
import { CopyableCommand } from '../SetupChecklistBanner';
import type { SetupInstallBlock, SetupInstallStatus, SetupInstallTarget } from './useSetupInstalls';

/**
 * SetUpRow (PAN-6557) — one row of the Get set up card.
 *
 * A row Overdeck can install runs the install on the server and shows its progress. A row it cannot
 * install shows the command, always with the reason: the row's own, or the one for the server's
 * block (no Homebrew, administrator password, operating system).
 */

const HOMEBREW_INSTALL_COMMAND =
  '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"';

export interface SetUpRowData {
  id: string;
  done: boolean;
  /** 'info': a neutral note (info icon), never a failure (PAN-6202 FR-7). */
  tone?: 'info';
  label: string;
  commands: string[];
  /** What Set up installs on the server; absent when Overdeck never does this step itself. */
  install?: SetupInstallTarget;
  /** Why Overdeck does not do this step itself, for a row without `install`. */
  reason?: string;
}

export interface SetUpRowStrings {
  setUp: string;
  runThis: string;
  installing: string;
  installFailed: string;
  tryAgain: string;
  runInstead: string;
  reasonNeedsAdmin: string;
  reasonNeedsHomebrew: string;
  reasonPlatform: string;
  reasonUnknown: string;
}

interface SetUpRowProps {
  row: SetUpRowData;
  strings: SetUpRowStrings;
  /** The install target's status; null when the server did not say. */
  status: SetupInstallStatus | null;
  requestError: string | undefined;
  expanded: boolean;
  onToggle: () => void;
  onInstall: (target: SetupInstallTarget) => void;
}

type RowView =
  | { kind: 'done' }
  /** Set up starts the install. */
  | { kind: 'install'; target: SetupInstallTarget }
  | { kind: 'running'; detail: string | null }
  | { kind: 'failed'; target: SetupInstallTarget; message: string }
  /** Set up expands the commands and the reason. */
  | { kind: 'manual'; commands: string[]; reason: string | undefined };

function blockReason(block: SetupInstallBlock, strings: SetUpRowStrings): string {
  if (block === 'needs-homebrew') return strings.reasonNeedsHomebrew;
  return block === 'needs-admin' ? strings.reasonNeedsAdmin : strings.reasonPlatform;
}

function rowView({ row, strings, status, requestError }: SetUpRowProps): RowView {
  const { install: target, commands } = row;
  if (row.done) return { kind: 'done' };
  if (!target) return { kind: 'manual', commands, reason: row.reason };
  if (!status) return { kind: 'manual', commands, reason: strings.reasonUnknown };
  const { block, job } = status;
  if (job.state === 'running') return { kind: 'running', detail: job.detail };
  if (block) {
    return {
      kind: 'manual',
      commands: block === 'needs-homebrew' ? [HOMEBREW_INSTALL_COMMAND, ...commands] : commands,
      reason: blockReason(block, strings),
    };
  }
  if (requestError) return { kind: 'failed', target, message: requestError };
  if (job.state === 'failed') return { kind: 'failed', target, message: job.message };
  return { kind: 'install', target };
}

function RowIcon({ row, running }: { row: SetUpRowData; running: boolean }) {
  if (running) return <Loader2 className="w-4 h-4 animate-spin text-primary shrink-0" aria-label="installing" />;
  if (row.done) return <Check className="w-4 h-4 text-muted-foreground shrink-0" aria-label="done" />;
  if (row.tone === 'info') return <Info className="w-4 h-4 text-muted-foreground shrink-0" aria-label="note" />;
  return <AlertTriangle className="w-4 h-4 text-warning-foreground shrink-0" aria-label="to do" />;
}

function RowButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="px-2.5 py-1 text-xs font-medium rounded-sm bg-card border border-border text-foreground hover:bg-card-2 shrink-0"
    >
      {label}
    </button>
  );
}

function CommandList({ lead, commands }: { lead: string; commands: string[] }) {
  return (
    <>
      <span className="text-xs text-muted-foreground">{lead}</span>
      {commands.map((command) => (
        <CopyableCommand key={command} command={command} />
      ))}
    </>
  );
}

export function SetUpRow(props: SetUpRowProps) {
  const { row, strings, expanded, onToggle, onInstall } = props;
  const view = rowView(props);
  const detailClass = 'mt-2 ml-7 flex flex-col gap-1.5 min-w-0';

  return (
    <div className="py-2" data-setup-row={row.id}>
      <div className="flex items-center gap-3 min-w-0">
        <RowIcon row={row} running={view.kind === 'running'} />
        <span className="flex-1 text-sm text-foreground min-w-0">{row.label}</span>
        {view.kind === 'running' && (
          <span className="text-xs text-muted-foreground shrink-0">{strings.installing}</span>
        )}
        {view.kind === 'install' && <RowButton label={strings.setUp} onClick={() => onInstall(view.target)} />}
        {view.kind === 'failed' && <RowButton label={strings.tryAgain} onClick={() => onInstall(view.target)} />}
        {view.kind === 'manual' && view.commands.length > 0 && <RowButton label={strings.setUp} onClick={onToggle} />}
      </div>
      {view.kind === 'running' && view.detail && (
        <div className="mt-1 ml-7 truncate font-mono text-xs text-muted-foreground" title={view.detail}>{view.detail}</div>
      )}
      {view.kind === 'failed' && (
        <div className={detailClass}>
          <span className="break-words text-xs text-foreground">{strings.installFailed}{view.message}</span>
          {row.commands.length > 0 && <CommandList lead={strings.runInstead} commands={row.commands} />}
        </div>
      )}
      {view.kind === 'manual' && expanded && view.commands.length > 0 && (
        <div className={detailClass}>
          {view.reason && <span className="text-xs text-muted-foreground">{view.reason}</span>}
          <CommandList lead={strings.runThis} commands={view.commands} />
        </div>
      )}
    </div>
  );
}
