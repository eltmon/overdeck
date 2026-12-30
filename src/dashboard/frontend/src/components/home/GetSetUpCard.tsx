import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { useUiMode } from '../../lib/simple/uiMode';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { AnywhereSetUpRow } from './AnywhereSetUpRow';
import { SetUpRow, type SetUpRowData, type SetUpRowStrings } from './SetUpRow';
import { useSetupInstalls } from './useSetupInstalls';
import {
  installHintFor,
  type PrerequisiteCheck,
  type PrerequisitesReport,
} from '../SetupChecklistBanner';

/**
 * GetSetUpCard (PAN-4282 D7, D8, D10) — the Home-page "Get set up" checklist.
 *
 * Never blocks. Set up installs what Overdeck can install without elevated
 * rights (Herdr; tmux and gh through Homebrew; socat) as a job on the server
 * (PAN-6557, `useSetupInstalls`). A step it cannot do itself shows a copyable
 * command and the reason. Shares the `['prerequisites']` query key
 * with SetupChecklistBanner (D10) so a Re-check here also updates the banner
 * on other tabs, and vice versa.
 */

interface AuthCheck {
  ok: boolean;
  detail: string;
}

interface GhLoginCheck {
  installed: boolean;
  ok: boolean;
}

interface BackendCheck {
  name: 'herdr' | 'tmux';
  available: boolean;
  reason: string | null;
}

interface MemoryCheck {
  availableGb: number;
  warnGb: number;
  low: boolean;
}

/** PAN-6073: Linux only; the rows show only while agent isolation will be used (`inUse`). */
interface IsolationCheck {
  inUse: boolean;
  ready: boolean;
  bubblewrap: { found: boolean; command: string | null };
  socat: { ready: boolean; command: string | null };
}

/** PAN-6202: mirrors CodingAgentStatus in src/lib/coding-agent-readiness.ts. */
export interface CodingAgentStatus {
  harness: string;
  label: string;
  shortLabel: string;
  prerequisiteId: string;
  installed: boolean;
  signIn: 'ok' | 'missing' | 'unchecked';
  signInDetail: string | null;
  signInCommands: string[];
  signInHint: string | null;
  ready: boolean;
}

/** PAN-6202: mirrors CodingAgentsReport in src/lib/coding-agent-readiness.ts. */
export interface CodingAgentsReport {
  state: 'ready' | 'needs-sign-in' | 'none-installed';
  defaultModel: string | null;
  defaultHarness: string | null;
  signInHarness: string | null;
  agents: CodingAgentStatus[];
}

/** Catalog ids whose install commands the card offers when no coding agent is installed (PAN-6202 D9). */
const SUGGESTED_CODING_AGENT_IDS = ['claude', 'codex', 'pi', 'opencode'];

export interface GetSetUpReport extends PrerequisitesReport {
  auth?: { claude: AuthCheck; gh: GhLoginCheck };
  backend?: BackendCheck;
  memory?: MemoryCheck | null;
  isolation?: IsolationCheck | null;
  /** PAN-6202: absent or null (older server, failed check) shows no coding-agent rows. */
  codingAgents?: CodingAgentsReport | null;
}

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
  reasonSignIn: string;
  reasonChooseAgent: string;
  reasonDockerDesktop: string;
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

/** PAN-6202: the sign-in row (for the sign-in harness) and the coding-agent row. */
function codingAgentRows(
  report: GetSetUpReport,
  strings: SetupStrings,
  platform: string,
  simple: boolean,
): SetUpRowData[] {
  const codingAgents = report.codingAgents;
  if (!codingAgents) return [];
  const rows: SetUpRowData[] = [];

  const signInAgent = codingAgents.agents.find((agent) => agent.harness === codingAgents.signInHarness);
  if (signInAgent) {
    const name = agentName(signInAgent, simple);
    const done = signInAgent.signIn !== 'missing';
    const doneLabel = signInAgent.signIn === 'ok' ? strings.signInDone : strings.agentInstalled;
    rows.push({
      id: 'sign-in',
      done,
      label: done
        ? doneLabel.replace('{name}', name)
        : signInAgent.signInHint ?? strings.signInTodo.replace('{name}', name),
      commands: done ? [] : signInAgent.signInCommands,
      reason: strings.reasonSignIn,
    });
  }

  const readyNames = codingAgents.agents
    .filter((agent) => agent.ready)
    .map((agent) => agentName(agent, simple))
    .join(', ');
  const defaultAgent = findDefaultAgent(codingAgents);
  if (codingAgents.state === 'none-installed') {
    rows.push({
      id: 'coding-agent',
      done: false,
      tone: 'info',
      label: strings.codingAgentNone,
      commands: SUGGESTED_CODING_AGENT_IDS.flatMap((id) => {
        const check = findCheck(report.checks, id);
        return check ? [installHintFor(check, platform)] : [];
      }),
      reason: strings.reasonChooseAgent,
    });
  } else if (codingAgents.state === 'ready' && defaultAgent && !defaultAgent.installed) {
    const check = findCheck(report.checks, defaultAgent.prerequisiteId);
    rows.push({
      id: 'coding-agent',
      done: false,
      label: strings.defaultAgentNotInstalled
        .replace('{name}', agentName(defaultAgent, simple))
        .replace('{names}', readyNames),
      commands: check ? [installHintFor(check, platform)] : [],
      reason: strings.reasonChooseAgent,
    });
  } else if (codingAgents.state === 'ready') {
    rows.push({
      id: 'coding-agent',
      done: true,
      label: strings.codingAgentReady.replace('{names}', readyNames),
      commands: [],
    });
  }

  return rows;
}

function buildRows(
  report: GetSetUpReport,
  strings: SetupStrings,
  platform: string,
  simple: boolean,
): SetUpRowData[] {
  const rows: SetUpRowData[] = codingAgentRows(report, strings, platform, simple);

  if (report.auth) {
    const { gh } = report.auth;
    const ghCheck = findCheck(report.checks, 'gh');
    const row = { id: 'github', done: gh.ok, label: gh.ok ? strings.githubDone : strings.githubTodo };
    rows.push(
      gh.installed || !ghCheck
        ? { ...row, commands: ['gh auth login'], reason: strings.reasonSignIn }
        : { ...row, commands: [installHintFor(ghCheck, platform)], install: 'gh' },
    );
  }

  if (report.backend && report.backend.name !== 'tmux') {
    const herdrCheck = findCheck(report.checks, 'herdr');
    const { available } = report.backend;
    rows.push({
      id: 'agents',
      done: available,
      label: available ? strings.agentsDone : strings.agentsTodo,
      commands: available || !herdrCheck ? [] : [installHintFor(herdrCheck, platform)],
      install: 'herdr',
    });
  }

  const tmuxCheck = findCheck(report.checks, 'tmux');
  if (tmuxCheck) {
    rows.push({
      id: 'terminals',
      done: tmuxCheck.found,
      label: tmuxCheck.found ? strings.terminalsDone : strings.terminalsTodo,
      commands: tmuxCheck.found ? [] : [installHintFor(tmuxCheck, platform)],
      install: 'tmux',
    });
  }

  // PAN-6073: bubblewrap needs a sudo password, which the dashboard cannot ask for.
  const isolation = report.isolation;
  if (isolation?.inUse) {
    rows.push({
      id: 'bubblewrap',
      done: isolation.bubblewrap.found,
      label: isolation.bubblewrap.found ? strings.bubblewrapDone : strings.bubblewrapTodo,
      commands: isolation.bubblewrap.found || !isolation.bubblewrap.command ? [] : [isolation.bubblewrap.command],
      reason: strings.reasonNeedsAdmin,
    });
    rows.push({
      id: 'socat',
      done: isolation.socat.ready,
      label: isolation.socat.ready ? strings.socatDone : strings.socatTodo,
      commands: isolation.socat.ready || !isolation.socat.command ? [] : [isolation.socat.command],
      install: 'socat',
    });
  }

  const dockerCheck = findCheck(report.checks, 'docker');
  if (dockerCheck) {
    rows.push({
      id: 'docker',
      done: dockerCheck.found,
      label: dockerCheck.found ? strings.dockerDone : strings.dockerTodo,
      commands: dockerCheck.found ? [] : [installHintFor(dockerCheck, platform)],
      reason: platform === 'linux' ? strings.reasonNeedsAdmin : strings.reasonDockerDesktop,
    });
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
  const { ranThisVisit } = useSetupInstalls();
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
  const showCard = requiredFailing || needsCodingAgent || ranThisVisit;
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
  const [expandedRows, setExpandedRows] = useState<ReadonlySet<string>>(new Set());
  const { report, valid: hasValidReport, recheck, isRefreshing } = useGetSetUpReport();
  const { targets, requestErrors, install } = useSetupInstalls();

  const rows = useMemo(
    () => (hasValidReport && report ? buildRows(report, strings, report.platform, simple) : []),
    [hasValidReport, report, strings, simple],
  );

  if (!hasValidReport || !report) return null;

  const toggleRow = (id: string) => {
    setExpandedRows((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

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
          <SetUpRow
            key={row.id}
            row={row}
            strings={strings}
            status={row.install && targets ? targets[row.install] : null}
            requestError={row.install && requestErrors[row.install]}
            expanded={expandedRows.has(row.id)}
            onToggle={() => toggleRow(row.id)}
            onInstall={install}
          />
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
