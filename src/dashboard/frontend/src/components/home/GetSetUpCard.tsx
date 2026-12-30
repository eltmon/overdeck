import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { useUiMode } from '../../lib/simple/uiMode';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { AnywhereSetUpRow } from './AnywhereSetUpRow';
import { SetUpRow, type SetUpRowData, type SetUpRowStrings } from './SetUpRow';
import { useSetupInstalls, type SetupInstallTargets } from './useSetupInstalls';
import type { SetupTerminal } from './useSetupTerminals';
import { toolAction } from './setUpActions';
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
const SUGGESTED_CODING_AGENT_IDS = ['claude', 'codex', 'pi', 'opencode'] as const;

interface SetupStrings extends SetUpRowStrings {
  title: string;
  subtitle: string;
  recheck: string;
  signInDone: string;
  signInTodo: string;
  agentInstalled: string;
  codingAgentReady: string;
  codingAgentNone: string;
  defaultAgentNotInstalled: string;
  defaultAgentMissing: string;
  githubDone: string;
  githubTodo: string;
  agentsDone: string;
  agentsTodo: string;
  terminalsDone: string;
  terminalsTodo: string;
  dockerDone: string;
  dockerTodo: string;
  bubblewrapDone: string;
  bubblewrapTodo: string;
  socatDone: string;
  socatTodo: string;
  memoryPrefix: string;
  memoryLow: string;
  toolsTodo: string;
  asksForPassword: string;
}

const ADVANCED_SETUP_STRINGS: SetupStrings = {
  ...SIMPLE_STRINGS.setup,
  signInTodo: 'Log in to {name}',
  githubTodo: 'Log in to the GitHub CLI (gh)',
  agentsDone: 'Herdr is ready',
  agentsTodo: 'Herdr is not ready',
  terminalsDone: 'tmux is installed',
  terminalsTodo: 'Install tmux (plain terminals)',
  dockerDone: 'Docker is installed',
  dockerTodo: 'Docker (optional)',
  bubblewrapDone: 'bubblewrap is installed (agent isolation)',
  bubblewrapTodo: 'Install bubblewrap (agent isolation)',
  socatDone: 'socat is installed (agent isolation)',
  socatTodo: 'Install socat (agent isolation)',
};

function findCheck(checks: PrerequisiteCheck[], id: string): PrerequisiteCheck | undefined {
  return checks.find((check) => check.id === id);
}

/** Simple mode names a coding agent by its short label, Advanced by its full label. */
function agentName(agent: CodingAgentStatus, simple: boolean): string {
  return simple ? agent.shortLabel : agent.label;
}

/** The coding agent the default model runs on, when it is one Overdeck checks. */
export function findDefaultAgent(codingAgents: CodingAgentsReport): CodingAgentStatus | undefined {
  return codingAgents.agents.find((agent) => agent.harness === codingAgents.defaultHarness);
}

const isSetupTerminal = (id: string): id is SetupTerminal => ['claude', 'codex', 'grok', 'agy', 'pi'].includes(id);

/** PAN-6202: the sign-in row (for the sign-in harness) and the coding-agent rows. */
function codingAgentRows(
  report: GetSetUpReport,
  strings: SetupStrings,
  simple: boolean,
  targets: SetupInstallTargets | null,
): SetUpRowData[] {
  const codingAgents = report.codingAgents;
  if (!codingAgents) return [];
  const rows: SetUpRowData[] = [];

  const signInAgent = codingAgents.agents.find((agent) => agent.harness === codingAgents.signInHarness);
  if (signInAgent) {
    const name = agentName(signInAgent, simple);
    const done = signInAgent.signIn !== 'missing';
    const doneLabel = signInAgent.signIn === 'ok' ? strings.signInDone : strings.agentInstalled;
    const id = signInAgent.prerequisiteId;
    // Without a login command the key goes into Settings, and the hint says which one.
    const terminal = signInAgent.signInCommands.length > 0 && isSetupTerminal(id) ? id : null;
    rows.push({
      id: 'sign-in',
      done,
      label: done
        ? doneLabel.replace('{name}', name)
        : terminal ? strings.signInTodo.replace('{name}', name) : signInAgent.signInHint ?? strings.signInTodo.replace('{name}', name),
      action: terminal ? { kind: 'terminal', terminal, button: 'signIn' } : { kind: 'settings', section: 'providers' },
    });
  }

  const readyNames = codingAgents.agents
    .filter((agent) => agent.ready)
    .map((agent) => agentName(agent, simple))
    .join(', ');
  const defaultAgent = findDefaultAgent(codingAgents);
  const noneInstalled = codingAgents.state === 'none-installed';
  if (noneInstalled) rows.push({ id: 'coding-agent', done: false, tone: 'info', label: strings.codingAgentNone });
  for (const id of SUGGESTED_CODING_AGENT_IDS) {
    const agent = codingAgents.agents.find(({ prerequisiteId }) => prerequisiteId === id);
    // An install that was started keeps its row when another agent is ready first.
    const started = !['idle', 'succeeded'].includes(targets?.[id]?.job.state ?? 'idle');
    if (agent && !agent.installed && (noneInstalled || started)) {
      rows.push({ id: `install-${id}`, done: false, tone: 'info', label: agentName(agent, simple), action: toolAction(id) });
    }
  }
  if (codingAgents.state === 'ready' && defaultAgent && !defaultAgent.installed) {
    rows.push({
      id: 'coding-agent',
      done: false,
      label: strings.defaultAgentNotInstalled
        .replace('{name}', agentName(defaultAgent, simple))
        .replace('{names}', readyNames),
      action: toolAction(defaultAgent.prerequisiteId),
    });
  } else if (codingAgents.state === 'ready') {
    rows.push({ id: 'coding-agent', done: true, label: strings.codingAgentReady.replace('{names}', readyNames) });
  }

  return rows;
}

function buildRows(
  report: GetSetUpReport,
  strings: SetupStrings,
  simple: boolean,
  targets: SetupInstallTargets | null,
): SetUpRowData[] {
  const rows: SetUpRowData[] = [];

  // PAN-8103: the dashboard gets these by itself; the row shows what is missing, a wait and a failure.
  const missingTools = ['node', 'git', 'jq'].flatMap((id) => {
    const check = findCheck(report.checks, id);
    return check && !check.found ? [check.name] : [];
  });
  const toolsJob = targets?.tools?.job;
  if (missingTools.length > 0 || toolsJob?.state === 'waiting' || toolsJob?.state === 'failed') {
    rows.push({
      id: 'tools',
      done: false,
      label: missingTools.length > 0 ? `${strings.toolsTodo}: ${missingTools.join(', ')}` : strings.toolsTodo,
      action: { kind: 'install', target: 'tools', button: 'install' },
    });
  }

  rows.push(...codingAgentRows(report, strings, simple, targets));

  if (report.auth) {
    const { gh } = report.auth;
    rows.push({
      id: 'github',
      done: gh.ok,
      label: gh.ok ? strings.githubDone : strings.githubTodo,
      action: gh.installed ? { kind: 'terminal', terminal: 'gh', button: 'signIn' } : toolAction('gh'),
    });
  }

  if (report.backend && report.backend.name !== 'tmux') {
    const { available } = report.backend;
    rows.push({ id: 'agents', done: available, label: available ? strings.agentsDone : strings.agentsTodo, action: toolAction('herdr') });
  }

  const tmuxCheck = findCheck(report.checks, 'tmux');
  if (tmuxCheck) {
    const { found } = tmuxCheck;
    rows.push({ id: 'terminals', done: found, label: found ? strings.terminalsDone : strings.terminalsTodo, action: toolAction('tmux') });
  }

  // PAN-6073: bubblewrap comes from the system's package manager, which asks for the user's password.
  const isolation = report.isolation;
  if (isolation?.inUse) {
    rows.push({
      id: 'bubblewrap',
      done: isolation.bubblewrap.found,
      label: isolation.bubblewrap.found ? strings.bubblewrapDone : strings.bubblewrapTodo,
      note: strings.asksForPassword,
      action: { kind: 'terminal', terminal: 'bubblewrap', button: 'setUp' },
    });
    rows.push({
      id: 'socat',
      done: isolation.socat.ready,
      label: isolation.socat.ready ? strings.socatDone : strings.socatTodo,
      action: { kind: 'install', target: 'socat', button: 'install' },
    });
  }

  const dockerCheck = findCheck(report.checks, 'docker');
  if (dockerCheck) {
    const { found } = dockerCheck;
    rows.push({ id: 'docker', done: found, label: found ? strings.dockerDone : strings.dockerTodo, action: toolAction('docker') });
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
  /** The query returned a report with a checks list, from a server that is not on Windows. */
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
  const simple = useUiMode((state) => state.mode) === 'simple';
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

  // PAN-8129: agents can't start on a Windows server, so Home offers no setup and claims none.
  const valid = !!report && Array.isArray(report.checks) && report.platform !== 'win32';
  const requiredFailing = valid ? hasRequiredFailing(report) : false;
  const needsCodingAgent = valid && report.codingAgents?.state === 'none-installed';
  const showCard = requiredFailing || needsCodingAgent || ranThisVisit || targets?.tools?.job.state === 'failed';
  const codingAgents = valid ? report.codingAgents : null;
  const defaultAgent = codingAgents?.state === 'ready' ? findDefaultAgent(codingAgents) : undefined;
  const defaultAgentNotReady = defaultAgent && !defaultAgent.ready ? agentName(defaultAgent, simple) : null;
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
  const mode = useUiMode((state) => state.mode);
  const simple = mode === 'simple';
  const strings = simple ? SIMPLE_STRINGS.setup : ADVANCED_SETUP_STRINGS;
  const { report, valid: hasValidReport, recheck, isRefreshing } = useGetSetUpReport();
  const { targets } = useSetupInstalls();

  const rows = useMemo(
    () => (hasValidReport && report ? buildRows(report, strings, simple, targets) : []),
    [hasValidReport, report, strings, simple, targets],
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
          <h2 id="get-set-up-title" className="text-sm font-semibold text-foreground">{strings.title}</h2>
          <p className="mt-1 text-xs text-muted-foreground">{strings.subtitle}</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={() => void recheck()}
            disabled={isRefreshing}
            className="px-3 py-1.5 text-sm font-medium rounded-sm bg-card border border-border text-foreground hover:bg-card-2 disabled:opacity-50 inline-flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            {strings.recheck}
          </button>
        </div>
      </div>
      <div className="mt-3 divide-y divide-border">
        {rows.map((row) => (
          <SetUpRow key={row.id} row={row} strings={strings} />
        ))}
        {onOpenSettings && <AnywhereSetUpRow setUpLabel={strings.setUp} onOpenSettings={onOpenSettings} />}
        {report.memory && (
          <div className="py-2 flex items-center gap-3 min-w-0">
            <span className="w-4 h-4 shrink-0" />
            <span className="flex-1 text-sm text-foreground min-w-0">
              {strings.memoryPrefix}{report.memory.availableGb} GB
              {report.memory.low && (
                <span className="block text-xs text-warning-foreground mt-0.5">{strings.memoryLow}</span>
              )}
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
