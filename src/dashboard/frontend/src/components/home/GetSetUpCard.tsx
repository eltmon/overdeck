import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { AnywhereSetUpRow } from './AnywhereSetUpRow';
import { SetUpRow, type SetUpRowData } from './SetUpRow';
import { useSetupInstalls, type SetupInstallTargets } from './useSetupInstalls';
import type { SetupTerminal } from './useSetupTerminals';
import { toolAction } from './setUpActions';
import { ACCOUNT_NAMES, firstProgram } from './simple/simpleAccount';
import type { CodingAgentStatus, CodingAgentsReport, GetSetUpReport, PrerequisiteCheck } from './setUpReport';

/**
 * GetSetUpCard (PAN-4282 D7, D8, D10) — the Home-page "Get set up" checklist.
 *
 * Never blocks. Every step has one button (PAN-8103, `SetUpRow`): Overdeck
 * installs the tool, opens a sign-in window, or opens an official page. No step
 * shows a command to copy. Shares the `['prerequisites']` query key
 * with SetupChecklistBanner (D10) so a Re-check here also updates the banner
 * on other tabs, and vice versa.
 */

/** The coding agents the card offers when none is installed (PAN-6202 D9). */
const SUGGESTED_CODING_AGENT_IDS = ['claude', 'codex', 'agy', 'pi', 'opencode'] as const;

const S = SIMPLE_STRINGS.setup;

function findCheck(checks: PrerequisiteCheck[], id: string): PrerequisiteCheck | undefined {
  return checks.find((check) => check.id === id);
}

/** The coding agent the default model runs on, when it is one Overdeck checks. */
export function findDefaultAgent(codingAgents: CodingAgentsReport): CodingAgentStatus | undefined {
  return codingAgents.agents.find((agent) => agent.harness === codingAgents.defaultHarness);
}

/** The row of Settings that gets the program behind a Google account (PAN-8321); the card has the same one. */
export const GOOGLE_INSTALL_ROW: SetUpRowData = {
  id: 'install-agy', done: false, tone: 'info', label: S.googleAccount, note: S.googleAccountNote, action: toolAction('agy'),
};

/** The same row once the program is there, for Settings. */
export const GOOGLE_SIGN_IN_ROW: SetUpRowData = {
  id: 'sign-in', done: false, label: S.googleAccount, note: S.googleAccountNote, action: { kind: 'terminal', terminal: 'agy', button: 'signIn' },
};

/** A row that speaks of the user's account; the program behind it keeps its own name everywhere else. */
interface AccountRow {
  label: string;
  note: string;
  done: string;
  /** What the server answers when that account is signed in; the program can also be ready with an API key. */
  signInDetail: string;
}

function accountRow(id: string, platform: string): AccountRow | undefined {
  if (id === 'agy') return { label: S.googleAccount, note: S.googleAccountNote, done: S.googleDone, signInDetail: S.googleDone };
  // PAN-8322: macOS and Linux keep the row of Codex.
  if (id === 'codex' && platform === 'win32') {
    return { label: S.chatGptAccount, note: S.chatGptAccountNote, done: S.chatGptDone, signInDetail: 'Signed in with ChatGPT' };
  }
  return undefined;
}

const isSetupTerminal = (id: string): id is SetupTerminal => ['claude', 'codex', 'grok', 'agy', 'pi'].includes(id);

/** The account that is signed in although the default model belongs to another one. */
function accountToUse(report: GetSetUpReport, defaultAgent: CodingAgentStatus): SetUpRowData['insteadUse'] {
  const start = report.startAccount;
  const program = firstProgram(report);
  if (!start?.account || !start.signedIn || !program || program === defaultAgent) return undefined;
  // Codex and Antigravity can also be ready with an API key; then the button names the program.
  const byAccount = program.signInDetail === accountRow(program.prerequisiteId, 'win32')?.signInDetail;
  return { account: start.account, name: byAccount ? ACCOUNT_NAMES[start.account] : program.shortLabel };
}

/** PAN-6202: the sign-in row (for the sign-in harness) and the coding-agent rows. */
function codingAgentRows(
  report: GetSetUpReport,
  targets: SetupInstallTargets | null,
): SetUpRowData[] {
  const codingAgents = report.codingAgents;
  if (!codingAgents) return [];
  const rows: SetUpRowData[] = [];

  const accountOf = (agent: CodingAgentStatus) => accountRow(agent.prerequisiteId, report.platform);
  const accountSignedIn = (agent: CodingAgentStatus) => agent.signInDetail !== null && agent.signInDetail === accountOf(agent)?.signInDetail;
  // The server names no sign-in program once one is ready that the default model does not use: keep the account's row done.
  const signInAgent = codingAgents.agents.find((agent) => agent.harness === codingAgents.signInHarness)
    ?? codingAgents.agents.find(accountSignedIn);
  if (signInAgent) {
    const name = signInAgent.shortLabel;
    const done = signInAgent.signIn !== 'missing';
    const id = signInAgent.prerequisiteId;
    const account = accountOf(signInAgent);
    // The program can also be ready with an API key; then the row names the program.
    const signedIn = account && accountSignedIn(signInAgent) ? account.done : S.signInDone;
    const doneLabel = signInAgent.signIn === 'ok' ? signedIn : S.agentInstalled;
    const todoLabel = account?.label ?? S.signInTodo.replace('{name}', name);
    // Without a login command the key goes into Settings, and the hint says which one.
    const terminal = signInAgent.signInCommands.length > 0 && isSetupTerminal(id) ? id : null;
    rows.push({
      id: 'sign-in',
      done,
      label: done
        ? doneLabel.replace('{name}', name)
        : terminal ? todoLabel : signInAgent.signInHint ?? todoLabel,
      ...(account ? { note: account.note } : {}),
      action: terminal ? { kind: 'terminal', terminal, button: 'signIn' } : { kind: 'settings', section: 'providers' },
    });
  }

  const readyNames = codingAgents.agents
    .filter((agent) => agent.ready)
    .map((agent) => agent.shortLabel)
    .join(', ');
  const defaultAgent = findDefaultAgent(codingAgents);
  const noneInstalled = codingAgents.state === 'none-installed';
  if (noneInstalled) rows.push({ id: 'coding-agent', done: false, tone: 'info', label: S.codingAgentNone });
  for (const id of SUGGESTED_CODING_AGENT_IDS) {
    const agent = codingAgents.agents.find(({ prerequisiteId }) => prerequisiteId === id);
    // An install that was started keeps its row when another agent is ready first.
    const started = !['idle', 'succeeded'].includes(targets?.[id]?.job.state ?? 'idle');
    if (agent && !agent.installed && (noneInstalled || started)) {
      const account = accountOf(agent);
      rows.push({
        id: `install-${id}`,
        done: false,
        tone: 'info',
        label: account?.label ?? agent.shortLabel,
        ...(account ? { note: account.note } : {}),
        action: account ? { kind: 'install', target: id, button: 'setUp' } : toolAction(id),
      });
    }
  }
  if (codingAgents.state === 'ready' && defaultAgent && !defaultAgent.installed) {
    rows.push({
      id: 'coding-agent',
      done: false,
      label: S.defaultAgentNotInstalled
        .replace('{name}', defaultAgent.shortLabel)
        .replace('{names}', readyNames),
      action: toolAction(defaultAgent.prerequisiteId),
      insteadUse: accountToUse(report, defaultAgent),
    });
  } else if (codingAgents.state === 'ready') {
    rows.push({ id: 'coding-agent', done: true, label: S.codingAgentReady.replace('{names}', readyNames) });
  }

  return rows;
}

function buildRows(
  report: GetSetUpReport,
  targets: SetupInstallTargets | null,
): SetUpRowData[] {
  const rows: SetUpRowData[] = [];

  // PAN-8103: the dashboard gets these by itself; the row shows what is missing, a wait and a failure.
  const missingTools = ['node', 'git'].flatMap((id) => {
    const check = findCheck(report.checks, id);
    return check && !check.found ? [check.name] : [];
  });
  const toolsJob = targets?.tools?.job;
  if (missingTools.length > 0 || toolsJob?.state === 'waiting' || toolsJob?.state === 'failed') {
    rows.push({
      id: 'tools',
      done: false,
      label: missingTools.length > 0 ? `${S.toolsTodo}: ${missingTools.join(', ')}` : S.toolsTodo,
      action: { kind: 'install', target: 'tools', button: 'install' },
    });
  }

  rows.push(...codingAgentRows(report, targets));

  if (report.auth) {
    const { gh } = report.auth;
    rows.push({
      id: 'github',
      done: gh.ok,
      label: gh.ok ? S.githubDone : S.githubTodo,
      action: gh.installed ? { kind: 'terminal', terminal: 'gh', button: 'signIn' } : toolAction('gh'),
    });
  }

  if (report.backend && report.backend.name !== 'tmux') {
    const { available } = report.backend;
    rows.push({ id: 'agents', done: available, label: available ? S.agentsDone : S.agentsTodo, action: toolAction('herdr') });
  }

  const tmuxCheck = findCheck(report.checks, 'tmux');
  if (tmuxCheck) {
    const { found } = tmuxCheck;
    rows.push({ id: 'terminals', done: found, label: found ? S.terminalsDone : S.terminalsTodo, action: toolAction('tmux') });
  }

  // PAN-6073: bubblewrap comes from the system's package manager, which asks for the user's password.
  const isolation = report.isolation;
  if (isolation?.inUse) {
    rows.push({
      id: 'bubblewrap',
      done: isolation.bubblewrap.found,
      label: isolation.bubblewrap.found ? S.bubblewrapDone : S.bubblewrapTodo,
      note: S.asksForPassword,
      action: { kind: 'terminal', terminal: 'bubblewrap', button: 'setUp' },
    });
    rows.push({
      id: 'socat',
      done: isolation.socat.ready,
      label: isolation.socat.ready ? S.socatDone : S.socatTodo,
      action: { kind: 'install', target: 'socat', button: 'install' },
    });
  }

  const dockerCheck = findCheck(report.checks, 'docker');
  if (dockerCheck) {
    const { found } = dockerCheck;
    rows.push({ id: 'docker', done: found, label: found ? S.dockerDone : S.dockerTodo, action: toolAction('docker') });
  }

  return rows;
}

/**
 * A failing required row shows the full card at the top of Home; once every
 * required row passes, Home shows the one-line SetupStrip instead (PAN-6033).
 */
export function hasRequiredFailing(report: GetSetUpReport): boolean {
  if (report.checks.some((check) => check.required && !check.found)) return true;
  if (report.backend && !report.backend.available) return true;
  // PAN-6202: only a coding agent that is installed but not signed in fails setup.
  if (report.codingAgents?.state === 'needs-sign-in') return true;
  // PAN-6073: while agent isolation will be used, isolated agents cannot start without these.
  if (report.isolation?.inUse && !report.isolation.ready) return true;
  return false;
}

export interface GetSetUpReportState {
  report: GetSetUpReport | undefined;
  /** The query returned a report with a checks list. */
  valid: boolean;
  requiredFailing: boolean;
  /** No coding agent is installed: Home shows the card, but nothing is failing (PAN-6202 D2). */
  needsCodingAgent: boolean;
  /** Home shows the full card instead of the strip; also after an install ran in this visit (PAN-6557). */
  showCard: boolean;
  /** A coding agent is ready but the default model's is not: its display name (PAN-6202 FR-8), else null. */
  defaultAgentNotReady: string | null;
  /** The optional Docker check ran and Docker was not found. */
  dockerMissing: boolean;
  /** The tmux check ran and tmux was not found, so plain terminals cannot open (PAN-6557). */
  terminalsMissing: boolean;
  recheck: () => Promise<void>;
  isRefreshing: boolean;
}

/**
 * The prerequisites report behind Get set up and the quiet strip (PAN-6033).
 * Shares the `['prerequisites']` query key with SetupChecklistBanner (D10).
 */
export function useGetSetUpReport(): GetSetUpReportState {
  const queryClient = useQueryClient();
  const [isRefreshing, setIsRefreshing] = useState(false);
  const { targets, ranThisVisit } = useSetupInstalls();
  const { data: report } = useQuery({
    queryKey: ['prerequisites'],
    queryFn: async (): Promise<GetSetUpReport> => {
      const res = await fetch('/api/prerequisites');
      if (!res.ok) throw new Error('Failed to check prerequisites');
      return res.json();
    },
    staleTime: 5 * 60_000,
    retry: 1,
  });

  const valid = !!report && Array.isArray(report.checks);
  const requiredFailing = valid ? hasRequiredFailing(report) : false;
  const needsCodingAgent = valid && report.codingAgents?.state === 'none-installed';
  const showCard = requiredFailing || needsCodingAgent || ranThisVisit || targets?.tools?.job.state === 'failed';
  const codingAgents = valid ? report.codingAgents : null;
  const defaultAgent = codingAgents?.state === 'ready' ? findDefaultAgent(codingAgents) : undefined;
  const defaultAgentNotReady = defaultAgent && !defaultAgent.ready ? defaultAgent.shortLabel : null;
  const dockerMissing = valid ? findCheck(report.checks, 'docker')?.found === false : false;
  const terminalsMissing = valid ? findCheck(report.checks, 'tmux')?.found === false : false;

  const recheck = async () => {
    setIsRefreshing(true);
    try {
      const res = await fetch('/api/prerequisites?refresh=1');
      if (res.ok) {
        const json = await res.json();
        queryClient.setQueryData(['prerequisites'], json);
      }
    } finally {
      setIsRefreshing(false);
    }
  };

  return {
    report,
    valid,
    requiredFailing,
    needsCodingAgent,
    showCard,
    defaultAgentNotReady,
    dockerMissing,
    terminalsMissing,
    recheck,
    isRefreshing,
  };
}

export function GetSetUpCard({ onOpenSettings }: { onOpenSettings?: () => void } = {}) {
  const { report, valid: hasValidReport, recheck, isRefreshing } = useGetSetUpReport();
  const { targets } = useSetupInstalls();

  const rows = useMemo(
    () => (hasValidReport && report ? buildRows(report, targets) : []),
    [hasValidReport, report, targets],
  );

  if (!hasValidReport || !report) return null;

  return (
    <section
      data-component="get-set-up-card"
      aria-labelledby="get-set-up-title"
      className="rounded-xl border border-border bg-card p-5 shadow-sm"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 id="get-set-up-title" className="text-sm font-semibold text-foreground">{S.title}</h2>
          <p className="mt-1 text-xs text-muted-foreground">{S.subtitle}</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={() => void recheck()}
            disabled={isRefreshing}
            className="px-3 py-1.5 text-sm font-medium rounded-sm bg-card border border-border text-foreground hover:bg-card-2 disabled:opacity-50 inline-flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            {S.recheck}
          </button>
        </div>
      </div>
      <div className="mt-3 divide-y divide-border">
        {rows.map((row) => (
          <SetUpRow key={row.id} row={row} strings={S} />
        ))}
        {onOpenSettings && <AnywhereSetUpRow setUpLabel={S.setUp} onOpenSettings={onOpenSettings} />}
        {report.memory && (
          <div className="py-2 flex items-center gap-3 min-w-0">
            <span className="w-4 h-4 shrink-0" />
            <span className="flex-1 text-sm text-foreground min-w-0">
              {S.memoryPrefix}{report.memory.availableGb} GB
              {report.memory.low && (
                <span className="block text-xs text-warning-foreground mt-0.5">{S.memoryLow}</span>
              )}
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
