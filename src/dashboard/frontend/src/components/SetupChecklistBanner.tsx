import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Copy, RefreshCw, X } from 'lucide-react';
import { toast } from 'sonner';
import type { Tab } from './Header';
import { FirstStartLine, firstStartText } from './home/FirstStartLine';
import { SIMPLE_STRINGS } from '../lib/simple/strings';
import { toolAction } from './home/setUpActions';
import type { PrerequisiteCheck, PrerequisitesReport } from './home/setUpReport';
import { SetUpRow } from './home/SetUpRow';
import { useSetupInstalls } from './home/useSetupInstalls';
import { WindowsNotice } from './WindowsNotice';

/**
 * SetupChecklistBanner (PAN-774) — first-run host-tool checklist.
 *
 * Overdeck drives host utilities (tmux, git, node, the Claude Code CLI) that
 * no install flavor bundles. GET /api/prerequisites reports what the SERVER
 * sees on PATH — exactly what spawned sessions will see. The banner appears
 * only while a REQUIRED tool is missing; the expanded checklist also lists
 * optional integrations (gh, Docker, Codex). Each missing tool has one button,
 * the same as on Home's "Get set up" card (PAN-8103, `SetUpRow`).
 *
 * Hidden on the Home tab (PAN-4282 D11) — Home shows the "Get set up" card
 * (GetSetUpCard) instead. While the dashboard installs tools by itself, every
 * page, Home included, shows FirstStartLine in its place (PAN-8103). A Windows
 * server shows WindowsNotice after that line and nothing else, because agents can't start there.
 */

const DISMISS_KEY = 'overdeck-setup-checklist-dismissed';

function ChecklistRow({ check }: { check: PrerequisiteCheck }) {
  const label = [check.name, check.found && check.version, !check.required && '(optional)'].filter(Boolean).join(' ');
  return (
    <SetUpRow
      strings={SIMPLE_STRINGS.setup}
      row={{
        id: check.id,
        done: check.found,
        ...(check.required ? {} : { tone: 'info' as const }),
        label,
        note: check.purpose,
        action: toolAction(check.id),
      }}
    />
  );
}

export function SetupChecklistBanner({ activeTab }: { activeTab?: Tab } = {}) {
  const [expanded, setExpanded] = useState(false);
  const [dismissedSet, setDismissedSet] = useState<string>(() => localStorage.getItem(DISMISS_KEY) ?? '');

  const { targets } = useSetupInstalls();

  const queryClient = useQueryClient();
  const [isRechecking, setIsRechecking] = useState(false);
  const { data: report, isFetching } = useQuery({
    queryKey: ['prerequisites'],
    queryFn: async (): Promise<PrerequisitesReport> => {
      const res = await fetch('/api/prerequisites');
      if (!res.ok) throw new Error('Failed to check prerequisites');
      return res.json();
    },
    staleTime: 5 * 60_000,
    retry: 1,
  });

  // PAN-6151: the server caches the host-tool catalog for five minutes, so
  // Re-check asks for a fresh one; a tool installed a moment ago shows as found.
  // A promise chain, not try/finally: React Compiler skips a component with
  // `try`/`finally` and no `catch`.
  const recheck = () => {
    setIsRechecking(true);
    return fetch('/api/prerequisites?refresh=1')
      .then(async (res) => {
        if (res.ok) queryClient.setQueryData(['prerequisites'], await res.json());
      })
      .catch(() => { /* keep the current report; the next Re-check retries */ })
      .finally(() => setIsRechecking(false));
  };

  const missingRequired = useMemo(
    () => (report?.checks ?? []).filter((check) => check.required && !check.found),
    [report],
  );
  const missingKey = missingRequired.map((check) => check.id).sort().join(',');

  const firstStart = firstStartText(targets, report?.platform);
  if (firstStart) return <FirstStartLine {...firstStart} />;
  if (report?.platform === 'win32') return <WindowsNotice />;
  if (!report || missingRequired.length === 0) return null;
  if (!expanded && dismissedSet === missingKey) return null;
  if (activeTab === 'home') return null;

  const dismiss = () => {
    localStorage.setItem(DISMISS_KEY, missingKey);
    setDismissedSet(missingKey);
    setExpanded(false);
  };

  const copyDiagnostics = async () => {
    try {
      const response = await fetch('/api/diagnostics/setup');
      if (!response.ok) throw new Error('Diagnostics request failed');
      const diagnostics = await response.json() as { markdown?: string };
      if (!diagnostics.markdown) throw new Error('Diagnostics report was empty');
      await navigator.clipboard.writeText(diagnostics.markdown);
      toast.success('Diagnostics copied');
    } catch {
      toast.error('Could not copy diagnostics');
    }
  };

  return (
    <div className="bg-warning/8 border-b border-warning/32 shrink-0">
      <div className="px-4 py-3 flex items-center gap-3">
        <AlertTriangle className="w-5 h-5 text-warning-foreground shrink-0" />
        <p className="text-sm font-medium text-warning-foreground flex-1 min-w-0">
          Finish setting up Overdeck — missing required {missingRequired.length === 1 ? 'tool' : 'tools'}:{' '}
          <span className="font-mono">{missingRequired.map((check) => check.id).join(', ')}</span>. Agents cannot
          start until {missingRequired.length === 1 ? 'it is' : 'they are'} installed.
        </p>
        <button
          onClick={() => setExpanded((value) => !value)}
          className="px-3 py-1.5 text-sm font-medium rounded-sm bg-warning/8 border border-warning/32 text-warning-foreground hover:bg-warning/16 shrink-0"
        >
          {expanded ? 'Hide checklist' : 'Show checklist'}
        </button>
        <button
          onClick={dismiss}
          className="p-1.5 rounded-sm text-muted-foreground hover:text-foreground hover:bg-card-2 shrink-0"
          aria-label="Dismiss setup checklist"
          title="Dismiss (reappears if the missing set changes)"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
      {expanded && (
        <div className="px-4 pb-3">
          <div className="bg-card border border-border rounded-sm px-4 py-2 divide-y divide-border">
            {report.checks.map((check) => (
              <ChecklistRow key={check.id} check={check} />
            ))}
          </div>
          <div className="mt-2 flex items-center gap-2">
            <button
              onClick={() => void recheck()}
              disabled={isFetching || isRechecking}
              className="px-3 py-1.5 text-sm font-medium rounded-sm bg-card border border-border text-foreground hover:bg-card-2 disabled:opacity-50 inline-flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isFetching || isRechecking ? 'animate-spin' : ''}`} />
              Re-check
            </button>
            <button
              onClick={() => void copyDiagnostics()}
              className="px-3 py-1.5 text-sm font-medium rounded-sm bg-card border border-border text-foreground hover:bg-card-2 inline-flex items-center gap-1.5"
            >
              <Copy className="w-3.5 h-3.5" />
              Copy diagnostics
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
