/**
 * The restart-recovery dialog (PAN-5803, FR-10, FR-11; approved mockup
 * `.tmp/pan-5803-mockup`). It shows the sessions a terminal-backend restart,
 * `pan shutdown` or an unclean dashboard restart left stopped, grouped by
 * project, every item checked to start.
 *
 * - Offer phase: Resume N selected (Enter), Resume all N, Resume none (drops
 *   the offer) and Later. Later, X, Escape and a scrim click close the dialog
 *   and keep the Needs-you row.
 * - Running: Stop after current, and Hide, keep running.
 * - Done: Retry failed (when a failed item is still offered) and Close.
 *
 * Nothing resumes by itself: the buttons are the only trigger (NFR-4).
 * Closing or acting marks the incident seen, so it opens by itself once per
 * incident (D-9); the top bar's Resume control (PAN-6011) and the Needs-you
 * card's Review… button reopen it.
 *
 * `RestartRecoveryDialogHost` is mounted once in main.tsx. Its query shares
 * `useDecisions`' key, so the dialog adds no polling.
 */
import { Component, useEffect, useId, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, ChevronDown, MessageCircle, X } from 'lucide-react';
import { toast } from 'sonner';
import type {
  BackendRestartAgent,
  BackendRestartCause,
  BackendRestartConversation,
  BackendRestartRecoverySnapshot,
  BackendRestartResumeResult,
} from '@overdeck/contracts';

import {
  BACKEND_RESTART_RECOVERY_QUERY_KEY,
  fetchBackendRestartRecovery,
  postBackendRestartRecovery,
  type RestartRecoverySelection,
} from '../lib/backendRestartRecovery';
import { CAUSE_BADGE, formatClock, formatStamp } from '../lib/restartRecoveryCopy';
import {
  deselectedFor,
  incidentIdOf,
  isIncidentSeen,
  markIncidentSeen,
  useRestartRecoveryDialogStore,
} from '../lib/restartRecoveryDialogStore';
import { selectIssues, useDashboardStore } from '../lib/store';
import type { Issue } from '../types';
import { findListedIssue } from './issue-view/useIssueRecord';
import { Modal } from './shared/Modal';
import styles from './RestartRecoveryDialog.module.css';

type Kind = 'conversation' | 'agent';

export interface RecoveryItem {
  /** `${kind}:${id}`: conversation names and agent ids never collide. */
  key: string;
  kind: Kind;
  /** Conversation name or agent id, as the server knows it. */
  id: string;
  title: string;
  issueId: string | null;
  sub: string;
  projectKey: string | null;
  projectName: string | null;
  lastActivityAt: string | null;
}

export interface RecoveryGroup {
  key: string;
  projectKey: string | null;
  name: string;
  items: RecoveryItem[];
}

const NO_PROJECT = 'No project';

function conversationItem(conversation: BackendRestartConversation): RecoveryItem {
  return {
    key: `conversation:${conversation.name}`,
    kind: 'conversation',
    id: conversation.name,
    title: conversation.title || conversation.name,
    issueId: null,
    sub: [conversation.session ?? `conv-${conversation.name}`, conversation.harness, conversation.model].filter(Boolean).join(' · '),
    projectKey: conversation.projectKey ?? null,
    projectName: conversation.projectName ?? null,
    lastActivityAt: conversation.lastActivityAt ?? null,
  };
}

function agentItem(agent: BackendRestartAgent, issueTitle: string | null): RecoveryItem {
  return {
    key: `agent:${agent.id}`,
    kind: 'agent',
    id: agent.id,
    title: issueTitle ?? (agent.issueId ? 'work agent' : agent.label),
    issueId: agent.issueId,
    sub: [agent.session ?? agent.id, agent.role ?? 'work', agent.harness, agent.model].filter(Boolean).join(' · '),
    projectKey: agent.projectKey ?? null,
    projectName: agent.projectName ?? null,
    lastActivityAt: agent.lastActivityAt ?? null,
  };
}

const activityMs = (item: RecoveryItem) => (item.lastActivityAt ? Date.parse(item.lastActivityAt) || 0 : 0);

/**
 * Groups by project, sorted by project name with "No project" last (D-15).
 * Within a group conversations come first, then agents, newest activity first.
 */
export function groupRecoveryItems(items: readonly RecoveryItem[]): RecoveryGroup[] {
  const groups = new Map<string, RecoveryGroup>();
  for (const item of items) {
    const key = item.projectKey ?? '';
    let group = groups.get(key);
    if (!group) {
      group = { key: key || '__none', projectKey: item.projectKey, name: item.projectKey ? (item.projectName || item.projectKey) : NO_PROJECT, items: [] };
      groups.set(key, group);
    }
    group.items.push(item);
  }
  for (const group of groups.values()) {
    group.items.sort((a, b) => (a.kind === b.kind ? activityMs(b) - activityMs(a) : a.kind === 'conversation' ? -1 : 1));
  }
  return [...groups.values()].sort((a, b) => {
    if (!a.projectKey !== !b.projectKey) return a.projectKey ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** The loss time is null once a run has emptied the offer; the copy then names no time. */
function causeCopy(cause: BackendRestartCause, lostAt: string | null, count: number): { title: string; description: string } {
  const clock = formatClock(lostAt);
  const at = clock ? ` at ${clock}` : '';
  if (cause === 'reboot') {
    return {
      title: 'Resume what was running before the restart?',
      description: `Overdeck went down${at} without a clean shutdown (a host reboot, an out-of-memory kill or a crash). These ${count} were writing transcripts in the 10 minutes before it went down. Nothing resumes by itself.`,
    };
  }
  if (cause === 'shutdown') {
    return {
      title: 'Resume what pan shutdown stopped?',
      description: `pan shutdown${at} stopped these ${count}: the conversations that were mid-turn, the Flywheel, and every work agent. Nothing resumes by itself.`,
    };
  }
  return {
    title: 'Resume sessions Herdr did not bring back?',
    description: `Herdr restarted${at} and these ${count} sessions did not come back with it. Nothing resumes by itself.`,
  };
}

function pressureLine(pressure: BackendRestartRecoverySnapshot['pressure']): { text: string; dot: string } {
  if (!pressure) return { text: 'pressure not measured yet', dot: styles.dot };
  const gb = `${(pressure.availableBytes / 1024 ** 3).toFixed(1)} GB available · `;
  if (pressure.band === 'ok') return { text: `${gb}pressure low · admitting`, dot: `${styles.dot} ${styles.dotOk}` };
  if (pressure.band === 'soft') return { text: `${gb}pressure high · holding`, dot: styles.dot };
  return { text: `${gb}pressure critical · shedding`, dot: `${styles.dot} ${styles.dotStuck}` };
}

function Checkbox({ checked, indeterminate = false, disabled, label, onChange }: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  label?: string;
  onChange: () => void;
}) {
  return (
    <input
      type="checkbox"
      className={styles.cb}
      checked={checked}
      disabled={disabled}
      aria-label={label}
      ref={(element) => {
        if (element) element.indeterminate = indeterminate;
      }}
      onChange={onChange}
    />
  );
}

type Status = { label: string; tone: string } | null;

function statusOf(item: RecoveryItem, run: NonNullable<BackendRestartRecoverySnapshot['run']>, inRun: ReadonlySet<string>, results: ReadonlyMap<string, BackendRestartResumeResult>, waitingKey: string | null): Status {
  if (!inRun.has(item.key)) return null;
  const result = results.get(item.id);
  if (result?.outcome === 'resumed') return { label: 'Resumed', tone: styles.done };
  if (result?.outcome === 'failed') return { label: 'Failed', tone: styles.stuck };
  if (result) return { label: 'Skipped', tone: styles.wait };
  if (run.state === 'running' && run.current === item.id) return { label: 'Resuming', tone: styles.live };
  if (waitingKey === item.key) return { label: 'Waiting for pressure', tone: styles.wait };
  return run.state === 'running' ? { label: 'Queued', tone: styles.wait } : { label: 'Not started', tone: styles.wait };
}

function resultReason(result: BackendRestartResumeResult | undefined): string | null {
  if (!result) return null;
  if (result.outcome === 'already-running') return 'already running';
  return result.outcome === 'resumed' ? null : (result.reason ?? null);
}

/** Show the last run's results on open when one of its failures is still offered. */
function hasOfferedFailure(snapshot: BackendRestartRecoverySnapshot): boolean {
  const offered = new Set([...snapshot.conversations.map((c) => c.name), ...(snapshot.agents ?? []).map((a) => a.id)]);
  return snapshot.run?.results.some((result) => result.outcome === 'failed' && offered.has(result.name)) ?? false;
}

export function RestartRecoveryDialog({ snapshot, onClose }: { snapshot: BackendRestartRecoverySnapshot; onClose: () => void }) {
  const queryClient = useQueryClient();
  const headingId = useId();
  const descriptionId = useId();
  const issues = useDashboardStore(selectIssues) as readonly Issue[];
  const incident = incidentIdOf(snapshot);
  const selectionKey = incident ?? 'no-incident';
  const deselected = useRestartRecoveryDialogStore((s) => deselectedFor(s, selectionKey));
  function setDeselected(next: ReadonlySet<string>) {
    useRestartRecoveryDialogStore.getState().setDeselected(selectionKey, next);
  }
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [showResults, setShowResults] = useState(() => snapshot.run?.state === 'running' || hasOfferedFailure(snapshot));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = snapshot.run;
  const running = run?.state === 'running';
  // A run seen in progress keeps its results on screen when it finishes.
  if (running && !showResults) setShowResults(true);
  const phase: 'offer' | 'running' | 'done' = running ? 'running' : run && showResults ? 'done' : 'offer';

  const issueTitle = (issueId: string | null) => (issueId ? findListedIssue(issues, issueId)?.title ?? null : null);
  const offerItems = [
    ...snapshot.conversations.map(conversationItem),
    ...(snapshot.agents ?? []).map((agent) => agentItem(agent, issueTitle(agent.issueId))),
  ];
  const runItems = run ? [
    ...(run.conversations ?? []).map(conversationItem),
    ...(run.agents ?? []).map((agent) => agentItem(agent, issueTitle(agent.issueId))),
  ] : [];
  const inRun = new Set(runItems.map((item) => item.key));
  const listItems = phase === 'offer' ? offerItems : [...runItems, ...offerItems.filter((item) => !inRun.has(item.key))];
  const groups = groupRecoveryItems(listItems);

  const selected = offerItems.filter((item) => !deselected.has(item.key));
  const selectedCount = selected.length;
  const total = offerItems.length;
  const copy = causeCopy(snapshot.cause, snapshot.lostAt, phase === 'offer' ? total : listItems.length);

  const results = new Map((run?.results ?? []).map((result) => [result.name, result]));
  const waitingKey = running && run?.waitingForPressure
    ? runItems.find((item) => !results.has(item.id) && run.current !== item.id)?.key ?? null
    : null;
  const failedOffered = offerItems.filter((item) => results.get(item.id)?.outcome === 'failed');

  function toggle(keys: readonly string[], on: boolean) {
    const current = deselectedFor(useRestartRecoveryDialogStore.getState(), selectionKey);
    const next = new Set(current);
    for (const key of keys) {
      if (on) next.delete(key);
      else next.add(key);
    }
    setDeselected(next);
  }

  async function post(action: 'resume-all' | 'dismiss' | 'stop', selection?: RestartRecoverySelection): Promise<boolean> {
    setSending(true);
    const failure = await postBackendRestartRecovery(action, selection);
    setError(failure);
    await queryClient.invalidateQueries({ queryKey: BACKEND_RESTART_RECOVERY_QUERY_KEY });
    setSending(false);
    return failure === null;
  }

  function selectionOf(items: readonly RecoveryItem[]): RestartRecoverySelection {
    return {
      conversations: items.filter((item) => item.kind === 'conversation').map((item) => item.id),
      agents: items.filter((item) => item.kind === 'agent').map((item) => item.id),
    };
  }

  async function resume(selection?: RestartRecoverySelection) {
    markIncidentSeen(incident);
    if (await post('resume-all', selection)) {
      useRestartRecoveryDialogStore.getState().clearSelection();
      setShowResults(true);
    }
  }

  function later() {
    markIncidentSeen(incident);
    onClose();
    toast('Closed. Reopen it from Resume… in the top bar.');
  }

  async function resumeNone() {
    markIncidentSeen(incident);
    if (await post('dismiss')) {
      useRestartRecoveryDialogStore.getState().clearSelection();
      onClose();
      toast('Offer dropped. Nothing was resumed and the Needs-you row is gone.');
    }
  }

  function close() {
    markIncidentSeen(incident);
    if (phase === 'offer') later();
    else onClose();
  }

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Enter' || phase !== 'offer' || selectedCount === 0 || sending) return;
    const target = event.target as HTMLElement;
    const textInput = target instanceof HTMLInputElement && target.type !== 'checkbox';
    if (textInput || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target instanceof HTMLButtonElement || target.isContentEditable) return;
    event.preventDefault();
    void resume(selectionOf(selected));
  };

  const pressure = pressureLine(snapshot.pressure);
  const finished = runItems.filter((item) => results.has(item.id)).length;
  const count = (outcomes: readonly string[]) => runItems.filter((item) => outcomes.includes(results.get(item.id)?.outcome ?? '')).length;
  const notSelectedLeft = offerItems.filter((item) => !inRun.has(item.key)).length;
  const notListed = snapshot.notListed ?? [];

  const footer = (
    <div className={styles.footerStack}>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <div className={styles.footerRow}>
        {phase === 'offer' && (
          <>
            <div className={styles.footerLeft}>
              <button type="button" className={styles.textbtn} disabled={sending} onClick={() => void resumeNone()} title="Drop the offer. Nothing resumes and the Needs-you row goes away.">
                Resume none
              </button>
            </div>
            <button type="button" className={styles.btn} onClick={later} title="Close the dialog. Reopen it from Resume… in the top bar.">Later</button>
            <button type="button" className={styles.btn} disabled={sending || total === 0} onClick={() => void resume()}>
              Resume all <span className={styles.tnum}>{total}</span>
            </button>
            {/* Focus starts here so Enter resumes the selection (FR-11), not the close button. */}
            <button type="button" className={`${styles.btn} ${styles.primary}`} autoFocus disabled={sending || selectedCount === 0} onClick={() => void resume(selectionOf(selected))}>
              <span>Resume <span className={styles.tnum}>{selectedCount}</span> selected</span>
              <span className={styles.keycap} aria-hidden="true">↵</span>
            </button>
          </>
        )}
        {phase === 'running' && (
          <>
            <div className={styles.footerLeft} />
            <button type="button" className={styles.btn} disabled={sending} onClick={() => void post('stop')} title="Finish the current resume, then stop. Unstarted items stay in the offer.">
              Stop after current
            </button>
            <button type="button" className={styles.btn} onClick={onClose} title="Close the dialog. The run continues and Resume… in the top bar shows its progress.">
              Hide, keep running
            </button>
          </>
        )}
        {phase === 'done' && (
          <>
            <div className={styles.footerLeft} />
            {failedOffered.length > 0 && (
              <button type="button" className={styles.btn} disabled={sending} onClick={() => void resume(selectionOf(failedOffered))}>Retry failed</button>
            )}
            <button type="button" className={`${styles.btn} ${styles.primary}`} onClick={onClose}>Close</button>
          </>
        )}
      </div>
      {phase === 'offer' && (
        <p className={styles.hint}>One at a time. Before each resume Overdeck waits until memory and CPU pressure allow it. Unchecked items stay in the Needs-you row.</p>
      )}
    </div>
  );

  return (
    <Modal
      title={copy.title}
      headless
      labelledBy={headingId}
      describedBy={descriptionId}
      size="wide"
      tone="warning"
      onClose={close}
      onKeyDown={onKeyDown}
      footer={footer}
    >
      <div className={styles.header}>
        <div className={styles.titles}>
          <div className={styles.causeLine}>
            <span className={`${styles.badge} ${styles.needs}`}>{CAUSE_BADGE[snapshot.cause]}</span>
            {snapshot.lostAt && <span className={styles.when}>{formatStamp(snapshot.lostAt)}</span>}
          </div>
          <h2 id={headingId} className={styles.title}>{copy.title}</h2>
          <p id={descriptionId} className={styles.description}>{copy.description}</p>
        </div>
        <button type="button" className={styles.close} aria-label="Close, decide later" title="Close. Reopen it from Resume… in the top bar." onClick={close}>
          <X size={16} />
        </button>
      </div>

      {phase === 'offer' && (
        <div className={styles.selbar}>
          <Checkbox
            checked={total > 0 && selectedCount === total}
            indeterminate={selectedCount > 0 && selectedCount < total}
            label="Select every item"
            onChange={() => setDeselected(selectedCount === total ? new Set(offerItems.map((item) => item.key)) : new Set())}
          />
          <span className={styles.count}><b className={styles.tnum}>{selectedCount}</b> of <span className={styles.tnum}>{total}</span> selected</span>
          <button type="button" className={styles.textbtn} onClick={() => setDeselected(new Set())}>Select all</button>
          <button type="button" className={styles.textbtn} onClick={() => setDeselected(new Set(offerItems.map((item) => item.key)))}>Clear</button>
          <span className={styles.spacer} />
          <span className={styles.dotline} title="Before each resume, Overdeck asks the resource governor (MemAvailable, PSI, CPU) to admit it.">
            <span className={pressure.dot} />{pressure.text}
          </span>
        </div>
      )}

      {phase !== 'offer' && run && (
        <>
          <div className={`${styles.progress} ${phase === 'done' ? styles.progressDone : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={runItems.length} aria-valuenow={finished}>
            <i style={{ width: `${runItems.length ? (finished / runItems.length) * 100 : 0}%` }} />
          </div>
          <div className={styles.runline} data-testid="restart-recovery-runline">
            {phase === 'running' && run.waitingForPressure && (
              <><span className={styles.dot} /><span>Waiting for memory and CPU pressure to fall before the next resume.</span></>
            )}
            {phase === 'running' && !run.waitingForPressure && (
              <>
                <span className={`${styles.dot} ${styles.dotLive}`} />
                <span>
                  Resuming <span className={styles.mono}>{run.current ?? '…'}</span> · <span className={styles.tnum}>{Math.min(finished + 1, runItems.length)}</span> of <span className={styles.tnum}>{runItems.length}</span>, one at a time
                </span>
              </>
            )}
            {phase === 'done' && (
              <>
                <span className={`${styles.dot} ${count(['failed']) ? '' : styles.dotOk}`} />
                <span>
                  Finished: {count(['resumed'])} resumed, {count(['skipped', 'already-running'])} skipped, {count(['failed'])} failed.
                  {notSelectedLeft > 0 && ` ${notSelectedLeft} not selected stay in the Needs-you row.`}
                </span>
              </>
            )}
          </div>
        </>
      )}

      <div className={`${styles.list} ${phase === 'offer' ? '' : styles.running}`} data-testid="restart-recovery-list">
        {groups.map((group) => {
          const groupSelected = group.items.filter((item) => !deselected.has(item.key)).length;
          const isCollapsed = collapsed.has(group.key);
          return (
            <div key={group.key} className={`${styles.group} ${isCollapsed ? styles.collapsed : ''}`} data-testid="restart-recovery-group">
              <div className={styles.groupBar}>
                <button
                  type="button"
                  className={styles.chev}
                  aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${group.name}`}
                  aria-expanded={!isCollapsed}
                  onClick={() => setCollapsed((current) => {
                    const next = new Set(current);
                    if (next.has(group.key)) next.delete(group.key);
                    else next.add(group.key);
                    return next;
                  })}
                >
                  <ChevronDown size={12} />
                </button>
                <Checkbox
                  checked={groupSelected === group.items.length}
                  indeterminate={groupSelected > 0 && groupSelected < group.items.length}
                  disabled={phase !== 'offer'}
                  label={`Select all in ${group.name}`}
                  onChange={() => toggle(group.items.map((item) => item.key), groupSelected !== group.items.length)}
                />
                <span className={styles.groupName}>{group.name}</span>
                {group.projectKey && <span className={styles.groupKey}>{group.projectKey}</span>}
                <span className={`${styles.groupCount} ${styles.tnum}`}>
                  {phase === 'offer' ? `${groupSelected} of ${group.items.length}` : group.items.length}
                </span>
              </div>
              {!isCollapsed && (
                <div className={styles.items}>
                  {group.items.map((item) => {
                    const on = phase === 'offer' ? !deselected.has(item.key) : inRun.has(item.key);
                    const status = run && phase !== 'offer' ? statusOf(item, run, inRun, results, waitingKey) : null;
                    const reason = phase !== 'offer' ? resultReason(results.get(item.id)) : null;
                    return (
                      <label key={item.key} className={`${styles.item} ${on ? '' : styles.off}`} data-testid="restart-recovery-item" data-item={item.key}>
                        <Checkbox checked={on} disabled={phase !== 'offer'} label={item.title} onChange={() => toggle([item.key], !on)} />
                        <span className={styles.kind} title={item.kind === 'conversation' ? 'Conversation' : 'Work agent'}>
                          {item.kind === 'conversation' ? <MessageCircle size={15} /> : <Bot size={15} />}
                        </span>
                        <span className={styles.what}>
                          <div className={styles.itemTitle}>
                            {item.issueId && <span className={styles.iid}>{item.issueId}</span>}
                            {item.title}
                          </div>
                          <div className={styles.sub}>{item.sub}</div>
                          {reason && <div className={styles.reason}>{reason}</div>}
                        </span>
                        <span className={styles.right}>
                          {phase === 'offer' && <span className={styles.tnum} title="Last transcript write">{formatClock(item.lastActivityAt)}</span>}
                          {phase !== 'offer' && (status ? <span className={`${styles.badge} ${status.tone}`}>{status.label}</span> : <span>not selected</span>)}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
        {notListed.length > 0 && (
          <details className={styles.notListed}>
            <summary>{notListed.length} not listed because the skip rules drop them</summary>
            <ul>
              {notListed.map((entry) => (
                <li key={`${entry.kind}:${entry.id}`}><span className={styles.mono}>{entry.id}</span>: {entry.reason}</li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </Modal>
  );
}

/**
 * A snapshot this dialog can render, or null. The host sits outside App's
 * error boundaries, so an unexpected body (an older server, or a test server
 * answering `{}` for unknown routes) must render nothing, never throw.
 */
function usableSnapshot(data: unknown): BackendRestartRecoverySnapshot | null {
  if (!data || typeof data !== 'object') return null;
  const snapshot = data as BackendRestartRecoverySnapshot;
  return Array.isArray(snapshot.conversations) ? snapshot : null;
}

/**
 * The host mounts on every page, outside App's error boundaries: a bug in the
 * offer renders nothing and logs, and never blanks the dashboard.
 */
class RestartRecoveryErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown): void {
    console.error('[restart-recovery] the dialog failed to render', error);
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

/** Mounted once in main.tsx. Opens the dialog once per unseen incident (D-9). */
export function RestartRecoveryDialogHost() {
  return (
    <RestartRecoveryErrorBoundary>
      <RestartRecoveryDialogHostInner />
    </RestartRecoveryErrorBoundary>
  );
}

function RestartRecoveryDialogHostInner() {
  const open = useRestartRecoveryDialogStore((s) => s.open);
  const openDialog = useRestartRecoveryDialogStore((s) => s.openDialog);
  const closeDialog = useRestartRecoveryDialogStore((s) => s.close);
  const { data: raw } = useQuery({
    queryKey: BACKEND_RESTART_RECOVERY_QUERY_KEY,
    queryFn: ({ signal }) => fetchBackendRestartRecovery(signal),
    refetchInterval: 5000,
    retry: false,
  });
  const data = usableSnapshot(raw);
  const itemCount = data ? data.conversations.length + (Array.isArray(data.agents) ? data.agents.length : 0) : 0;
  const incident = incidentIdOf(data);

  useEffect(() => {
    if (itemCount > 0 && incident && !isIncidentSeen(incident)) openDialog();
  }, [itemCount, incident, openDialog]);

  if (!open || !data || (itemCount === 0 && !data.run)) return null;
  return <RestartRecoveryDialog snapshot={data} onClose={closeDialog} />;
}
