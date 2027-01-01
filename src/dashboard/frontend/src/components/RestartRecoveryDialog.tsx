/**
 * The restart-recovery dialog (PAN-5803, FR-10, FR-11; approved mockup
 * `.tmp/pan-5803-mockup`). It shows the sessions a terminal-backend restart,
 * `pan shutdown` or an unclean dashboard restart left stopped, grouped by
 * project, every item checked to start.
 *
 * - Offer phase: Resume N selected (Enter), Resume all N, Resume none (drops
 *   the offer) and Later. Later, X, Escape and a scrim click close the dialog
 *   and keep the offer.
 * - Running: Stop after current, and Hide, keep running.
 * - Done: Retry failed (when a failed item is still offered) and Close.
 *
 * PAN-6884: open conversations `pan shutdown` stopped between turns are their
 * own group, unchecked to start. Select all and Resume all leave them out;
 * checked ones resume without the resume message, after everything else.
 *
 * Nothing resumes by itself: the buttons are the only trigger (NFR-4).
 *
 * PAN-7512: it opens by itself only while interrupted work is offered that
 * nobody answered for. Later and a started Resume answer on the server, for
 * every browser. Interrupted work is found again in Needs you and the top bar's
 * Resume control; idle conversations alone only through the command palette's
 * Review restart recovery….
 *
 * `RestartRecoveryDialogHost` is mounted once in main.tsx. Its query shares
 * `useDecisions`' key, so the dialog adds no polling.
 */
import { Component, useEffect, useId, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useNeedsYouPolling } from '../lib/needsYouPush';
import { Bot, ChevronDown, MessageCircle, X } from 'lucide-react';
import { toast } from 'sonner';
import type {
  BackendRestartAgent,
  BackendRestartCause,
  BackendRestartConversation,
  BackendRestartRecoverySnapshot,
  BackendRestartResumeResult,
  BackendRestartStoppedCounts,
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
  forgetIncidentSeen,
  idleSelectedFor,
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
import form from './shared/ModalForm.module.css';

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
  /** Stopped between turns: unchecked to start, resumed without the resume message. */
  idle?: boolean;
}

export interface RecoveryGroup {
  key: string;
  projectKey: string | null;
  name: string;
  items: RecoveryItem[];
  idle?: boolean;
}

const NO_PROJECT = 'No project';
const IDLE_GROUP = 'Idle conversations';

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

function idleItem(conversation: BackendRestartConversation): RecoveryItem {
  const item = conversationItem(conversation);
  return { ...item, idle: true, sub: [item.projectName ?? item.projectKey, item.sub].filter(Boolean).join(' · ') };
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
 * Idle conversations are one group of their own, after the projects (PAN-6884).
 */
export function groupRecoveryItems(items: readonly RecoveryItem[]): RecoveryGroup[] {
  const groups = new Map<string, RecoveryGroup>();
  for (const item of items) {
    const key = item.idle ? '__idle' : item.projectKey ?? '';
    let group = groups.get(key);
    if (!group) {
      group = item.idle
        ? { key, projectKey: null, name: IDLE_GROUP, items: [], idle: true }
        : { key: key || '__none', projectKey: item.projectKey, name: item.projectKey ? (item.projectName || item.projectKey) : NO_PROJECT, items: [] };
      groups.set(key, group);
    }
    group.items.push(item);
  }
  for (const group of groups.values()) {
    group.items.sort((a, b) => (a.kind === b.kind ? activityMs(b) - activityMs(a) : a.kind === 'conversation' ? -1 : 1));
  }
  return [...groups.values()].sort((a, b) => {
    if (!a.idle !== !b.idle) return a.idle ? 1 : -1;
    if (!a.projectKey !== !b.projectKey) return a.projectKey ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** The loss time is null once a run has emptied the offer; the copy then names no time. */
function causeCopy(cause: BackendRestartCause, lostAt: string | null, count: number, stopped: BackendRestartStoppedCounts | null): { title: string; description: string } {
  const clock = formatClock(lostAt);
  const at = clock ? ` at ${clock}` : '';
  if (cause === 'reboot') {
    return {
      title: 'Resume what was running before the restart?',
      description: `Overdeck went down${at} without a clean shutdown (a host reboot, an out-of-memory kill or a crash). These ${count} were writing transcripts in the 10 minutes before it went down. Nothing resumes by itself.`,
    };
  }
  if (cause === 'shutdown' && stopped) {
    const settled = stopped.settled > 0 ? ` and ${stopped.settled} settled` : '';
    return {
      title: 'Resume what pan shutdown stopped?',
      description: `pan shutdown${at} stopped ${stopped.total} ${stopped.total === 1 ? 'session' : 'sessions'}: ${stopped.interrupted} with work to continue (agents, mid-turn conversations, the Flywheel), ${stopped.idle} open and idle${settled}. Nothing resumes by itself.`,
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
  const offered = new Set([...snapshot.conversations.map((c) => c.name), ...(snapshot.agents ?? []).map((a) => a.id), ...(snapshot.idle ?? []).map((c) => c.name)]);
  return snapshot.run?.results.some((result) => result.outcome === 'failed' && offered.has(result.name)) ?? false;
}

/**
 * Later, on the server (PAN-7512). It runs on after the dialog is gone. The
 * local mark goes once the server says the offer is answered; after a refusal
 * (a device that may only read) it stays.
 */
async function answerLater(queryClient: QueryClient, incident: string | null, selection: RestartRecoverySelection): Promise<void> {
  if (await postBackendRestartRecovery('later', selection)) return;
  await queryClient.invalidateQueries({ queryKey: BACKEND_RESTART_RECOVERY_QUERY_KEY });
  if (queryClient.getQueryData<BackendRestartRecoverySnapshot>(BACKEND_RESTART_RECOVERY_QUERY_KEY)?.answered) forgetIncidentSeen(incident);
}

export function RestartRecoveryDialog({ snapshot, onClose }: { snapshot: BackendRestartRecoverySnapshot; onClose: () => void }) {
  const queryClient = useQueryClient();
  const headingId = useId();
  const descriptionId = useId();
  const issues = useDashboardStore(selectIssues) as readonly Issue[];
  const incident = incidentIdOf(snapshot);
  const selectionKey = incident ?? 'no-incident';
  const deselected = useRestartRecoveryDialogStore((s) => deselectedFor(s, selectionKey));
  const idleSelected = useRestartRecoveryDialogStore((s) => idleSelectedFor(s, selectionKey));
  const isSelected = (item: RecoveryItem) => (item.idle ? idleSelected.has(item.key) : !deselected.has(item.key));
  function setDeselected(next: ReadonlySet<string>) {
    useRestartRecoveryDialogStore.getState().setDeselected(selectionKey, next);
  }
  function setIdleSelected(next: ReadonlySet<string>) {
    useRestartRecoveryDialogStore.getState().setIdleSelected(selectionKey, next);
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
    ...(snapshot.idle ?? []).map(idleItem),
  ];
  const runItems = run ? [
    ...(run.conversations ?? []).map(conversationItem),
    ...(run.agents ?? []).map((agent) => agentItem(agent, issueTitle(agent.issueId))),
    ...(run.idle ?? []).map(idleItem),
  ] : [];
  const inRun = new Set(runItems.map((item) => item.key));
  const listItems = phase === 'offer' ? offerItems : [...runItems, ...offerItems.filter((item) => !inRun.has(item.key))];
  const groups = groupRecoveryItems(listItems);

  // Once a run started, the boxes show what it was started with.
  const isChecked = (item: RecoveryItem) => (phase === 'offer' ? isSelected(item) : inRun.has(item.key));
  const selected = offerItems.filter(isSelected);
  const selectedCount = selected.length;
  // The selection bar and Resume all cover the interrupted work only.
  const mainItems = offerItems.filter((item) => !item.idle);
  const total = mainItems.length;
  const mainSelected = mainItems.filter(isSelected).length;
  const idleTotal = offerItems.length - total;
  const copy = causeCopy(snapshot.cause, snapshot.lostAt, phase === 'offer' ? offerItems.length : listItems.length, snapshot.stopped ?? null);

  const results = new Map((run?.results ?? []).map((result) => [result.name, result]));
  const waitingKey = running && run?.waitingForPressure
    ? runItems.find((item) => !results.has(item.id) && run.current !== item.id)?.key ?? null
    : null;
  const failedOffered = offerItems.filter((item) => results.get(item.id)?.outcome === 'failed');

  /** One group's items, so either all idle or none. */
  function toggle(items: readonly RecoveryItem[], on: boolean) {
    const state = useRestartRecoveryDialogStore.getState();
    const idle = items[0]?.idle === true;
    const next = new Set(idle ? idleSelectedFor(state, selectionKey) : deselectedFor(state, selectionKey));
    for (const item of items) {
      if (on === idle) next.add(item.key);
      else next.delete(item.key);
    }
    if (idle) setIdleSelected(next);
    else setDeselected(next);
  }

  function clearAll() {
    setDeselected(new Set(mainItems.map((item) => item.key)));
    setIdleSelected(new Set());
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
    const idle = items.filter((item) => item.idle).map((item) => item.id);
    return {
      conversations: items.filter((item) => item.kind === 'conversation' && !item.idle).map((item) => item.id),
      agents: items.filter((item) => item.kind === 'agent').map((item) => item.id),
      ...(idle.length > 0 ? { idle } : {}),
    };
  }

  async function resume(selection?: RestartRecoverySelection) {
    // Its own answer must not close the dialog that shows the run.
    useRestartRecoveryDialogStore.getState().keepOpen();
    if (await post('resume-all', selection)) {
      useRestartRecoveryDialogStore.getState().clearSelection();
      setShowResults(true);
    }
  }

  // Where a closed dialog is found again. Idle conversations alone have no top-bar control.
  const reopen = total === 0 && idleTotal > 0 && !running
    ? 'Reopen it with Review restart recovery… in the command palette.'
    : 'Reopen it from Resume… in the top bar.';

  function later() {
    if (total > 0) {
      markIncidentSeen(incident);
      void answerLater(queryClient, incident, selectionOf(mainItems));
    }
    onClose();
    toast(`Closed. ${reopen}`);
  }

  async function resumeNone() {
    if (await post('dismiss')) {
      useRestartRecoveryDialogStore.getState().clearSelection();
      onClose();
      toast('Offer dropped. Nothing was resumed.');
    }
  }

  function close() {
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
  const left = offerItems.filter((item) => !inRun.has(item.key));
  const idleLeft = left.filter((item) => item.idle).length;
  const notSelectedLeft = left.length - idleLeft;
  const unchecked = idleTotal === 0
    ? 'Unchecked items stay in Needs you.'
    : total === 0 ? 'Unchecked conversations stay in the conversation list.' : 'Unchecked items stay in Needs you, idle ones only in the conversation list.';
  const notListed = snapshot.notListed ?? [];

  const footer = (
    <div className={styles.footerStack}>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <div className={styles.footerRow}>
        {phase === 'offer' && (
          <>
            <div className={styles.footerLeft}>
              <button type="button" className={styles.textbtn} disabled={sending} onClick={() => void resumeNone()} title="Drop the offer. Nothing resumes.">
                Resume none
              </button>
            </div>
            <button type="button" className={styles.btn} onClick={later} title={`Close the dialog. ${reopen}`}>Later</button>
            <button type="button" className={styles.btn} disabled={sending || total === 0} onClick={() => void resume()}>
              {idleTotal > 0 ? 'Resume all interrupted' : 'Resume all'} <span className={styles.tnum}>{total}</span>
            </button>
            {/* Focus starts here so Enter resumes the selection (FR-11), not the close button. */}
            <button type="button" className={form.primaryButton} autoFocus disabled={sending || selectedCount === 0} onClick={() => void resume(selectionOf(selected))}>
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
            <button type="button" className={form.primaryButton} onClick={onClose}>Close</button>
          </>
        )}
      </div>
      {phase === 'offer' && (
        <p className={styles.hint}>One at a time. Before each resume Overdeck waits until memory and CPU pressure allow it. {unchecked}</p>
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
      <div className={`chrome-control bg-chrome text-foreground ${styles.header}`}>
        <div className={styles.titles}>
          <div className={styles.causeLine}>
            <span className={`${styles.badge} ${styles.needs}`}>{CAUSE_BADGE[snapshot.cause]}</span>
            {snapshot.lostAt && <span className={styles.when}>{formatStamp(snapshot.lostAt)}</span>}
          </div>
          <h2 id={headingId} className={styles.title}>{copy.title}</h2>
          <p id={descriptionId} className={styles.description}>{copy.description}</p>
        </div>
        <button type="button" className={styles.close} aria-label="Close, decide later" title={`Close. ${reopen}`} onClick={close}>
          <X size={16} />
        </button>
      </div>

      {phase === 'offer' && (
        <div className={styles.selbar}>
          {total > 0 && (
            <>
              <Checkbox
                checked={mainSelected === total}
                indeterminate={mainSelected > 0 && mainSelected < total}
                label={idleTotal > 0 ? 'Select every interrupted item' : 'Select every item'}
                onChange={() => setDeselected(mainSelected === total ? new Set(mainItems.map((item) => item.key)) : new Set())}
              />
              <span className={styles.count}><b className={styles.tnum}>{mainSelected}</b> of <span className={styles.tnum}>{total}</span> {idleTotal > 0 ? 'interrupted' : 'selected'}</span>
            </>
          )}
          {idleTotal > 0 && (
            <span className={styles.count}><b className={styles.tnum}>{selectedCount - mainSelected}</b> of <span className={styles.tnum}>{idleTotal}</span> idle</span>
          )}
          {idleTotal === 0 && (
            <button type="button" className={styles.textbtn} onClick={() => setDeselected(new Set())}>Select all</button>
          )}
          <button type="button" className={styles.textbtn} onClick={clearAll}>Clear</button>
          <span className={styles.spacer} />
          <span className={styles.dotline} title="Before each resume, Overdeck asks the resource governor (MemAvailable, PSI, CPU) to admit it.">
            <span className={pressure.dot} />{pressure.text}
          </span>
        </div>
      )}

      {phase !== 'offer' && run && (
        <>
          <div className={`${styles.progress} ${phase === 'done' ? styles.progressDone : ''}`} role="progressbar" aria-label="Restart progress" aria-valuemin={0} aria-valuemax={runItems.length} aria-valuenow={finished}>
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
                  {notSelectedLeft > 0 && ` ${notSelectedLeft} not selected stay in Needs you.`}
                  {idleLeft > 0 && ` ${idleLeft} idle stay in the conversation list.`}
                </span>
              </>
            )}
          </div>
        </>
      )}

      <div className={`${styles.list} ${phase === 'offer' ? '' : styles.running}`} data-testid="restart-recovery-list">
        {groups.map((group) => {
          const groupSelected = group.items.filter(isChecked).length;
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
                  onChange={() => toggle(group.items, groupSelected !== group.items.length)}
                />
                <span className={styles.groupName}>{group.name}</span>
                {group.projectKey && <span className={styles.groupKey}>{group.projectKey}</span>}
                <span className={`${styles.groupCount} ${styles.tnum}`}>
                  {phase === 'offer' ? `${groupSelected} of ${group.items.length}` : group.items.length}
                </span>
              </div>
              {!isCollapsed && group.idle && (
                <p className={styles.groupNote}>
                  Open conversations the shutdown stopped between turns. They start without a resume message, so none of them takes a turn.
                </p>
              )}
              {!isCollapsed && (
                <div className={styles.items}>
                  {group.items.map((item) => {
                    const on = isChecked(item);
                    const status = run && phase !== 'offer' ? statusOf(item, run, inRun, results, waitingKey) : null;
                    const reason = phase !== 'offer' ? resultReason(results.get(item.id)) : null;
                    return (
                      <label key={item.key} className={`${styles.item} ${on ? '' : styles.off}`} data-testid="restart-recovery-item" data-item={item.key}>
                        <Checkbox checked={on} disabled={phase !== 'offer'} label={item.title} onChange={() => toggle([item], !on)} />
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

/** Mounted once in main.tsx. Opens the dialog for interrupted work nobody answered for (PAN-7512). */
export function RestartRecoveryDialogHost() {
  return (
    <RestartRecoveryErrorBoundary>
      <RestartRecoveryDialogHostInner />
    </RestartRecoveryErrorBoundary>
  );
}

function RestartRecoveryDialogHostInner() {
  const open = useRestartRecoveryDialogStore((s) => s.open);
  const closeDialog = useRestartRecoveryDialogStore((s) => s.close);
  const polling = useNeedsYouPolling();
  const { data: raw } = useQuery({
    queryKey: BACKEND_RESTART_RECOVERY_QUERY_KEY,
    queryFn: ({ signal }) => fetchBackendRestartRecovery(signal),
    ...polling,
    // The open dialog shows the memory that is free now, which is not pushed.
    refetchInterval: open ? 5000 : polling.refetchInterval,
    retry: false,
  });
  const data = usableSnapshot(raw);
  const interrupted = data ? data.conversations.length + (Array.isArray(data.agents) ? data.agents.length : 0) : 0;
  const itemCount = data ? interrupted + (Array.isArray(data.idle) ? data.idle.length : 0) : 0;
  const asks = interrupted > 0 && data?.answered !== true;
  const incident = incidentIdOf(data);

  useEffect(() => {
    const store = useRestartRecoveryDialogStore.getState();
    if (!asks) {
      if (store.byItself) store.close();
    } else if (incident && !isIncidentSeen(incident)) store.openByItself();
  }, [asks, incident]);

  if (!open || !data || (itemCount === 0 && !data.run)) return null;
  return <RestartRecoveryDialog snapshot={data} onClose={closeDialog} />;
}
