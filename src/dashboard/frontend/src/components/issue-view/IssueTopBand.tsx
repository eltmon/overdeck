/**
 * PAN-8026 (WI-3) — the top of every issue, the same in the drawer and on the
 * full page: one plain sentence with the one button that comes next, and below
 * them the cards of what waits. A muted line says why an agent or the merge does
 * not go on.
 *
 * PAN-8089: the button comes only from the state of the issue. A card never
 * takes it away, and only the card of an agent of the issue changes the sentence.
 *
 * It took over the status sentence of the pipeline strip, the Flywheel's asks,
 * the needs-you banner, the paused banner and the header's next-step buttons.
 */
import { useEffect, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';

import type { Agent } from '../../types';
import { closeStaleIssue } from '../../lib/closeStaleIssue';
import { isWriteBlockedPhase, OFFLINE_ACTION_REASON, useConnectionPhase } from '../../lib/connectionState';
import { deriveIssueActionPhase, hasLiveAgent } from '../../lib/issueActions';
import { isSamePage, trackerIssueUrl } from '../../lib/issueLinks';
import { NOTHING_NEEDS_YOU } from '../../lib/issueStateWords';
import { useNeedsYouPush } from '../../lib/needsYouPush';
import { targetHostLabel } from '../../lib/needsYouTarget';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import { FIX_FINDINGS_LABEL, FIX_FINDINGS_MESSAGE, RECOVER_LABEL } from '../../lib/simple/strings';
import { useSimpleActions } from '../../lib/simple/useSimpleActions';
import { useBackendPanes, useDerivedIssueState } from '../../lib/store';
import { useSharedTick } from '../../lib/useSharedTick';
import { cn } from '../../lib/utils';
import { pickupStageFor, pickupStatusKey, waitSentence, type PickupConstraint } from '../backlog/pickupStatus';
import { usePickupState } from '../backlog/usePickupState';
import { useWordFor } from '../backlog/useWordFor';
import { useConfirm } from '../DialogProvider';
import { RowButton } from '../home/sheet/RowButton';
import { CLEAR_OF_STICKY_CLASS } from '../issue-detail/clearOfSticky';
import { IssueActionMenu } from '../IssueActionMenu/IssueActionMenu';
import { useIssueActions } from '../IssueActionMenu/useIssueActions';
import { AcceptRecommendations } from '../needsYou/AgentQuestionCard';
import { QuestionCard } from '../needsYou/QuestionCard';
import { useIssueNarrative } from '../Stage/cockpit/StatusNarrative';
import { bandSteps, type AgentStep, type BandQuestion, type BandStep } from './bandSteps';
import { NO_SPECIFIC_REASON } from './derivations';
import { forgetFixFindings, pressFixFindings, useFixFindingsPresses } from './fixFindingsPress';
import { waitsForStart } from './issueNextSteps';
import { recordStatusBeside, useIssueProject } from './useIssueProject';
import { useAnswerCards } from './useAnswerCards';
import { useIssueRecord } from './useIssueRecord';
import { useIssueView } from './useIssueView';
import { useSentAnswer } from './useSentAnswer';
import { usePublishSentAnswer } from '../../lib/sentAnswerStore';

const BUTTON_CLASS = 'inline-flex h-[28px] shrink-0 items-center gap-[6px] whitespace-nowrap rounded-[var(--radius)] px-[10px] text-[12.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60';
const STYLE_CLASS = {
  fill: 'bg-primary text-primary-foreground hover:opacity-90',
  outline: 'border border-border text-body-foreground hover:bg-accent hover:text-foreground',
};

const AGENT_STEP_LABEL: Record<AgentStep['kind'], string> = {
  continue: 'Let agent continue',
  recover: RECOVER_LABEL,
  conversation: 'Open conversation',
  fixFindings: FIX_FINDINGS_LABEL,
};

/** What a card does not say itself: the title of a question or a sign-in, and what the Flywheel asks about. */
function cardHeading({ decision, flywheel }: NeedsYouItem, ownPage: string | null): ReactNode {
  if (flywheel) {
    return (
      <>
        The Flywheel asks{flywheel.context ? null : <span className="font-normal text-body-foreground">: {flywheel.label}</span>}
        {flywheel.target && !isSamePage(flywheel.target, ownPage) ? (
          <a href={flywheel.target} target="_blank" rel="noopener noreferrer" className="ml-2 inline-flex items-center gap-1 font-normal underline-offset-2 hover:underline">
            {targetHostLabel(flywheel.target)}
            <ExternalLink size={12} aria-hidden="true" />
          </a>
        ) : null}
      </>
    );
  }
  if (decision?.agentRequest) return decision.label;
  const question = decision?.agentQuestion;
  return question ? <>{question.title} <span className="font-normal text-muted-foreground">· {question.askerLabel}</span></> : null;
}

/** A component of its own: it reads the words of other issues, and most issues wait for none. */
function WaitSentence({ constraint }: { constraint: PickupConstraint }) {
  const wordFor = useWordFor();
  return waitSentence(constraint, wordFor);
}

export function IssueTopBand({ issueId, agents, onOpenAgentConversation, onOpenOverview, keyHints = false }: {
  issueId: string;
  agents: Agent[];
  onOpenAgentConversation: (agentId: string) => void;
  /** Opens the Overview, which has "Why it waits". */
  onOpenOverview: () => void;
  /** Shows the keys of the answers. Only the drawer has them (PAN-8037). */
  keyHints?: boolean;
}) {
  const derived = useDerivedIssueState(issueId);
  const workRunning = agents.some((agent) => agent.role === 'work' && (agent.status === 'running' || agent.status === 'starting'))
    || (derived?.state === 'working' && derived.agentLive === true);
  const cards = useAnswerCards(issueId);
  // PAN-8089: every other card only names the issue.
  const agentCard = cards.some(({ subjects }) => subjects?.some(({ source }) => source === 'agent'));
  const stateWords = useIssueNarrative(issueId, workRunning, agentCard);
  const needs = useIssueView(issueId).operator.needsYouItems;
  const actions = useIssueActions(issueId);
  const agentActions = useSimpleActions();
  const panes = useBackendPanes(issueId);
  const now = useSharedTick();
  const record = useIssueRecord(issueId);
  const { state: projectState } = useIssueProject(issueId);
  const offline = isWriteBlockedPhase(useConnectionPhase());

  const stage = pickupStageFor(derived?.state);
  // It shares its key with "Why it waits" and "Plan ahead", so they cost one request.
  const pickup = usePickupState(issueId, stage !== 'finished');
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  // After a failed read the key stays null, which gives Start work.
  const pickupKey = stage !== 'open' ? null
    : !pickup.answered ? 'reading' as const
      : pickup.loaded ? pickupStatusKey(pickup.facts, pickup) : null;

  // A need names an agent, or on Herdr its pane (PAN-7454). A live pane also answers for an agent that is not recorded yet.
  const agentIdOf = (sessionId: string | undefined): string | undefined => {
    if (!sessionId || agents.some((agent) => agent.id === sessionId)) return sessionId;
    return panes.find((pane) => pane.agentId && (pane.id === sessionId || pane.agentId === sessionId))?.agentId;
  };
  const paused = agents.filter((agent) => agent.paused === true);
  const inputNeed = needs.find(({ kind }) => kind === 'awaiting_input');
  const top = needs.find(({ kind }) => kind !== 'awaiting_input');
  // A stopped agent can be recovered by its session alone; a conversation opens only for an agent that is known.
  const topAgentId = agentIdOf(top?.sessionId) ?? (top?.kind === 'stopped' ? top.sessionId : undefined);

  const sentAnswer = useSentAnswer(issueId, {
    cardShown: cards.some(({ subject }) => subject !== undefined),
    stateAsks: derived?.attention === 'needs-you' && derived.mergeRefusal === undefined,
    otherAgentWaits: (answeredIds) => needs.some(({ kind, sessionId }) => kind === 'stopped'
      || (kind === 'awaiting_input' && !answeredIds.includes(agentIdOf(sessionId) ?? ''))),
  });
  // While another question waits, the badge keeps the word of the state. A request of the Flywheel is none.
  const otherQuestion = cards.some(({ flywheel }) => !flywheel);
  usePublishSentAnswer(issueId, otherQuestion ? null : sentAnswer);
  const words = sentAnswer === null ? stateWords : {
    headline: sentAnswer === 'sending' ? 'Sending your answer…' : 'Your answer was sent',
    next: otherQuestion ? 'Another question is waiting for you.' : NOTHING_NEEDS_YOU,
    needsYou: false,
  };
  // Above a card, "Nothing needs you." keeps its space and does not show: without the text, the button would move up.
  const next = cards.length > 0 && words.next.endsWith(NOTHING_NEEDS_YOU) ? (
    <>
      {words.next.slice(0, -NOTHING_NEEDS_YOU.length)}
      <span aria-hidden="true" className="invisible">{NOTHING_NEEDS_YOU}</span>
    </>
  ) : words.next;

  // PAN-8089: what an agent of this issue asks, first match wins. Until the list of "Needs you" is read,
  // nobody knows whether a card will show the question, so no button stands there that the card would take away.
  const readingNeeds = useNeedsYouPush((state) => state.firstAnswers?.state === 'reading');
  const waitingAgentId = agentIdOf(inputNeed?.sessionId) ?? (actions.phase === 'INPUT' ? actions.agent?.id : undefined);
  const question: BandQuestion = !agentCard && !inputNeed && actions.phase !== 'INPUT' ? 'none'
    : agentCard || sentAnswer !== null ? 'beside'
      : readingNeeds ? 'reading'
        : waitingAgentId ? { openAgentId: waitingAgentId } : 'beside';
  // A question hides what the issue could do, so the steps come from the phase without it.
  const phase = question === 'none' ? actions.phase : deriveIssueActionPhase({ ...actions.state, hasPendingInput: false });

  // One press for each review: a message that is on its way or has arrived is not sent again.
  const reviews = derived?.times?.spans.filter((span) => span.step === 'review').length ?? 0;
  const presses = useFixFindingsPresses((state) => state.byAgent);
  const workAgentId = actions.agent?.id;
  const findingsGone = derived !== undefined && derived.state !== 'changes-requested';
  useEffect(() => {
    if (findingsGone && workAgentId) forgetFixFindings(workAgentId);
  }, [findingsGone, workAgentId]);

  // PAN-7425: an issue that may have a merged pull request is not offered a plan or a start.
  const known = words.headline !== '' && !((derived === undefined || derived.prUnknown === true) && waitsForStart(phase));
  const steps = bandSteps({
    question,
    known,
    state: derived?.state,
    // The registry already says that a closed issue's one next move is Reopen.
    closed: actions.primary.length === 1 && actions.primary[0]?.action.key === 'reopen',
    pausedAgentId: paused[0]?.id,
    top: top && { kind: top.kind, agentId: topAgentId },
    phase,
    liveWorkAgentId: actions.agent?.role === 'work' && hasLiveAgent(actions.state) ? actions.agent.id : undefined,
    pickup: pickupKey,
    closeOut: derived?.closeOut,
    now: now.getTime(),
  });
  const step = steps.find((candidate) => candidate.kind !== 'action'
    || actions.all.some((view) => view.action.key === candidate.key && (view.enabled || view.blockedOffline)));

  // Nothing acts on an agent beside a question, nor before it is known whether a card will show one (PAN-8089).
  const agentsWait = question === 'beside' || question === 'reading';

  const agentStepOf = ({ kind, agentId }: AgentStep) => {
    switch (kind) {
      case 'continue': return { pending: agentActions.unpause.isPending, run: () => agentActions.unpause.mutate({ agentId }) };
      case 'recover': return { pending: agentActions.recover.isPending, run: () => agentActions.recover.mutate({ agentId }) };
      case 'fixFindings': return {
        pending: presses[agentId]?.round === reviews,
        run: () => void pressFixFindings(agentId, reviews, async () => {
          const answer = await agentActions.tell.mutateAsync({ agentId, message: FIX_FINDINGS_MESSAGE });
          // An agent that has to be resumed first did not get it; its dialog is open.
          return !(typeof answer === 'object' && answer !== null && 'recovery' in answer);
        }),
      };
      case 'conversation': return { pending: false, run: () => onOpenAgentConversation(agentId) };
    }
  };
  const ownButton = (own: BandStep | undefined): ReactNode => {
    if (!own || own.kind === 'action') return null;
    if (own.kind === 'release') {
      return (
        <button type="button" data-testid="issue-next-release" disabled={pickup.busy} title="Let the Flywheel pick this issue up in its turn." onClick={() => void pickup.write({ released: true })} className={cn(BUTTON_CLASS, STYLE_CLASS[own.style])}>
          Release for pickup
        </button>
      );
    }
    if (own.kind === 'unpark') {
      return (
        <button type="button" data-testid="issue-next-unpark" disabled={pickup.busy || offline} title={offline ? OFFLINE_ACTION_REASON : undefined} onClick={() => void pickup.write({ parked: false })} className={cn(BUTTON_CLASS, STYLE_CLASS[own.style])}>
          Unpark
        </button>
      );
    }
    if (own.kind === 'fixFindings' && presses[own.agentId]?.round === reviews && presses[own.agentId]?.arrived) {
      return <span role="status" data-testid="issue-band-sent" className="text-[12.5px] text-body-foreground">Sent to the agent</span>;
    }
    const { pending, run } = agentStepOf(own);
    const blocked = offline && own.kind !== 'conversation';
    return (
      <button type="button" data-testid={`issue-band-${own.kind}`} disabled={pending || blocked} title={blocked ? OFFLINE_ACTION_REASON : undefined} onClick={run} className={cn(BUTTON_CLASS, STYLE_CLASS[own.style])}>
        {AGENT_STEP_LABEL[own.kind]}
      </button>
    );
  };

  // The button of a planned issue waits for its pickup state. Its place keeps the size of the button, or the
  // sentence would wrap anew on a narrow screen when it comes (PAN-8089).
  const buttonPlace = !step && known && phase === 'PLANNED_IDLE' && pickupKey === 'reading'
    ? <span data-testid="issue-band-button-place" aria-hidden="true" className={cn(BUTTON_CLASS, 'invisible')}>Start work</span>
    : null;

  // The server sends no state for such a ticket, so "checking" would stand there for good (PAN-8029).
  // While the project of the ticket is not known, "no tracker" is not known either (PAN-8168).
  const noTracker = record.status !== 'not-found' ? undefined : recordStatusBeside(record.status, projectState);
  const unknownState = noTracker === 'not-found' ? `No tracker knows ${issueId}, so Overdeck cannot say where it stands.`
    : noTracker === 'unavailable' ? 'Overdeck cannot say yet where this issue stands.'
      : 'Checking where this issue stands.';
  const unsaid = (text: string) => !words.headline.includes(text) && !words.next.includes(text);
  const reason = needs.find(({ kind }) => kind === 'stuck' || kind === 'blocker')?.reason;
  const stopped = top?.kind === 'stopped' && derived?.state !== 'working';
  // PAN-8032: on every tab, because a planned issue opens on its plan.
  const waits = stage !== 'open' || !pickup.loaded ? null
    : pickup.facts.objection ? 'The planner objected to it and waits for your decision.'
      : pickup.constraint && <WaitSentence constraint={pickup.constraint} />;

  return (
    <section
      data-section="NowPanel"
      data-testid="issue-top-band"
      aria-label="What happens now"
      className={cn('mx-[16px] mb-[10px] shrink-0 rounded-[var(--radius)] border border-border bg-card px-[14px] py-[10px]', CLEAR_OF_STICKY_CLASS)}
    >
      <div className="flex flex-wrap items-center gap-x-[16px] gap-y-[8px]">
        <div data-section="StatusNarrative" aria-live="polite" className="min-w-[200px] flex-1">
          {words.headline ? (
            <h3 data-testid="status-narrative" className={cn('text-[15px] font-medium leading-[1.35]', words.needsYou && !agentCard ? 'text-state-needs-you' : 'text-foreground')}>
              {words.headline}
            </h3>
          ) : null}
          <p data-testid="status-narrative-next" className="mt-[2px] text-[12.5px] text-body-foreground">
            {words.headline ? next : unknownState}
          </p>
        </div>
        {/* It stays mounted without a step, so that a dialog that it opened survives a change of the state. */}
        <IssueActionMenu
          issueId={issueId}
          mode="next-step"
          trigger={false}
          steps={step?.kind === 'action' ? [step] : []}
          leading={buttonPlace ?? ownButton(step)}
          className="flex shrink-0 items-center empty:hidden"
        />
      </div>
      <div data-section="DrawerPausedBanner" data-testid="issue-band-reasons" className="mt-[4px] space-y-[4px] text-[12px] text-muted-foreground empty:hidden">
        {paused.map((agent) => (
          <div key={agent.id} className="flex flex-wrap items-center gap-x-[8px] gap-y-[4px]">
            <span className="min-w-0 break-words">{agent.id} is paused{agent.pausedReason && unsaid(agent.pausedReason) ? `: ${agent.pausedReason}` : '.'}</span>
            {(step?.kind === 'continue' && step.agentId === agent.id) || derived?.state === 'parked' || agentsWait ? null : (
              <RowButton label={`Let ${agent.id} continue`} disabled={agentActions.unpause.isPending || offline} onClick={() => agentActions.unpause.mutate({ agentId: agent.id })}>
                Let it continue
              </RowButton>
            )}
          </div>
        ))}
        {stopped ? <p>The work agent is stopped.</p> : null}
        {waits ? (
          <div data-testid="issue-band-waits" className="flex flex-wrap items-center gap-x-[8px] gap-y-[4px]">
            <span className="min-w-0 break-words">{waits}</span>
            <RowButton onClick={onOpenOverview}>Why it waits</RowButton>
          </div>
        ) : null}
        {stage === 'open' && pickup.condition === 'stale' ? (
          <div data-testid="issue-band-stale" className="flex flex-wrap items-center gap-x-[8px] gap-y-[4px]">
            <span className="min-w-0 break-words">The sequencer thinks this issue is out of date.</span>
            <RowButton disabled={offline} onClick={() => void closeStaleIssue({ queryClient, confirm }, issueId)}>Close issue…</RowButton>
          </div>
        ) : null}
        {stage !== 'finished' && pickup.facts.blocksMain ? <p>Its pull request merges on its own, without waiting for a batch.</p> : null}
        {reason && reason !== NO_SPECIFIC_REASON && unsaid(reason) ? <p data-section="IssueBlockerSpotlight">{reason}</p> : null}
      </div>
      {/* PAN-8234: "Question" in the row of tabs moves the focus here. */}
      <div data-section="NeedsYouSlot" className="outline-none">
        {cards.length > 0 ? (
          // PAN-8083: while the whole issue scrolls, a scroller in the card would stop the wheel and a finger.
          <div className="mt-[10px] max-h-[50vh] space-y-[8px] overflow-y-auto whole-scroll:max-h-none whole-scroll:overflow-visible">
            <AcceptRecommendations questions={cards.flatMap(({ decision }) => decision?.agentQuestion ?? [])} />
            {cards.map((item) => <QuestionCard key={item.key} item={item} keyHints={keyHints} heading={cardHeading(item, trackerIssueUrl(issueId, actions.issue?.url))} />)}
          </div>
        ) : null}
      </div>
    </section>
  );
}
