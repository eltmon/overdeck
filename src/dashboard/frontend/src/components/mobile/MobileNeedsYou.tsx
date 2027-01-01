/**
 * MobileNeedsYou — the phone Needs-you list and question card (PAN-2355 FR-4, D-13).
 *
 * Rows come from the one Needs-you list (PAN-7283), blocking first, one entry per
 * item. What waits on a linked machine is listed apart, under its own heading, so
 * the number above this machine's rows is the one the Live Activity shows. The
 * `?subject=` row, or else the first answerable question, opens as a card. A card answers through
 * `pendingInputAnswer.ts`, the same transports the desktop dialog uses, so an
 * agent, a pi conversation, any other conversation and a Codex approval each
 * reach their own endpoint. Every other kind is read-only here: a conversation
 * gets **Open**, an agent says to answer on the desktop.
 *
 * PAN-6220 FR-3–FR-5: until the decision feeds have answered after the subject
 * opened, a missing subject or an empty list shows a skeleton, never "This
 * question was already answered." or "Nothing needs you."
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { harnessUpdateRetryText } from '../../lib/harnessAutoUpdate';
import { countNeedsYou, blockingFirst, isOnOtherMachine, planHomeDriftFact, severalWaiting, subjectDecision, type IssueTitles } from '@overdeck/contracts';
import { needsYouCount, needsYouGapLine, NO_ISSUE_STATE_GAPS, useNeedsYouGaps } from '../../lib/needsYouPush';
import { useNeedsYouItems, type NeedsYouItem } from '../../lib/selectors/needsYou';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { selectIssues, useDashboardStore } from '../../lib/store';
import { useDecisionsFreshness, usePendingInputSubjects, type Decision } from '../../lib/useDecisions';
import { MobileNotificationsPaused } from './MobileNotificationsPaused';
import { navigateMobilePath } from './mobileNavigation';
import { HandedManagedBotItems } from '../bots/items-board';
import { phoneBotsPath } from '../bots/managedBotChatsApi';
import { AgentRequestAnswer } from '../AgentRequestCard';
import { AcceptRecommendations, AgentQuestionCard } from '../needsYou/AgentQuestionCard';
import { FlywheelRequest } from '../needsYou/FlywheelRequest';
import { PendingQuestionForm, type PendingQuestion } from '../needsYou/PendingQuestionForm';
import { describePendingInput } from '../../lib/pendingInput';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { SettingsPath } from '../settings-path/SettingsPath';
import { MOBILE_ROW_AGE_CLASS, MOBILE_ROW_CLASS, MOBILE_ROW_MAIN_CLASS, MOBILE_ROW_META_CLASS, MOBILE_ROW_TITLE_CLASS, MobileEmptyState } from './brand';

const GIB = 1024 ** 3;

/**
 * PAN-5093 — holder labels already read `~/.overdeck/<name>` from the
 * collector, and holders are sorted biggest-first, so the first row is the
 * biggest without any extra path formatting here.
 */
function diskAlertPhoneText(snapshot: NonNullable<Decision['diskAlert']>): string {
  const free = snapshot.availableBytes !== null ? `${(snapshot.availableBytes / GIB).toFixed(1)} GiB free` : 'Free space unknown';
  const biggest = snapshot.holders?.holders.find((holder) => holder.bytes !== null);
  const biggestText = biggest?.bytes != null ? ` · biggest: ${biggest.label} ${(biggest.bytes / GIB).toFixed(1)} GiB` : '';
  return `${free}${biggestText} · free space on the desktop`;
}

function answerableQuestion(decision: Decision): PendingQuestion | null {
  const pending = decision.pendingAskUserQuestion;
  if (!decision.kinds.includes('askUserQuestion') || !pending || pending.questions.length === 0) return null;
  return pending;
}

function openConversation(id: string): void {
  navigateMobilePath(`/m?conversation=${encodeURIComponent(id)}`);
}

function ReadOnlyAction({ decision }: { decision: Decision }) {
  // PAN-5111: this machine cannot fetch that machine's Needs-You; its own items may be waiting.
  if (decision.unreachableMachine) {
    return <p className="px-4 pb-3 text-xs text-muted-foreground">{`Can't reach ${decision.unreachableMachine.label}; it may have items waiting.`}</p>;
  }
  // PAN-5093 — disk space is freed on the machine itself; the phone shows the numbers only.
  if (decision.diskAlert) return <p className="px-4 pb-3 text-xs text-muted-foreground">{diskAlertPhoneText(decision.diskAlert)}</p>;
  // PAN-5108 D16 — a failed harness update retries by itself; the phone shows a read-only line.
  if (decision.harnessUpdate) return <p className="px-4 pb-3 text-xs text-muted-foreground">{`Update failed. ${harnessUpdateRetryText(decision.harnessUpdate)}`}</p>;
  // PAN-7324 — the repair is a button on the desktop card.
  if (decision.planHomeDrift) return <p className="px-4 pb-3 text-xs text-muted-foreground">{`${planHomeDriftFact(decision.planHomeDrift)}. Repair it from the desktop dashboard.`}</p>;
  // PAN-6896 — only the App's owner changes it, on GitHub; the phone shows a read-only line.
  if (decision.githubApp) return <p className="px-4 pb-3 text-xs text-muted-foreground">Update the App's permissions from the desktop dashboard.</p>;
  // PAN-5091: Resume all runs from the desktop dashboard's Needs you card.
  if (decision.backendRestart) return <p className="px-4 pb-3 text-xs text-muted-foreground">Resume all from the desktop dashboard.</p>;
  // PAN-5856: held sessions resume by themselves at the reset, or from the desktop card's Resume all now.
  if (decision.usageLimitHold) return <p className="px-4 pb-3 text-xs text-muted-foreground">Resume all now from the desktop dashboard.</p>;
  // PAN-6057: a plan near its limit is a warning; nothing to answer.
  if (decision.planUsageAlert) return <p className="px-4 pb-3 text-xs text-muted-foreground">Plan usage details are on the desktop dashboard.</p>;
  // PAN-5070 — a connector notice is revoked or dismissed only under Settings → Anywhere → Bots.
  if (decision.connectorNotice) return <p className="px-4 pb-3 text-xs text-muted-foreground">Connected. Revoke it under <SettingsPath to="anywhere-bots" />.</p>;
  // PAN-7895 — the list of people opens in Settings, on the owner's own machine only.
  if (decision.chatPlace) return <p className="px-4 pb-3 text-xs text-muted-foreground">Allow people in the dashboard on your computer.</p>;
  // PAN-4946 — an MCP sign-in is approved or denied only on this machine's own desktop dashboard.
  if (decision.mcpSignIn) return <p className="px-4 pb-3 text-xs text-muted-foreground">Approve on the desktop</p>;
  // PAN-7128 — an operator-push wait: the phone shows what pan done printed.
  if (decision.operatorPush) return <p className="px-4 pb-3 text-xs text-muted-foreground whitespace-pre-line">{decision.operatorPush.fix}</p>;
  // PAN-6517 — a budget hold is resumed with a logged adjustment on the desktop card or with pan cost resume.
  if (decision.budgetHold) return <p className="px-4 pb-3 text-xs text-muted-foreground">Resume on the desktop dashboard.</p>;
  // PAN-5686 — a bot's access request is approved or denied on the desktop card, after comparing its code.
  if (decision.connectorRequest) return <p className="px-4 pb-3 text-xs text-muted-foreground">Approve on the desktop</p>;
  // PAN-4941, PAN-5541 WI-8 — the shared answer body: a root-session viewer
  // (this machine's own desktop browser) gets the input; any other viewer
  // gets the D10 text naming where to answer.
  if (decision.agentRequest) return <div className="px-4 pb-3"><AgentRequestAnswer decision={decision} /></div>;
  // PAN-7651 — a message in the session lets it go on; a conversation takes one here, an agent on the desktop.
  const broke = decision.kinds.includes('connectionBroke');
  if (decision.source === 'conversation') {
    return (
      <div className="px-4 pb-3">
        {broke && <p className="pb-2 text-xs text-muted-foreground">{decision.pendingQuestionPrompt}</p>}
        <button
          type="button"
          onClick={() => openConversation(decision.id)}
          className="min-h-touch min-w-touch rounded-sm border border-border px-4 text-sm font-medium text-foreground"
        >
          Open
        </button>
      </div>
    );
  }
  return <p className="px-4 pb-3 text-xs text-muted-foreground">{broke ? decision.pendingQuestionPrompt : 'Answer on the desktop'}</p>;
}

/** Everyone who waits at an item, or its decision; empty for a Flywheel request, an issue or a system row. */
function decisionsOf(item: NeedsYouItem, titles: IssueTitles): Decision[] {
  return item.subjects?.map((subject) => subjectDecision(subject, titles)) ?? (item.decision ? [item.decision] : []);
}

/** The row of the items a managed bot handed to the operator (PAN-8190); the id of the bot follows (`services/needs-you-feed.ts`). */
const HANDED_ITEMS = 'entry:managed-bot-items:';

/** PAN-8200: the page of the bots on the phone, for a row that links to one. A step is decided there, with all that it covers on the screen. */
const botsPathOf = ({ entry }: NeedsYouItem): string | null => (entry?.link && /^\/bots(\?|$)/.test(entry.link) ? phoneBotsPath(entry.link) : null);

/** A Flywheel request, which is answered here (PAN-7710), and the items and steps of a bot; an issue that needs a person or a condition of the machine, which is acted on at the desktop. */
function TextRow({ item, now }: { item: NeedsYouItem; now: Date }) {
  const botsPath = isOnOtherMachine(item) ? null : botsPathOf(item);
  const handedBotId = item.key.startsWith(HANDED_ITEMS) && !isOnOtherMachine(item) ? item.key.slice(HANDED_ITEMS.length) : null;
  return (
    <div className="px-4 py-3">
      <div className="flex items-baseline justify-between gap-3">
        <span className={MOBILE_ROW_TITLE_CLASS}>{item.title}</span>
        {item.since && <span className={MOBILE_ROW_AGE_CLASS}>{formatRelativeTime(item.since, now)}</span>}
      </div>
      {item.ask !== item.title && <p className="mt-1 text-sm text-foreground">{item.ask}</p>}
      {item.flywheel
        ? <div className="mt-1"><FlywheelRequest row={item.flywheel} /></div>
        : handedBotId !== null
          ? <HandedManagedBotItems botId={handedBotId} />
          : botsPath !== null
            ? <button type="button" aria-label={`Look and decide: ${item.title}`} onClick={() => navigateMobilePath(botsPath)} className="mt-2 min-h-touch rounded-sm border border-border px-4 text-sm font-medium text-foreground active:bg-muted">Look and decide</button>
            : <p className="mt-1 text-xs text-muted-foreground">Act on it from the desktop dashboard.</p>}
    </div>
  );
}

/** PAN-6220 FR-4: one row-height placeholder for a subject whose row has not arrived yet. */
function MobileNeedsYouSubjectSkeleton() {
  return (
    <div aria-busy="true" data-component="mobile-needs-you-subject-skeleton" className="border-b border-border px-4 py-3">
      <span className="sr-only">Loading this question…</span>
      <div className="h-14 motion-safe:animate-pulse rounded-sm bg-muted" />
    </div>
  );
}

/** PAN-6220 FR-5: the list placeholder while the decision feeds have not answered. */
function MobileNeedsYouSkeleton() {
  return (
    <div aria-label="Needs you" aria-busy="true" data-component="mobile-needs-you-skeleton" className="space-y-2 px-4 py-3">
      <span className="sr-only">Loading…</span>
      {[0, 1, 2].map((row) => (
        <div key={row} className="h-14 motion-safe:animate-pulse rounded-sm bg-muted" />
      ))}
    </div>
  );
}

export function MobileNeedsYou({ subjectId }: { subjectId: string | null }) {
  const items = blockingFirst(useNeedsYouItems());
  const ownSubjects = usePendingInputSubjects();
  const answeredToolUseIds = useAskUserQuestionUiStore((s) => s.answeredToolUseIds);
  const issues = useDashboardStore(selectIssues);
  const titles = new Map((issues as Array<{ id?: string; title?: string }>).flatMap(({ id, title }) => (id && title ? [[id, title] as const] : [])));
  const gaps = useNeedsYouGaps();
  const freshness = useDecisionsFreshness();
  const { refresh } = freshness;
  // undefined: follow the default (subject or first question); null: the operator collapsed every card.
  const [expandedId, setExpandedId] = useState<string | null | undefined>(undefined);
  const expandedRef = useRef<HTMLDivElement | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const setError = useCallback((toolUseId: string, message: string | undefined) => {
    setErrors((prev) => {
      if (prev[toolUseId] === message) return prev;
      const next = { ...prev };
      if (message === undefined) delete next[toolUseId];
      else next[toolUseId] = message;
      return next;
    });
  }, []);

  const rows = items.flatMap((item) => decisionsOf(item, titles));
  // PAN-6220 D-1: when this subject first rendered; reset when the subject changes.
  const [opened, setOpened] = useState(() => ({ id: subjectId, at: Date.now() }));
  if (opened.id !== subjectId) setOpened(() => ({ id: subjectId, at: Date.now() }));
  // Until the reset above lands, the previous subject's time must not pass the check.
  const subjectOpenedAt = opened.id === subjectId ? opened.at : Number.POSITIVE_INFINITY;
  // The usage-limit entry stands for every session that it holds (PAN-7318).
  const subjectRow = subjectId === null ? undefined : rows.find((d) => d.id === subjectId)
    ?? rows.find((d) => d.usageLimitHold?.entries.some((entry) => entry.id === subjectId));
  const subjectChecked = freshness.loaded && freshness.live && freshness.conversationsAt >= subjectOpenedAt;
  const subjectMissing = subjectId !== null && subjectRow === undefined;
  // Its own feed can know a question before the list does; then it is on its way, not answered.
  const stillAsked = ownSubjects.some((subject) => subject.agentId === subjectId && !answeredToolUseIds.has(subject.pendingAskUserQuestion?.toolUseId ?? ''));
  const subjectGone = subjectMissing && subjectChecked && !stillAsked;
  const subjectPending = subjectMissing && !subjectGone;
  const refreshedFor = useRef<number | null>(null);
  useEffect(() => {
    // FR-4: one refetch per opened subject, so a stale cache is not trusted.
    if (!subjectPending || refreshedFor.current === subjectOpenedAt) return;
    refreshedFor.current = subjectOpenedAt;
    refresh();
  }, [subjectPending, subjectOpenedAt, refresh]);
  const chosen = expandedId ? rows.find((d) => d.id === expandedId) : undefined;
  const openId = expandedId === null ? null : chosen?.id
    ?? (subjectRow && answerableQuestion(subjectRow) ? subjectRow.id : undefined)
    ?? rows.find((d) => answerableQuestion(d) !== null)?.id
    ?? null;

  useEffect(() => {
    // Scroll the list's own container: scrollIntoView also pans the page on a phone.
    const row = expandedRef.current;
    const scroller = row?.closest('main');
    if (!subjectRow || !row || !scroller) return;
    scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  }, [subjectRow]);

  const now = new Date();
  const decisionRow = (decision: Decision) => {
    // PAN-7201: a question the agent asked without stopping, with its choices.
    if (decision.agentQuestion) {
      // PAN-8359: a notification names the question, so its card is open and in view.
      const isSubject = decision.id === subjectRow?.id;
      return (
        <div key={decision.id} ref={isSubject ? expandedRef : undefined} data-subject-id={decision.id}>
          <AgentQuestionCard key={isSubject ? 'subject' : 'row'} question={decision.agentQuestion} startOpen={isSubject} className="rounded-none border-0 px-4 py-3" />
        </div>
      );
    }
    const pending = answerableQuestion(decision);
    const open = pending !== null && decision.id === openId;
    return (
      <div
        key={decision.id}
        ref={decision.id === subjectRow?.id ? expandedRef : undefined}
        data-subject-id={decision.id}
        data-expanded={open ? 'true' : 'false'}
      >
        <button
          type="button"
          aria-expanded={pending ? open : undefined}
          onClick={() => pending && setExpandedId(open ? null : decision.id)}
          className={MOBILE_ROW_CLASS}
        >
          <span className={MOBILE_ROW_MAIN_CLASS}>
            <span className="flex min-w-0 items-center gap-2">
              {decision.blocking ? (
                <>
                  {/* PAN-5208 D-16: the row's one colored signal. */}
                  <span aria-hidden="true" className="phone-dot bg-state-needs-you" />
                  <span className="sr-only">Blocking</span>
                </>
              ) : null}
              <span className={MOBILE_ROW_TITLE_CLASS}>
                {decision.issueId && !decision.label.startsWith(decision.issueId) ? `${decision.issueId} · ${decision.label}` : decision.label}
              </span>
            </span>
            <span className={MOBILE_ROW_META_CLASS}>
              {describePendingInput(decision.kinds, decision.turnEndAssessment)}
              {/* An unreachable-machine row already names the machine in its title. */}
              {decision.machineLabel && !decision.unreachableMachine ? ` · on ${decision.machineLabel}` : ''}
            </span>
          </span>
          <span className={MOBILE_ROW_AGE_CLASS}>{formatRelativeTime(decision.since, now)}</span>
        </button>
        {pending ? (open ? <PendingQuestionForm key={pending.toolUseId} target={{ kind: decision.source === 'agent' ? 'agent' : 'conv', id: decision.id, harness: decision.harness }} pending={pending} error={errors[pending.toolUseId]} onError={setError} density="phone" /> : null) : <ReadOnlyAction decision={decision} />}
      </div>
    );
  };
  const list = (entries: readonly NeedsYouItem[]) => (
    <ul className="divide-y divide-border">
      {entries.map((item) => {
        const several = severalWaiting(item.subjects);
        const decisions = decisionsOf(item, titles);
        return (
          <li key={item.key} data-needs-you-key={item.key}>
            {several && <p className="px-4 pt-3 text-xs text-muted-foreground">{several} about {item.issueId}</p>}
            {decisions.length > 0 ? decisions.map(decisionRow) : <TextRow item={item} now={now} />}
          </li>
        );
      })}
    </ul>
  );
  const here = items.filter((item) => !isOnOtherMachine(item));
  const elsewhere = items.filter(isOnOtherMachine);
  const gapLine = needsYouGapLine(gaps);
  return (
    <section aria-label="Needs you">
      <MobileNotificationsPaused />
      {subjectGone ? (
        <p className="border-b border-border px-4 py-3 text-sm text-muted-foreground">This question was already answered.</p>
      ) : null}
      {subjectPending && items.length > 0 ? <MobileNeedsYouSubjectSkeleton /> : null}
      <AcceptRecommendations className="m-4" questions={rows.flatMap((d) => (d.agentQuestion ? [d.agentQuestion] : []))} />
      {items.length === 0 && (!freshness.loaded || subjectPending) ? (
        <MobileNeedsYouSkeleton />
      ) : items.length === 0 ? (
        <MobileEmptyState title={gapLine ? 'Nothing known needs you.' : 'Nothing needs you.'} detail={gapLine ?? 'Agent questions and approvals show up here.'} />
      ) : (
        <>
          <p data-testid="mobile-needs-you-count" className="px-4 pb-1 pt-3 text-xs text-muted-foreground">
            {needsYouCount(countNeedsYou(here), gaps)} on this machine{gapLine ? `. ${gapLine}` : ''}
          </p>
          {here.length > 0 && list(here)}
          {elsewhere.length > 0 && (
            <>
              <h2 className="border-t border-border px-4 pb-1 pt-3 text-xs font-medium text-muted-foreground">On other machines · {needsYouCount(countNeedsYou(elsewhere), { ...NO_ISSUE_STATE_GAPS, firstAnswers: gaps.firstAnswers })}</h2>
              {list(elsewhere)}
            </>
          )}
        </>
      )}
    </section>
  );
}
