import { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'sonner';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X, Loader2, CheckCircle2, AlertCircle, Sparkles, Terminal, Square, List, RefreshCw } from 'lucide-react';
import { Rnd } from 'react-rnd';
import modal from './shared/Modal.module.css';
import form from './shared/ModalForm.module.css';
import { runIssueStart, type PlanningEvent } from '../lib/issueStart';
import { useDashboardStore } from '../lib/store';
import { Issue } from '../types';
import { XTerminal } from './XTerminal';
import { TasksPanel } from './TasksPanel';
import { useConfirm } from './DialogProvider';
import { PlanSetupScreen, type SetupProgressEvent } from './PlanSetupScreen';
import { PlanStartScreen, type PlanRequest } from './PlanStartScreen';
import { PlanFinishedNote } from './PlanFinishedNote';
import { usePlanningModels } from './usePlanningModels';

interface PlanDialogProps {
  issue: Issue;
  isOpen: boolean;
  onClose: () => void;
  onComplete: () => void;
  onTerminalReleased?: () => void;
}

interface PlanningStatus {
  active: boolean;
  sessionName: string;
  workspacePath?: string;
  error?: string;
  isRemote?: boolean;
  vmName?: string;
  hasPromptFile?: boolean;
  hasStateFile?: boolean;
  hasCompletionMarker?: boolean;
  finished?: boolean;
}

type Step = 'checking' | 'ready' | 'starting' | 'setting-up' | 'planning' | 'error';

/** Why the window shows its error screen, and what to do. */
interface PlanError { text: string; todo?: string }

const PLANNING_STATUSES = ['In Planning', 'Planning', 'Planned', 'Discovery'];

export function PlanDialog({ issue, isOpen, onClose, onComplete, onTerminalReleased }: PlanDialogProps) {
  const [step, setStep] = useState<Step>('checking');
  const [error, setError] = useState<PlanError | null>(null);
  const [minimized, setMinimized] = useState(false);
  const [position, setPosition] = useState({ x: -1, y: -1 }); // -1 means centered
  const [size, setSize] = useState({ width: 900, height: 720 });
  const [showTasksPanel, setShowTasksPanel] = useState(false);
  const [setupSteps, setSetupSteps] = useState<SetupProgressEvent[]>([]);
  const [sessionName, setSessionName] = useState<string | null>(null);
  const [isSetUp, setIsSetUp] = useState(false);
  // What the operator chose: Retry sends the same request again.
  const [request, setRequest] = useState<PlanRequest | null>(null);

  const queryClient = useQueryClient();
  const confirm = useConfirm();

  // Asked for when the window opens, so that the start screen knows the default model when it shows.
  const models = usePlanningModels();

  // `runIssueStart` says in a toast how the start went; this shows its steps. "Start again" in that toast comes through
  // here as well, so every event sets the whole screen.
  const onPlanningEvent = (event: PlanningEvent) => {
    switch (event.type) {
      case 'started':
        // An answer about the planner before this one must not speak for this one.
        void queryClient.resetQueries({ queryKey: ['planningStatus', issue.identifier] });
        setSetupSteps([]);
        setIsSetUp(false);
        setError(null);
        setSessionName(event.sessionName ?? null);
        setStep('setting-up');
        return;
      case 'progress': {
        const { type: _type, ...progress } = event;
        setSetupSteps((prev) => {
          // Match by step number AND label (workspace sub-steps share step 1 but have different labels)
          const same = (s: SetupProgressEvent) => s.step === progress.step && s.label === progress.label;
          return prev.some(same) ? prev.map((s) => (same(s) ? progress : s)) : [...prev, progress];
        });
        return;
      }
      case 'complete':
        if (event.sessionName) setSessionName(event.sessionName);
        void queryClient.invalidateQueries({ queryKey: ['planningStatus', issue.identifier] });
        setIsSetUp(true);
        return;
      case 'error':
        setIsSetUp(false);
        setError(event.problem);
        setStep('error');
    }
  };

  // A short wait lets the user see that every step is done. It ends with the window.
  useEffect(() => {
    if (!isSetUp) return;
    const timer = setTimeout(() => {
      setIsSetUp(false);
      setStep('planning');
    }, 600);
    return () => clearTimeout(timer);
  }, [isSetUp]);

  const startPlanning = (next: PlanRequest) => {
    setRequest(next);
    setSetupSteps([]);
    setIsSetUp(false);
    setSessionName(null);
    setError(null);
    setStep('setting-up');
    void runIssueStart({ queryClient, confirm }, issue.identifier, next, onPlanningEvent);
  };

  const choose = (next: PlanRequest, stay: boolean) => {
    if (stay) {
      startPlanning(next);
      return;
    }
    // The toast goes on without the window.
    onClose();
    void runIssueStart({ queryClient, confirm }, issue.identifier, next);
  };

  // Poll for planning status (active session) or fetch once (viewing completed)
  const statusQuery = useQuery({
    queryKey: ['planningStatus', issue.identifier],
    queryFn: async () => {
      const res = await fetch(`/api/planning/${issue.identifier}/status`);
      if (!res.ok) throw new Error('Failed to get status');
      return res.json() as Promise<PlanningStatus>;
    },
    enabled: step === 'planning',
    refetchInterval: step === 'planning' ? 2000 : false, // Only poll during active session
  });

  // Only the server's word for it: a lost session or a failed read says nothing (PAN-207).
  const finished = step === 'planning' && statusQuery.data?.finished === true;
  // A planner that handed in and is gone leaves a dead terminal: the steps of the plan show instead.
  const plannerGone = finished && statusQuery.data?.active === false;

  // Planning state — drives the "tasks need generation" callout in the footer.
  // Polled while the planning step is open so the callout vanishes the moment
  // tasks exist (whether the agent ran pan plan finalize or the user clicked
  // Generate Tasks here).
  const planningStateQuery = useQuery({
    queryKey: ['planning-state', issue.identifier],
    queryFn: async () => {
      const res = await fetch(`/api/issues/${issue.identifier}/planning-state`);
      if (!res.ok) throw new Error('Failed to fetch planning state');
      return res.json() as Promise<{ hasPlan: boolean; hasTasks: boolean; tasksCount: number }>;
    },
    enabled: step === 'planning',
    refetchInterval: step === 'planning' ? 4000 : false,
  });
  const planningHasPlan = planningStateQuery.data?.hasPlan ?? false;
  const planningHasTasks = planningStateQuery.data?.hasTasks ?? false;
  const tasksNeedGeneration = planningHasPlan && !planningHasTasks;

  const generateTasksMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/issues/${issue.identifier}/generate-tasks`, { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.success === false) {
        throw new Error(body?.error || (body?.errors?.[0] ?? 'Failed to generate tasks'));
      }
      return body as { success: true; created: string[]; count: number };
    },
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: ['planning-state', issue.identifier] });
      await statusQuery.refetch();
      toast.success(`Generated ${data.count} task${data.count === 1 ? '' : 's'} from the xBRIEF plan.`);
    },
    onError: (err: Error) => {
      toast.error(`Generate tasks failed: ${err.message}`);
    },
  });

  // Stop planning mutation - stops agent AND marks planning as complete (changes to "Planned")
  const stopPlanningMutation = useMutation({
    mutationFn: async () => {
      // First stop the planning agent
      const stopRes = await fetch(`/api/planning/${issue.identifier}`, {
        method: 'DELETE',
      });
      if (!stopRes.ok) throw new Error('Failed to stop planning');
      const stopData = await stopRes.json();

      // Then mark planning as complete (changes label from "Planning" to "Planned").
      // skipKill: true because the DELETE above already killed the tmux session —
      // avoid a redundant kill that would always log "no such session" noise.
      const completeRes = await fetch(`/api/issues/${issue.identifier}/complete-planning`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skipKill: true }),
      });
      if (!completeRes.ok) {
        console.warn('Failed to mark planning complete, continuing anyway');
      }
      const completeData = await completeRes.json().catch(() => ({}));

      return { ...stopData, tasksWarning: completeData.tasksWarning ?? null };
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ['issues'] });
      if (data?.tasksWarning) {
        toast.warning(data.tasksWarning, { duration: 10000 });
      }
      onTerminalReleased?.();
      onComplete();
      onClose();
    },
    onError: (err: Error) => {
      console.error('Stop planning failed:', err);
      setError({ text: err.message });
      setStep('error');
    },
  });

  // Abort planning mutation (reverts state to Todo)
  const abortPlanningMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/issues/${issue.identifier}/abort-planning`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deleteWorkspace: false }),
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to abort planning');
      }
      return res.json();
    },
    onSuccess: () => {
      onComplete(); // Refresh the issue list
      onClose();
    },
    onError: (err: Error) => {
      setError({ text: err.message });
    },
  });

  // Track previous issue to detect switches
  const prevIssueRef = useRef<string | null>(null);

  // Reset state when dialog closes/opens OR when switching to a different issue
  useEffect(() => {
    const issueChanged = prevIssueRef.current !== null && prevIssueRef.current !== issue.identifier;
    prevIssueRef.current = issue.identifier;

    if (!isOpen || issueChanged) {
      setStep('checking'); // Start with checking on reopen
      setError(null);
      setMinimized(false);
      setSetupSteps([]);
      setIsSetUp(false);
      setSessionName(null);
      setRequest(null);
    }
    // Dialog is opening - drop the stale answer before checking session status
    if (isOpen) queryClient.resetQueries({ queryKey: ['planningStatus', issue.identifier] });
  }, [isOpen, issue.identifier, queryClient]);

  // Check if planning session already exists when dialog opens
  useEffect(() => {
    if (isOpen && step === 'checking') {
      // Check planning status
      fetch(`/api/planning/${issue.identifier}/status`)
        .then(res => res.json())
        .then((data: PlanningStatus & { planningCompleted?: boolean }) => {
          if (data.active) {
            // Session is running - connect to it directly (skip ready step)
            // Seed the session name so XTerminal mounts immediately without waiting for statusQuery
            if (data.sessionName) setSessionName(data.sessionName);
            setStep('planning');
          } else {
            // No active session - show the planning dialog so the user can resume or start.
            setStep('ready');
          }
        })
        .catch(() => {
          // On error, go to ready
          setStep('ready');
        });
    }
  }, [isOpen, issue.identifier, step]);

  const handleStopPlanning = () => {
    // Transition away from 'planning' step IMMEDIATELY to unmount XTerminal
    // before the API call kills the tmux session. Otherwise the user sees
    // "Connection lost. Reconnecting..." while the mutation runs.
    setStep('starting');  // Reuse starting step as a "completing..." state
    stopPlanningMutation.mutate();
  };

  const handleAbortPlanning = async () => {
    const confirmed = await confirm({
      title: 'Stop Planning',
      message: 'Stop planning and return to Todo?\n\nThis will:\n• Stop the planning agent\n• Move the issue back to "Todo"\n• Keep the workspace (can be deleted separately)\n\nAny planning artifacts in the workspace will be preserved.',
      confirmLabel: 'Stop Planning',
      variant: 'destructive',
    });
    if (confirmed) {
      abortPlanningMutation.mutate();
    }
  };

  // Watch for planning failures via domain events (applied to store by EventRouter).
  // When the store sequence advances, check planning status via REST.
  const storeSequence = useDashboardStore((s) => s.sequence);
  useEffect(() => {
    if (!isOpen || (step !== 'starting' && step !== 'planning')) return;
    // Re-check planning status when new events arrive
    fetch(`/api/planning/${issue.identifier}/status`)
      .then((r) => r.ok ? r.json() : null)
      .then((data) => {
        if (data?.status === 'failed' || data?.error) {
          setError({ text: data.error || 'Planning failed' });
          setStep('error');
        }
      })
      .catch(() => {});
  }, [isOpen, step, issue.identifier, storeSequence]);

  // Escape does what a click does: it leaves the question like the X, and puts a planner that runs aside like the scrim.
  // On `document`, because the drawer behind this window listens on `window` and leaves a handled key alone.
  const asks = step === 'checking' || step === 'ready' || step === 'error';
  useEffect(() => {
    if (!isOpen || minimized) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      if (asks) onClose();
      else setMinimized(true);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isOpen, minimized, asks, onClose]);

  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  useEffect(() => {
    if (!isOpen) return;
    const resize = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [isOpen]);

  if (!isOpen) return null;

  // Fit the available space without losing the desktop size or dragged position on rotation.
  const width = Math.min(size.width, viewport.width);
  const height = Math.min(size.height, viewport.height);
  const x = position.x === -1 ? (viewport.width - width) / 2 : Math.max(0, Math.min(position.x, viewport.width - width));
  const y = position.y === -1 ? (viewport.height - height) / 2 : Math.max(0, Math.min(position.y, viewport.height - height));

  // When minimized, only render the floating bar (no full-screen wrapper)
  if (minimized) {
    return createPortal(
      <div
        data-testid="plan-dialog-minimized"
        className="fixed bottom-4 right-4 z-[100] bg-card rounded-lg shadow-2xl border border-border px-4 py-2 flex items-center gap-3 cursor-pointer hover:bg-popover transition-colors"
        onClick={() => setMinimized(false)}
      >
        <div className="flex h-6 w-6 items-center justify-center rounded border badge-border-signal-review badge-bg-signal-review">
          <Sparkles className="h-3 w-3 text-signal-review-foreground" />
        </div>
        <span className="text-sm text-foreground font-medium">Plan: {issue.identifier}</span>
        {step === 'setting-up' && (
          <>
            <Loader2 className="w-3 h-3 text-signal-review animate-spin" />
            <span className="px-1.5 py-0.5 badge-bg-signal-review text-signal-review-foreground text-xs rounded">Setting up</span>
          </>
        )}
        {finished && (
          <span className="px-1.5 py-0.5 badge-bg-success text-success-foreground text-xs rounded">Finished</span>
        )}
        {step === 'planning' && !finished && (
          <>
            <span className="w-2 h-2 bg-signal-review rounded-full animate-pulse" />
            {statusQuery.data?.isRemote ? (
              <span className="px-1.5 py-0.5 badge-bg-primary text-primary text-xs rounded">Remote</span>
            ) : (
              <span className="px-1.5 py-0.5 bg-muted text-muted-foreground text-xs rounded">Local</span>
            )}
          </>
        )}
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div data-testid="plan-dialog-overlay" role="dialog" aria-modal="true" aria-label={`Plan: ${issue.identifier}`} className="fixed inset-0 z-[100]">
      {/* Backdrop - clicking minimizes instead of closing */}
      <div className="absolute inset-0 bg-[var(--overlay-scrim)] backdrop-blur-sm" onClick={() => setMinimized(true)} />

      {/* Dialog with Rnd for drag/resize */}
      <Rnd
          position={{ x, y }}
          size={{ width, height }}
          onDragStop={(_e, d) => setPosition({ x: d.x, y: d.y })}
          onResizeStop={(_e, _direction, ref, _delta, pos) => {
            setSize({ width: ref.offsetWidth, height: ref.offsetHeight });
            setPosition({ x: pos.x, y: pos.y });
          }}
          minWidth={Math.min(600, viewport.width)}
          minHeight={Math.min(400, viewport.height)}
          maxWidth={viewport.width}
          maxHeight={viewport.height}
          disableDragging={viewport.width < 600}
          bounds="window"
          dragHandleClassName="drag-handle"
          enableResizing={viewport.width >= 600}
        >
          <div className={`${modal.surface} w-full h-full overflow-hidden flex flex-col`}>
            {/* Header - drag handle */}
            <div className="drag-handle flex shrink-0 flex-wrap items-center justify-between gap-2 bg-chrome px-4 py-2 sm:px-6 sm:py-4 border-b border-chrome-border sm:cursor-move">
              <div className="chrome-control flex min-w-0 flex-1 basis-44 items-center gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-accent">
                  <Sparkles className="h-5 w-5 text-primary" />
                </div>
                <div className="min-w-0">
                  <h2 className="truncate font-display text-lg font-semibold text-foreground">Plan: {issue.identifier}</h2>
                  <p className="text-sm text-muted-foreground line-clamp-1">{issue.title}</p>
                </div>
              </div>
              <div className="ml-auto flex flex-wrap justify-end items-center gap-2">
                {step === 'planning' && (
                  <>
                    {finished ? (
                      <span className="chrome-control rounded-md badge-bg-success px-2 py-1 text-xs text-success-foreground">
                        Planning finished
                      </span>
                    ) : (
                      <span className="chrome-control flex items-center gap-1.5 rounded-md bg-accent px-2 py-1 text-xs text-[color:var(--chrome-live-foreground)]">
                        <span className="w-2 h-2 bg-[var(--chrome-live)] rounded-full animate-pulse" />
                        Planning Active
                      </span>
                    )}
                    {statusQuery.data?.isRemote ? (
                      <span className="chrome-control rounded-md px-2 py-1 bg-accent text-xs text-primary" title={statusQuery.data.vmName ? `VM: ${statusQuery.data.vmName}` : undefined}>
                        Remote
                      </span>
                    ) : (
                      <span className="chrome-control rounded-md bg-muted px-2 py-1 text-xs text-foreground">
                        Local
                      </span>
                    )}
                    {!finished && (
                      <button
                        onClick={handleStopPlanning}
                        disabled={stopPlanningMutation.isPending}
                        className={`${form.destructiveButton} chrome-control`}
                        title="Stop the planning agent"
                      >
                        <Square className="w-4 h-4" />
                        Stop
                      </button>
                    )}
                  </>
                )}
                <button
                  onClick={onClose}
                  className="chrome-control p-2 text-muted-foreground hover:text-foreground hover:bg-accent rounded-lg transition-colors focus-visible:ring-2 focus-visible:ring-ring"
                  title="Close (planning continues in background)"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Content */}
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
              {/* Checking step - loading state while checking for active session */}
              {step === 'checking' && (
                <div className="flex-1 flex flex-col items-center justify-center p-8">
                  <Loader2 className="w-12 h-12 text-signal-review animate-spin mb-4" />
                  <p className="text-foreground">
                    {['In Planning', 'Planning', 'Discovery'].includes(issue.status)
                      ? 'Reconnecting to active planning session...'
                      : 'Checking session status...'}
                  </p>
                  <p className="text-muted-foreground text-sm mt-2">
                    {['In Planning', 'Planning', 'Discovery'].includes(issue.status)
                      ? 'Loading terminal for your planning agent'
                      : 'Looking for an existing session'}
                  </p>
                </div>
              )}

              {/* Ready step - start planning */}
              {step === 'ready' && (
                <PlanStartScreen
                  issueId={issue.identifier}
                  inPlanning={PLANNING_STATUSES.includes(issue.status) || (issue.labels?.some((l) => l.toLowerCase() === 'planning') ?? false)}
                  models={models}
                  aborting={abortPlanningMutation.isPending}
                  onAbort={() => void handleAbortPlanning()}
                  onChoose={choose}
                />
              )}

              {/* Starting step — brief transition before SSE connects */}
              {step === 'starting' && (
                <div className="flex-1 flex flex-col items-center justify-center p-8">
                  <Loader2 className="w-12 h-12 text-signal-review animate-spin mb-4" />
                  <p className="text-foreground">Starting planning session...</p>
                  <p className="text-sm text-muted-foreground mt-2">Moving to In Planning, creating workspace, spawning agent</p>
                </div>
              )}

              {/* Setting up step — SSE progress stream */}
              {step === 'setting-up' && (
                <PlanSetupScreen
                  issueIdentifier={issue.identifier}
                  issueTitle={issue.title}
                  steps={setupSteps}
                  error={error?.text}
                />
              )}

              {/* Planning step - active session with web terminal */}
              {step === 'planning' && (
                <>
                  {/* Toggle between terminal and tasks panel */}
                  <div className="relative min-h-40 flex-1 overflow-hidden bg-card">
                    {showTasksPanel || plannerGone ? (
                      <div className="h-full overflow-auto bg-card">
                        <TasksPanel issueId={issue.identifier} />
                      </div>
                    ) : (
                      <>
                        {(sessionName || statusQuery.data?.sessionName) ? (
                          <XTerminal
                            sessionName={(sessionName || statusQuery.data?.sessionName)!}
                            onDisconnect={() => {
                              statusQuery.refetch();
                            }}
                          />
                        ) : (
                          <div className="flex flex-col items-center justify-center h-full gap-2">
                            <Loader2 className="w-5 h-5 animate-spin text-signal-review" />
                            <p className="text-sm text-foreground">Attaching to planning session...</p>
                            <p className="text-xs text-muted-foreground font-mono">planning-{issue.identifier.toLowerCase()}</p>
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  {/* Tasks-needed callout — shown when an xBRIEF plan exists but no tasks were created.
                      Planning isn't truly "done" until tasks exist; this surfaces the action
                      directly in the planning dialog instead of forcing the user to find the
                      Generate Tasks chip on the kanban card. */}
                  {tasksNeedGeneration && (
                    <div className="border-t border-border px-4 py-3 flex flex-wrap items-start gap-3">
                      <AlertCircle className="w-5 h-5 text-warning-foreground mt-0.5 shrink-0" />
                      <div className="flex-1 basis-56 min-w-0">
                        <p className="text-sm font-medium text-state-needs-you">Tasks not yet generated</p>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          An xBRIEF plan exists but no tasks have been created. Generate tasks to finish planning so the Done button unlocks.
                        </p>
                      </div>
                      <button
                        onClick={() => generateTasksMutation.mutate()}
                        disabled={generateTasksMutation.isPending}
                        className="flex items-center gap-1 px-3 py-1.5 ml-auto border badge-border-warning badge-bg-warning text-state-needs-you hover:border-warning text-sm font-medium rounded transition-colors disabled:opacity-50 shrink-0"
                      >
                        {generateTasksMutation.isPending
                          ? <Loader2 className="w-4 h-4 animate-spin" />
                          : <Sparkles className="w-4 h-4" />}
                        Generate Tasks
                      </button>
                    </div>
                  )}

                  {finished && <PlanFinishedNote />}

                  {/* Footer with controls */}
                  <div className="border-t border-border px-4 py-2 flex items-center justify-end sm:justify-between bg-card">
                    <div className="hidden sm:flex items-center gap-2 text-sm text-muted-foreground">
                      <Terminal className="w-4 h-4" />
                      Interactive planning session
                    </div>
                    <div className="flex items-center gap-2">
                      {!plannerGone && (
                        <button
                          onClick={() => setShowTasksPanel(!showTasksPanel)}
                          className={`flex items-center gap-1 px-3 py-1 text-sm rounded transition-colors ${
                            showTasksPanel
                              ? 'badge-bg-signal-review text-signal-review-foreground hover:bg-signal-review/30'
                              : 'bg-popover hover:bg-card text-foreground'
                          }`}
                          title={showTasksPanel ? 'Back to terminal' : 'View xBRIEF tasks and dependency graph'}
                        >
                          <List className="w-4 h-4" />
                          {showTasksPanel ? 'Terminal' : 'Tasks'}
                        </button>
                      )}
                      {/* Not after the handover: this Stop moves the issue back to Todo. */}
                      {!finished && (
                        <button
                          onClick={handleAbortPlanning}
                          disabled={abortPlanningMutation.isPending}
                          className="flex items-center gap-1 px-3 py-1 badge-bg-warning hover:bg-warning/20 text-state-needs-you text-sm rounded transition-colors disabled:opacity-50"
                          title="Stop planning and return to Todo"
                        >
                          <Square className="w-4 h-4" />
                          Stop
                        </button>
                      )}
                      {/* Done appears only when the workspace plan reports completed planning state. Tmux liveness is not consulted — Stop kills the session, Done finalizes the plan. */}
                      {(statusQuery.data && statusQuery.data.hasCompletionMarker) && (
                        <button
                          onClick={() => {
                            stopPlanningMutation.mutate();
                            statusQuery.refetch();
                          }}
                          disabled={stopPlanningMutation.isPending}
                          className="flex items-center gap-1 px-3 py-1 badge-bg-success hover:bg-success/20 text-success-foreground text-sm rounded transition-colors disabled:opacity-50"
                          title="Done - mark planning complete"
                        >
                          <CheckCircle2 className="w-4 h-4" />
                          Done
                        </button>
                      )}
                      {finished && (
                        <button
                          onClick={onClose}
                          className="flex items-center gap-1 px-3 py-1 bg-popover hover:bg-card text-foreground text-sm rounded transition-colors"
                        >
                          Close
                        </button>
                      )}
                    </div>
                  </div>
                </>
              )}

              {/* Error step */}
              {step === 'error' && (
                <div className="flex-1 flex flex-col items-center justify-center p-8">
                  <div className="w-16 h-16 rounded-full badge-bg-destructive flex items-center justify-center mb-4">
                    <AlertCircle className="w-10 h-10 text-destructive" />
                  </div>
                  <h3 className="text-xl font-semibold text-foreground mb-2">Planning Failed</h3>
                  <p className="text-destructive text-center max-w-md mb-2">{error?.text}</p>
                  <p className="text-sm text-muted-foreground text-center max-w-md mb-6">
                    {error?.todo ?? 'You can retry, or abort to return the issue to Todo.'}
                  </p>

                  <div className="flex flex-wrap justify-center gap-3">
                    <button
                      onClick={onClose}
                      className="px-4 py-2 bg-popover hover:bg-card text-foreground rounded-lg transition-colors"
                    >
                      Close
                    </button>
                    <button
                      onClick={handleAbortPlanning}
                      disabled={abortPlanningMutation.isPending}
                      className="flex items-center gap-2 px-4 py-2 badge-bg-warning hover:bg-warning/20 text-state-needs-you rounded-lg transition-colors disabled:opacity-50"
                    >
                      <X className="w-4 h-4" />
                      {abortPlanningMutation.isPending ? 'Aborting...' : 'Abort'}
                    </button>
                    {/* Without a request the window found a planner that another start began: then ask how to plan. */}
                    <button
                      onClick={() => (request ? startPlanning(request) : setStep('ready'))}
                      className="flex items-center gap-2 px-4 py-2 border badge-border-signal-review badge-bg-signal-review hover:border-signal-review text-signal-review-foreground rounded-lg transition-colors"
                    >
                      <RefreshCw className="w-4 h-4" />
                      {request ? 'Retry' : 'Plan again…'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </Rnd>

      {/* TasksDialog removed — Tasks panel is now inline (PAN-417) */}
    </div>,
    document.body,
  );
}
