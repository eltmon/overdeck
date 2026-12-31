/**
 * PAN-2908 · C-BOARD — the "Needs you" strip.
 *
 * PAN-5413: the strip's count is the shared Needs-you selector
 * (useNeedsYouItems), so it matches the top bar. Simple reasons the selector
 * does not count — planned issues that nobody started, stuck agents, review problems —
 * render as two labelled groups (Planned, not started / Having trouble) in the
 * same strip, outside the count.
 *
 * PAN-6511 (WI-5, D-2, D-3, D-11): an answerable card (question, plan
 * approval, single permission request) renders `BoardDecision`, which
 * answers it inline, instead of opening the app-wide modal. While the strip
 * is visible and the issue drawer is closed, it holds those modals itself
 * (`useLoopPopupHold().board`) so the card is the only place to answer —
 * opening the drawer releases the hold; closing it again re-applies it, and
 * unmounting the strip always clears it.
 *
 * PAN-6511 (WI-6, D-10): Work owns the project and search filters; the
 * strip only reads them (`project`, `query`), the same shared filter
 * KanbanBoard already applies to its columns.
 */
import { countNeedsYou } from '@overdeck/contracts';
import { useEffect, useMemo } from 'react';
import { useDashboardStore } from '../../lib/store';
import type { BackendPane, Issue } from '../../types';
import type { AgentSnapshot } from '@overdeck/contracts';
import { bucketSimpleHome, deriveSimpleIssue, type SimpleIssueDerivation, type NeedsYouKind } from '../../lib/simple/derive';
import { useSimpleActions } from '../../lib/simple/useSimpleActions';
import { useStartIssue } from '../../lib/simple/useStartIssue';
import { useWordsOf } from '../issue-times/useWordsOf';
import { useProjectResolver } from '../../lib/selectors/projectOf';
import { gapsOf, needsYouCount, stillReading, useNeedsYouGaps } from '../../lib/needsYouPush';
import { useNeedsYouItems, type NeedsYouItem } from '../../lib/selectors/needsYou';
import { simpleNeedsYouCards, simpleSecondarySections, type SimpleNeedsYouCard } from '../../lib/simple/needsYouCards';
import { FIX_FINDINGS_LABEL, FIX_FINDINGS_MESSAGE, RECOVER_LABEL, SIMPLE_STRINGS } from '../../lib/simple/strings';
import type { Decision } from '../../lib/useDecisions';
import { useDecisions } from '../../lib/useDecisions';
import { useLoopPopupHold } from '../../lib/loop/loopPopupHold';
import { queueItemKind } from '../needsYou/DecisionAnswer';
import { matchesWorkQuery, workUrlForTab } from '../../lib/work/workRoute';
import { AgentQuestionCard } from '../needsYou/AgentQuestionCard';
import { NeedsYouRowActions } from '../needsYou/NeedsYouRowActions';
import { QuestionCard } from '../needsYou/QuestionCard';
import { IssueOpener } from '../issue-link/IssueOpener';
import { BoardDecision } from './factory-answers';

const KIND_TONE: Record<NeedsYouKind, string> = {
  question: 'border-warning/40',
  'start-work': 'border-warning/40',
  problems: 'border-warning/40',
  stuck: 'border-destructive/40',
};

export function NeedsYouRow({
  item,
  kind,
  asks,
  onOpen,
}: {
  item: SimpleIssueDerivation;
  kind: NeedsYouKind;
  /** The Needs-you item that asks, for `kind` question. */
  asks?: NeedsYouItem;
  onOpen: (id: string) => void;
}) {
  const actions = useSimpleActions();
  const agent = item.primaryAgent;
  const busy = actions.tell.isPending || actions.recover.isPending;
  // PAN-4399, PAN-7978: a start that failed says so, never that a plan is merely ready.
  const { start, pending: starting, problem } = useStartIssue(item.issue.identifier);
  const startProblem = kind === 'start-work' ? problem : null;
  const label = startProblem ? SIMPLE_STRINGS.home.startFailed : item.display.title;

  return (
    <div className={`flex-none w-[340px] rounded-xl border bg-card p-3 shadow-sm ${KIND_TONE[kind]}`} data-needs-you={item.issue.identifier}>
      {/* PAN-8276: the words stay on one line and the sentence below has two, so the board keeps its place when they change. */}
      <div className="flex items-center gap-2">
        <IssueOpener issueId={item.issue.identifier} className="shrink-0 font-mono text-[10px] text-muted-foreground" />
        <span title={label} className="min-w-0 truncate text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{label}</span>
        {kind === 'question' && <span className="text-[10px] text-muted-foreground">Question</span>}
      </div>
      <IssueOpener issueId={item.issue.identifier} data-testid="board-strip-title" className="mt-1 block w-fit max-w-full truncate text-xs font-medium">
        {item.issue.title}
      </IssueOpener>
      {asks ? <QuestionCard item={asks} className="mt-2 max-h-60 overflow-y-auto" /> : (
        <div className="mt-1 min-h-[2lh] text-[11.5px] text-muted-foreground line-clamp-2" title={startProblem?.raw ?? undefined}>
          {startProblem ? `${startProblem.text} ${startProblem.todo}` : item.display.sentence}
        </div>
      )}
      <div className="mt-2 flex items-center gap-2">
        {kind === 'start-work' && (
          <button
            disabled={starting}
            onClick={start}
            className="h-7 rounded-md bg-primary px-2.5 text-[11px] font-medium text-primary-foreground disabled:opacity-40"
          >
            {starting ? SIMPLE_STRINGS.home.starting : startProblem ? SIMPLE_STRINGS.home.startAgain : 'Start work'}
          </button>
        )}
        {kind === 'problems' && (
          <button
            disabled={!agent || busy}
            onClick={() => agent && actions.tell.mutate({ agentId: agent.id, message: FIX_FINDINGS_MESSAGE })}
            className="h-7 rounded-md bg-primary px-2.5 text-[11px] font-medium text-primary-foreground disabled:opacity-40"
          >
            {FIX_FINDINGS_LABEL}
          </button>
        )}
        {kind === 'stuck' && (
          <button
            disabled={busy || !agent}
            onClick={() => agent && actions.recover.mutate({ agentId: agent.id })}
            className="h-7 rounded-md bg-primary px-2.5 text-[11px] font-medium text-primary-foreground disabled:opacity-40"
          >
            {RECOVER_LABEL}
          </button>
        )}
        <button
          onClick={() => onOpen(item.issue.identifier)}
          className="ml-auto h-7 flex-none rounded-md border border-input px-2.5 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          Open
        </button>
      </div>
    </div>
  );
}

function StripCardView({
  card,
  decisions,
  onOpenIssue,
}: {
  card: SimpleNeedsYouCard;
  decisions: readonly Decision[];
  onOpenIssue: (id: string) => void;
}) {
  // PAN-6511 (D-2): a question, plan approval or single permission request
  // answers inline on the Board instead of opening the app-wide modal.
  if (queueItemKind(card.item) !== 'open') {
    return <BoardDecision item={card.item} decisions={decisions} onOpenIssue={onOpenIssue} />;
  }
  const question = card.item.decision?.agentQuestion;
  if (question) return <AgentQuestionCard question={question} className="w-[340px] flex-none self-start" />;
  if (card.card === 'item' || !card.derivation) {
    return <NeedsYouItemRow item={card.item} onOpen={() => card.item.open()} />;
  }
  const subject = card.item.subject;
  return (
    <NeedsYouRow
      // card.item.key stays `issue:<ID>` even when the first subject on that
      // issue changes (a question answered, a different agent asking next);
      // keying on the subject's agent remounts the row so a typed-but-unsent
      // draft never survives onto a different agent's question.
      key={subject?.agentId ?? card.item.key}
      item={card.derivation}
      kind={card.card}
      asks={card.card === 'question' && subject ? card.item : undefined}
      onOpen={onOpenIssue}
    />
  );
}

function NeedsYouItemRow({ item, onOpen }: { item: NeedsYouItem; onOpen: () => void }) {
  return (
    <div className="flex-none w-[340px] rounded-xl border bg-card p-3 shadow-sm border-warning/40" data-needs-you-item={item.key}>
      <div className="text-xs font-medium">{item.issueId ? <IssueOpener issueId={item.issueId}>{item.title}</IssueOpener> : item.title}</div>
      <div className="mt-1 text-[11.5px] text-muted-foreground line-clamp-2">{item.ask}</div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <NeedsYouRowActions item={item} />
        <button
          onClick={onOpen}
          className="ml-auto h-7 flex-none rounded-md border border-input px-2.5 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          Open
        </button>
      </div>
    </div>
  );
}

export function NeedsYouStrip({ onOpenIssue, project = null, query = '' }: { onOpenIssue: (id: string) => void; project?: string | null; query?: string }) {
  const issuesRaw = useDashboardStore((s) => s.issuesRaw);
  const agentsById = useDashboardStore((s) => s.agentsById);
  const derivedByIssueId = useDashboardStore((s) => s.derivedIssueStateByIssueId);
  const panesById = useDashboardStore((s) => s.backendPanesById);
  const wordsOf = useWordsOf();

  const { byIdentifier, bucketNeeds } = useMemo(() => {
    const issues = (issuesRaw as Issue[]) ?? [];
    const allAgents = Object.values(agentsById ?? {}) as AgentSnapshot[];
    const agentsByIssue = new Map<string, AgentSnapshot[]>();
    for (const a of allAgents) {
      const key = a.issueId?.toLowerCase();
      if (!key) continue;
      const list = agentsByIssue.get(key) ?? [];
      list.push(a);
      agentsByIssue.set(key, list);
    }
    // The backend's pane inventory is what makes an issue "running" rather
    // than "waiting on you" — bucket it per issue so each derivation sees its
    // own panes.
    const panesByIssue = new Map<string, BackendPane[]>();
    for (const pane of Object.values(panesById ?? {})) {
      const key = pane.issue?.toLowerCase();
      if (!key) continue;
      const list = panesByIssue.get(key) ?? [];
      list.push(pane);
      panesByIssue.set(key, list);
    }
    const panesOf = (issue: Issue) => panesByIssue.get(issue.identifier.toLowerCase()) ?? [];
    const derivations = issues.map((issue) =>
      deriveSimpleIssue(
        issue,
        wordsOf(issue.identifier),
        agentsByIssue.get(issue.identifier.toLowerCase()) ?? [],
        derivedByIssueId?.[issue.identifier],
        panesOf(issue),
      ),
    );
    return {
      byIdentifier: new Map(derivations.map((d) => [d.issue.identifier.toLowerCase(), d])),
      bucketNeeds: bucketSimpleHome(derivations).needsYou,
    };
  }, [issuesRaw, agentsById, derivedByIssueId, panesById, wordsOf]);

  const needsItems = useNeedsYouItems();
  const needsGaps = gapsOf(useNeedsYouGaps(), project ?? null);
  const resolver = useProjectResolver();
  // PAN-6511 (WI-6, D-10): filter the shared list by Work's project/search
  // before building cards, so the count matches what is actually shown.
  // The React Compiler memoizes this component, so these stay plain consts.
  const filteredNeedsItems = needsItems.filter((it) =>
    (!project || it.projectKey === project) && matchesWorkQuery([it.title, it.issueId], query),
  );
  const cards = useMemo(() => simpleNeedsYouCards(filteredNeedsItems, byIdentifier), [filteredNeedsItems, byIdentifier]);
  // Secondary sections (Planned, not started / Having trouble) compute "already
  // covered" against the full, unfiltered list — an issue the filter hides
  // from the main count must not look uncovered — then filter the result.
  const secondary = useMemo(() => simpleSecondarySections(bucketNeeds, needsItems), [bucketNeeds, needsItems]);
  const filteredReadyToStart = secondary.readyToStart.filter((d) =>
    (!project || resolver.issue(d.issue.identifier) === project) && matchesWorkQuery([d.issue.identifier, d.issue.title], query),
  );
  const filteredTrouble = secondary.trouble.filter((t) =>
    (!project || resolver.issue(t.derivation.issue.identifier) === project) && matchesWorkQuery([t.derivation.issue.identifier, t.derivation.issue.title], query),
  );
  const needsCount = countNeedsYou(filteredNeedsItems);
  // Six cards fit; a card can hold more than one question.
  const moreCount = countNeedsYou(filteredNeedsItems.slice(6));

  const decisions = useDecisions();

  // PAN-6511 (D-3): while the strip is on screen and the issue drawer is
  // closed, its BoardDecision cards are the only place to answer a question,
  // plan or permission request — hold the app-wide modals for the same
  // subjects. Opening the drawer (or leaving the Board) releases the hold.
  const drawerIssueId = useDashboardStore((s) => s.drawer.issueId);
  useEffect(() => {
    useLoopPopupHold.getState().setBoard(drawerIssueId == null);
  }, [drawerIssueId]);
  useEffect(() => () => useLoopPopupHold.getState().setBoard(false), []);

  if (needsCount === 0 && filteredReadyToStart.length === 0 && filteredTrouble.length === 0) return null;

  return (
    <div className="mb-3 flex items-stretch gap-2.5 overflow-x-auto border-b border-border bg-warning/5 px-4 py-3" data-component="needs-you-strip">
      <div className="flex flex-none flex-col justify-center pr-1">
        <span className="text-[11px] font-medium uppercase tracking-[0.1em] text-muted-foreground">Needs you</span>
        <span className="text-xl font-medium text-warning-foreground" data-testid="needs-you-strip-count">{needsYouCount(needsCount, needsGaps)}</span>
      </div>
      {cards.slice(0, 6).map((c) => (
        <div key={c.item.key} data-testid="needs-you-strip-row" data-needs-you-key={c.item.key} className="flex flex-none">
          <StripCardView card={c} decisions={decisions} onOpenIssue={onOpenIssue} />
        </div>
      ))}
      {moreCount > 0 && (
        <button
          type="button"
          data-testid="needs-you-strip-more"
          onClick={() => {
            window.history.pushState({ tab: 'loop' }, '', workUrlForTab('loop'));
            window.dispatchEvent(new PopStateEvent('popstate'));
          }}
          className="flex flex-none items-center px-2 text-xs text-muted-foreground hover:text-foreground hover:underline"
        >
          {stillReading(needsGaps) ? 'More in Loop' : `+${moreCount} more in Loop`}
        </button>
      )}
      {filteredReadyToStart.length > 0 && (
        <div className="flex flex-none items-stretch gap-2.5 border-l border-border pl-2.5" data-testid="needs-you-strip-ready-to-start">
          <div className="flex flex-none flex-col justify-center pr-1">
            <span className="text-[11px] font-medium uppercase tracking-[0.1em] text-muted-foreground">{SIMPLE_STRINGS.home.readyToStartTitle}</span>
            <span className="text-xl font-medium text-muted-foreground">{filteredReadyToStart.length}</span>
          </div>
          {filteredReadyToStart.slice(0, 6).map((d) => (
            <NeedsYouRow key={d.issue.identifier} item={d} kind="start-work" onOpen={onOpenIssue} />
          ))}
          {filteredReadyToStart.length > 6 && (
            <div className="flex flex-none items-center px-2 text-xs text-muted-foreground">+{filteredReadyToStart.length - 6} more</div>
          )}
        </div>
      )}
      {filteredTrouble.length > 0 && (
        <div className="flex flex-none items-stretch gap-2.5 border-l border-border pl-2.5" data-testid="needs-you-strip-having-trouble">
          <div className="flex flex-none flex-col justify-center pr-1">
            <span className="text-[11px] font-medium uppercase tracking-[0.1em] text-muted-foreground">{SIMPLE_STRINGS.home.troubleTitle}</span>
            <span className="text-xl font-medium text-muted-foreground">{filteredTrouble.length}</span>
          </div>
          {filteredTrouble.slice(0, 6).map((t) => (
            <NeedsYouRow key={t.derivation.issue.identifier} item={t.derivation} kind={t.kind} onOpen={onOpenIssue} />
          ))}
          {filteredTrouble.length > 6 && (
            <div className="flex flex-none items-center px-2 text-xs text-muted-foreground">+{filteredTrouble.length - 6} more</div>
          )}
        </div>
      )}
    </div>
  );
}
