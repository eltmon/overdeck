/**
 * PAN-2908 · C-SIMPLE — one issue, simple mode.
 * PAN-3090 — narrative feed + rich question card.
 *
 * Composition: status card (one plain sentence + ONE primary action) — or the
 * rich question card when the agent is blocked on a single-select question —
 * the four-step progress track (amber "waiting on you" when blocked), the
 * narrative "What it's doing" feed (kickoff prompt collapsed to a system
 * line, prose clamped, tool calls as one-line actions) with a steering
 * composer, and an Advanced disclosure that opens the full operator drawer.
 * No destructive actions here.
 */
import { useMemo, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { hasDetectedToolPermission, useDashboardStore } from '../../lib/store';
import { navigateToDecisionSubject } from '../../lib/navigateToDecision';
import type { Issue } from '../../types';
import type { AgentSnapshot } from '@overdeck/contracts';
import { useMergeIssue } from '../../lib/issueMerge';
import { PLAN_AND_START } from '../../lib/issueStateWords';
import { useOpenClaim } from '../../lib/openProjects';
import { useComposerDrafts } from '../../lib/simple/composerDrafts';
import { deriveSimpleIssue } from '../../lib/simple/derive';
import { getHelpUrl } from '../../lib/simple/helpUrl';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { useSimpleActions } from '../../lib/simple/useSimpleActions';
import { useStartHold } from '../../lib/simple/useStartHold';
import { useStartIssue } from '../../lib/simple/useStartIssue';
import { isEndedAgent } from '../../lib/agentConversation';
import { isWriteBlockedPhase, OFFLINE_ACTION_REASON, useConnectionPhase, useConnectionState } from '../../lib/connectionState';
import { useBusyText } from '../../lib/useBusyText';
import { useUiMode, syncSimpleIssueUrl } from '../../lib/simple/uiMode';
import { IssueFlywheelAsks } from '../issue-view/IssueFlywheelAsks';
import { SimpleActivityFeed } from './SimpleActivityFeed';
import { SimpleBrowserTabs } from './SimpleBrowserTabs';
import { isRichQuestion, SimpleQuestionCard } from './SimpleQuestionCard';
import { SimpleTerminalExcerpt } from './SimpleTerminalExcerpt';
import { cn } from '../../lib/utils';
import { DISABLED_FILL, ModeToggle, PRIMARY_FILL, PrimaryButton, QuietButton, StatusCard, StepsTrack } from './parts';

const S = SIMPLE_STRINGS.issue;

export function SimpleIssuePage({ issueId }: { issueId: string }) {
  useOpenClaim({ issue: issueId });
  const issuesRaw = useDashboardStore((s) => s.issuesRaw);
  const agentsById = useDashboardStore((s) => s.agentsById);
  const derivedByIssueId = useDashboardStore((s) => s.derivedIssueStateByIssueId);
  const panesById = useDashboardStore((s) => s.backendPanesById);
  const openDrawer = useDashboardStore((s) => s.openIssue);
  const openSimpleIssue = useUiMode((s) => s.openSimpleIssue);
  const actions = useSimpleActions();
  const { merge, pending: merging } = useMergeIssue(issueId);
  const mergeLabel = useBusyText(merging, 'Merge to main');
  const composerRef = useRef<HTMLInputElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const composerText = useComposerDrafts((s) => s.byIssue[issueId.toUpperCase()] ?? '');
  const { setDraft, clearSent } = useComposerDrafts.getState();
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);

  const read = useMemo(() => {
    const issues = (issuesRaw as Issue[]) ?? [];
    const issue = issues.find((i) => i.identifier === issueId) ?? issues.find((i) => i.identifier.toLowerCase() === issueId.toLowerCase());
    if (!issue) return null;
    const agents = (Object.values(agentsById ?? {}) as AgentSnapshot[]).filter(
      (a) => a.issueId?.toLowerCase() === issue.identifier.toLowerCase(),
    );
    return {
      issue,
      agents,
      derived: derivedByIssueId?.[issue.identifier],
      panes: Object.values(panesById).filter((pane) => pane.issue?.toUpperCase() === issue.identifier.toUpperCase()),
    };
  }, [issuesRaw, agentsById, derivedByIssueId, panesById, issueId]);
  const starting = useStartIssue(issueId);
  const hold = useStartHold(issueId, !!read?.derived && deriveSimpleIssue(read.issue, read.agents, read.derived, read.panes).startable);
  const offline = isWriteBlockedPhase(useConnectionPhase()) ? OFFLINE_ACTION_REASON : undefined;

  if (!read) return <NoIssue />;
  const { issue, agents, derived, panes } = read;
  const d = deriveSimpleIssue(issue, agents, derived, panes, { ...starting, hold });
  const agent = d.primaryAgent;
  // Only a real open decision turns the composer into an answer box. A plan
  // agent that merely ended its turn has nothing to answer, and its session is
  // gone — routing an "answer" there sends into the void.
  const asking = d.display.needsYouReason === 'question' ? d.pendingInputAgent : undefined;
  // PAN-6014: an agent parked on a Claude Code permission prompt. The prompt takes
  // keystrokes, not a typed answer, so the card sends the operator to the terminal.
  // It is the page's one card, unless another agent asks a question first.
  const parkedAgent = d.agents.find((a) => hasDetectedToolPermission(a));
  const permissionAgent = asking && asking.id !== parkedAgent?.id ? undefined : parkedAgent;
  const questionAgent = permissionAgent ? undefined : asking;
  // The feed's switcher owns this selection; the composer below always talks
  // to the agent you're looking at.
  const selectedAgent = d.agents.find((a) => a.id === selectedAgentId) ?? agent;
  // Rich path (PAN-3090 FR-2): the card quotes the question and hosts
  // answering. Anything more complex keeps the generic card + composer.
  const richQuestion = questionAgent != null && isRichQuestion(questionAgent);
  const helpUrl = getHelpUrl(d.issue);
  const busy = actions.tell.isPending || actions.answer.isPending || actions.recover.isPending || merging || !!offline;
  // PAN-7978: a message needs an agent, and an issue that somebody started and nobody finished.
  const closed = ['merged', 'done', 'canceled'].includes(d.pipelineState);
  const notStarted = d.display.step === null || d.display.title === 'Getting ready';
  const showComposer = !richQuestion && !!selectedAgent && !closed && (!notStarted || (d.pipelineState === 'generic' && !isEndedAgent(selectedAgent)));
  const asleep = !!selectedAgent && (isEndedAgent(selectedAgent) || (d.pipelineState === 'in_progress_work_idle' && selectedAgent.role === 'work'));

  const failure = d.display.title === 'The start failed' ? starting.problem : null;

  const sendComposer = () => {
    const text = composerText.trim();
    if (!text) return;
    const sent = questionAgent
      ? actions.answer.mutateAsync({ agentId: questionAgent.id, text })
      : selectedAgent && actions.tell.mutateAsync({ agentId: selectedAgent.id, message: text });
    // The text stays until it arrived. A failure is shown by the action itself.
    sent?.then(() => clearSent(issueId, text), () => {});
  };

  // Start goes away when it is pressed, so the focus moves to the card that says what happens.
  const begin = () => {
    cardRef.current?.focus();
    starting.start();
  };

  const cannotSend = !composerText.trim() || (!selectedAgent && !questionAgent) || busy;

  const primary = () => {
    const label = d.display.primaryAction;
    if (!label) return null;
    switch (label) {
      case 'Merge to main':
        return <PrimaryButton tone="success" disabled={busy} onClick={() => void merge()}>{mergeLabel}</PrimaryButton>;
      case PLAN_AND_START:
      case 'Start work':
      case 'Start again':
      case 'Start anyway':
        return <PrimaryButton disabled={busy} onClick={begin}>{label}</PrimaryButton>;
      case 'Get it unstuck':
        // PAN-3917: there is no stuck flag to clear — recovering the agent is
        // the only door, and the derived attention signal clears itself once
        // the issue moves again.
        return (
          <PrimaryButton
            disabled={busy || !agent}
            onClick={() => { if (agent) actions.recover.mutate({ agentId: agent.id }); }}
          >
            {label}
          </PrimaryButton>
        );
      case 'Tell the agent to fix them':
        return (
          <PrimaryButton disabled={!agent || busy} onClick={() => agent && actions.tell.mutate({ agentId: agent.id, message: 'Please address the review findings and get this back to green.' })}>
            {label}
          </PrimaryButton>
        );
      case 'See what changed':
        return d.prUrl ? <PrimaryButton onClick={() => window.open(d.prUrl!, '_blank', 'noopener')}>{label}</PrimaryButton> : null;
      case 'Answer':
        return <PrimaryButton disabled={busy} onClick={() => composerRef.current?.focus()}>{label}</PrimaryButton>;
      default:
        return null;
    }
  };

  return (
    <div data-component="simple-issue-page" className="h-full w-full overflow-y-auto">
      <div className="mx-auto max-w-3xl px-6 pb-24 pt-6">
        <div className="flex items-center justify-between">
          <BackLink />
          <ModeToggle />
        </div>

        <div className="mt-3.5">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="font-mono">{d.issue.identifier}</span>
            {d.issue.project?.name && <><span>·</span><span>{d.issue.project.name}</span></>}
          </div>
          <h1 className="mt-1 text-[21px] font-medium leading-snug">{d.issue.title}</h1>
        </div>

        <IssueFlywheelAsks issueId={d.issue.identifier} className="mt-4" />
        <SimpleBrowserTabs issueId={d.issue.identifier} />

        <StepsTrack display={d.display} />

        {/* PAN-6014: a permission prompt is answered in the agent's terminal, in its session view. */}
        {permissionAgent && (
          <div data-testid="simple-permission-card" className="mt-4 rounded-2xl border-l-[3px] border-warning bg-card p-4 shadow-[0_1px_2px_rgb(0_0_0/0.05),0_4px_16px_rgb(0_0_0/0.05)] dark:border dark:border-border">
            <div className="text-[15px] font-medium">{S.permissionTitle}</div>
            <div className="mt-0.5 text-xs text-muted-foreground">{S.permissionSub}</div>
            <div className="mt-3">
              <PrimaryButton
                onClick={() => navigateToDecisionSubject({ id: permissionAgent.id, source: 'agent', issueId: d.issue.identifier, view: 'terminal' })}
              >
                {S.permissionOpen}
              </PrimaryButton>
            </div>
          </div>
        )}

        {richQuestion ? (
          <SimpleQuestionCard
            key={questionAgent.pendingAskUserQuestion?.toolUseId}
            agent={questionAgent}
            sending={actions.answer.isPending}
            blockedReason={offline}
            onSend={(text, onSuccess) => actions.answer.mutate({ agentId: questionAgent.id, text }, { onSuccess })}
          />
        ) : permissionAgent ? null : (
          <StatusCard ref={cardRef} display={d.display}>
            {failure && <p className="w-full text-[13px]">{failure.todo}</p>}
            {typeof d.hold === 'object' && d.display.state === 'not-started' && d.hold?.blockers.map((blocker) => (
              <QuietButton key={blocker} onClick={() => { openSimpleIssue(blocker); syncSimpleIssueUrl(blocker); }}>{blocker}</QuietButton>
            ))}
            {/* A question the rich card can't quote (pane-detected, or a payload
                shape it declines) still sits on the agent's screen — show that
                screen so the decision is visible next to the answer box. */}
            {questionAgent && <SimpleTerminalExcerpt agentId={questionAgent.id} />}
            {d.expectation && d.display.state === 'working' && !notStarted && <span className="w-full text-xs text-muted-foreground">{d.expectation}</span>}
            {primary()}
            {d.display.secondaryActions.map((label) =>
              label === 'See what changed' && d.prUrl ? (
                <QuietButton key={label} onClick={() => window.open(d.prUrl!, '_blank', 'noopener')}>{label}</QuietButton>
              ) : label === 'Tell the agent something' ? (
                <QuietButton key={label} onClick={() => composerRef.current?.focus()}>{label}</QuietButton>
              ) : null,
            )}
            {failure?.raw && (
              <details className="w-full text-xs text-muted-foreground">
                <summary className="cursor-pointer">{S.readReport}</summary>
                <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-accent p-3 font-mono text-[11.5px]">{failure.raw}</pre>
              </details>
            )}
            {offline && d.display.primaryAction && <p className="w-full text-xs text-muted-foreground">{offline}</p>}
          </StatusCard>
        )}

        {/* The narrative feed — what it's doing */}
        <section className="mt-6">
          <div className="mt-2.5">
            {agent ? (
              <SimpleActivityFeed
                issue={d.issue}
                agents={d.agents}
                agent={selectedAgent!}
                onSelectAgent={setSelectedAgentId}
                state={d.display.state}
                needsYouReason={d.display.needsYouReason}
              />
            ) : (
              <div className="rounded-xl border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                Nothing to show yet — updates appear here as it works.
              </div>
            )}
          </div>
          {showComposer && (
            <>
              <div className="mt-3 flex items-center gap-2 rounded-2xl border border-input bg-card py-2 pl-3.5 pr-2 focus-within:border-ring">
                <input
                  ref={composerRef}
                  value={composerText}
                  onChange={(e) => setDraft(issueId, e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !busy) sendComposer(); }}
                  disabled={!!offline}
                  aria-label={questionAgent ? S.answerLabel : S.messageLabel}
                  placeholder={questionAgent ? S.answerPlaceholder : S.composerPlaceholder}
                  className="min-w-0 flex-1 bg-transparent text-[13.5px] text-foreground outline-none"
                />
                <button
                  type="button"
                  onClick={sendComposer}
                  disabled={cannotSend}
                  className={cn('flex h-8 w-8 flex-none items-center justify-center rounded-lg', cannotSend ? DISABLED_FILL : PRIMARY_FILL)}
                  aria-label="Send"
                >
                  ➤
                </button>
              </div>
              <div className="mt-1.5 pl-1 text-[11px] text-muted-foreground">{offline ?? (questionAgent ? S.answerHint : asleep ? S.composerWakes : S.composerHint)}</div>
            </>
          )}
        </section>

        {/* Advanced disclosure */}
        <div className="mt-8 rounded-xl border border-border bg-card">
          <button
            type="button"
            onClick={() => openDrawer(d.issue.identifier, 'overview')}
            className="flex w-full items-center gap-2 px-4 py-3 text-left text-[13px] text-muted-foreground hover:text-foreground"
          >
            <span>▸</span> {S.advancedDisclosure}
          </button>
        </div>

        {helpUrl && (
          <div className="mt-6 text-center text-xs text-muted-foreground">
            Something look wrong?{' '}
            <a href={helpUrl} target="_blank" rel="noreferrer" className="text-info-foreground underline underline-offset-2">
              {S.getHelp}
            </a>{' '}
            — a human sees these.
          </div>
        )}
      </div>
    </div>
  );
}

function goToMyWork() {
  useUiMode.getState().closeSimpleIssue();
  syncSimpleIssueUrl(null);
}

function BackLink() {
  return (
    <button type="button" onClick={goToMyWork} className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
      <ArrowLeft size={13} /> {S.backToMyWork.replace('← ', '')}
    </button>
  );
}

/** The issue is not in the read model: it loads, nothing answers, or a live snapshot does not have it (D-10). */
function NoIssue() {
  const live = useConnectionState((s) => s.liveSnapshot);
  const blocked = isWriteBlockedPhase(useConnectionPhase());
  const [title, sub] = live ? [S.notFoundTitle, S.notFoundSub] : blocked ? [S.noAnswerTitle, S.noAnswerSub] : [S.loadingTitle, S.loadingSub];
  return (
    <div data-component="simple-issue-page" className="h-full w-full overflow-y-auto">
      <div className="mx-auto max-w-3xl px-6 pt-6">
        <div className="flex items-center justify-between">
          <BackLink />
          <ModeToggle />
        </div>
        <h1 className="mt-8 text-[21px] font-medium leading-snug">{title}</h1>
        <p className="mb-4 mt-1 text-sm text-muted-foreground">{sub}</p>
        {live && <PrimaryButton onClick={goToMyWork}>{S.backButton}</PrimaryButton>}
      </div>
    </div>
  );
}
