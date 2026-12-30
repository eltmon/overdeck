/**
 * PAN-2908 · C-SIMPLE — one issue, simple mode.
 * PAN-3090 — narrative feed.
 *
 * Composition: status card (one plain sentence + ONE primary action) — or the
 * shared question card (PAN-8026) when an agent waits for an answer —
 * the four-step progress track (amber "waiting on you" when blocked), the
 * narrative "What it's doing" feed (kickoff prompt collapsed to a system
 * line, prose clamped, tool calls as one-line actions) with a steering
 * composer, and an Advanced disclosure that opens the full operator drawer.
 * No destructive actions here.
 */
import { useMemo, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { hasDetectedToolPermission, useDashboardStore } from '../../lib/store';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { useNeedsYouItems } from '../../lib/selectors/needsYou';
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
import { useWordsOf } from '../issue-times/useWordsOf';
import { IssueFlywheelAsks } from '../issue-view/IssueFlywheelAsks';
import { queueItemKind } from '../needsYou/DecisionAnswer';
import { QuestionCard } from '../needsYou/QuestionCard';
import { SimpleActivityFeed } from './SimpleActivityFeed';
import { SimpleBrowserTabs } from './SimpleBrowserTabs';
import { StartReport } from './StartReport';
import { cn } from '../../lib/utils';
import { DISABLED_FILL, ModeToggle, PRIMARY_FILL, PrimaryButton, QuietButton, StatusCard, StepsTrack } from './parts';

const S = SIMPLE_STRINGS.issue;

export function SimpleIssuePage({ issueId }: { issueId: string }) {
  useOpenClaim({ issue: issueId });
  const issuesRaw = useDashboardStore((s) => s.issuesRaw);
  const agentsById = useDashboardStore((s) => s.agentsById);
  const derivedByIssueId = useDashboardStore((s) => s.derivedIssueStateByIssueId);
  const panesById = useDashboardStore((s) => s.backendPanesById);
  const wordsOf = useWordsOf();
  const openDrawer = useDashboardStore((s) => s.openIssue);
  const openSimpleIssue = useUiMode((s) => s.openSimpleIssue);
  const actions = useSimpleActions();
  const needsYou = useNeedsYouItems();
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
  const hold = useStartHold(issueId, !!read?.derived && deriveSimpleIssue(read.issue, wordsOf(issueId), read.agents, read.derived, read.panes).startable);
  const offline = isWriteBlockedPhase(useConnectionPhase()) ? OFFLINE_ACTION_REASON : undefined;

  if (!read) return <NoIssue />;
  const { issue, agents, derived, panes } = read;
  const d = deriveSimpleIssue(issue, wordsOf(issueId), agents, derived, panes, { ...starting, hold });
  const agent = d.primaryAgent;
  // A plan agent that merely ended its turn has nothing to answer, so only a
  // real open decision, or a permission prompt (PAN-6014), counts as asking.
  const asking = d.display.needsYouReason === 'question' || d.agents.some((a) => hasDetectedToolPermission(a));
  const asks = needsYou.filter((item) => item.subject && item.issueId?.toUpperCase() === issue.identifier.toUpperCase()
    && (asking || queueItemKind(item) !== 'open'));
  // The cards say it all, with their own Send: no status card and no second text box.
  const answersAbove = asking && asks.length > 0;
  // The feed's switcher owns this selection; the composer below always talks
  // to the agent you're looking at.
  const selectedAgent = d.agents.find((a) => a.id === selectedAgentId) ?? agent;
  const helpUrl = getHelpUrl(d.issue);
  const busy = actions.tell.isPending || actions.recover.isPending || merging || !!offline;
  // PAN-7978: a message needs an agent, and an issue that somebody started and nobody finished.
  const closed = ['merged', 'done', 'canceled'].includes(d.pipelineState);
  const notStarted = d.display.step === null || d.display.start === 'preparing';
  const showComposer = !answersAbove && !!selectedAgent && !closed && (!notStarted || (d.pipelineState === 'generic' && !isEndedAgent(selectedAgent)));
  const asleep = !!selectedAgent && (isEndedAgent(selectedAgent) || (d.pipelineState === 'in_progress_work_idle' && selectedAgent.role === 'work'));

  const failure = d.display.start === 'failed' ? starting.problem : null;

  const sendComposer = () => {
    const text = composerText.trim();
    if (!text) return;
    const sent = selectedAgent && actions.tell.mutateAsync({ agentId: selectedAgent.id, message: text });
    // The text stays until it arrived. A failure is shown by the action itself.
    sent?.then(() => clearSent(issueId, text), () => {});
  };

  // Start goes away when it is pressed, so the focus moves to the card that says what happens.
  const begin = () => {
    cardRef.current?.focus();
    starting.start();
  };

  const cannotSend = !composerText.trim() || !selectedAgent || busy;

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
        // The question was closed without an answer in this tab: asking for it again brings its card back.
        return <PrimaryButton disabled={busy || !d.pendingInputAgent} onClick={() => { if (d.pendingInputAgent) useAskUserQuestionUiStore.getState().requestReopen(d.pendingInputAgent.id); }}>{label}</PrimaryButton>;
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

        {asks.map((item) => <QuestionCard key={item.key} item={item} className="mt-4" />)}

        {answersAbove ? null : (
          <StatusCard ref={cardRef} display={d.display}>
            {failure && <p className="w-full text-[13px]">{failure.todo}</p>}
            {typeof d.hold === 'object' && d.display.state === 'not-started' && d.hold?.blockers.map((blocker) => (
              <QuietButton key={blocker} onClick={() => { openSimpleIssue(blocker); syncSimpleIssueUrl(blocker); }}>{blocker}</QuietButton>
            ))}
            {d.expectation && d.display.state === 'working' && !notStarted && <span className="w-full text-xs text-muted-foreground">{d.expectation}</span>}
            {primary()}
            {d.display.secondaryActions.map((label) =>
              label === 'See what changed' && d.prUrl ? (
                <QuietButton key={label} onClick={() => window.open(d.prUrl!, '_blank', 'noopener')}>{label}</QuietButton>
              ) : label === 'Tell the agent something' ? (
                <QuietButton key={label} onClick={() => composerRef.current?.focus()}>{label}</QuietButton>
              ) : null,
            )}
            <StartReport raw={failure?.raw ?? null} />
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
                  aria-label={S.messageLabel}
                  placeholder={S.composerPlaceholder}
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
              <div className="mt-1.5 pl-1 text-[11px] text-muted-foreground">{offline ?? (asleep ? S.composerWakes : S.composerHint)}</div>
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
