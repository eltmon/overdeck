/**
 * issueStateWords — what an issue's state says, in the same words on every
 * surface (PAN-7616, PAN-8028): one word for rows and badges, and a headline
 * and a sentence for the top of the issue and its hover card. The words name
 * what the issue waits for. Only a closed issue is called closed or complete.
 * The first line that fits wins. The fixed words are `ISSUE_WORDS`.
 */
import { ISSUE_WORDS, type DerivedIssueState, type DerivedOperatorPush } from '@overdeck/contracts';
import type { Issue } from '../types';
import { isInReviewAgain, presentSpan } from './issueTimes';
import { mergedWords } from './mergedWords';
import { getPipelineIssuePhase, isClosedIssue, shipRowStatus } from './pipeline-state';
import { ticketStatusText, trackerName } from './ticketStatus';
import { progressElsewhere, trackerProgress } from './trackerState';

/** PAN-8011: a plan is written and nobody started the work. */
export const PLANNED_NOT_STARTED = ISSUE_WORDS.plannedNotStarted;

/** PAN-8025: the button of an issue without a plan, wherever it can be started or planned. It opens the plan window. */
export const PLAN_AND_START = 'Plan and start…';

export interface IssueStateWords {
  /** The one word of the issue, for rows and badges. */
  text: string;
  /** What goes on, for the top of the issue and the hover card. */
  headline: string;
  /** What follows, in a whole sentence. */
  sentence: string;
  /** The hover text, where there is more to say. */
  title?: string;
  /** A person has to do something, and the words name it. */
  needsYou?: boolean;
  /** Since when the words hold, in epoch ms, and `null` when nobody knows (PAN-7647). Without it the present step says it. */
  since?: number | null;
}

export interface IssueStateWordsInput {
  derived: DerivedIssueState | undefined;
  /** The tracker's own row. */
  issue?: Issue;
  /** Who builds the issue, or since when nobody does (`issueStanding`). Null where the surface does not name it, as on the phone. */
  standing: { text: string; title: string; kind: 'planning' | 'building' | 'waiting' | 'stalled'; sinceMs?: number | null } | null;
  /** The surface knows by itself whether an agent works. It changes the headline and the sentence, never the word. */
  agentLive?: boolean;
  now: number;
}

/** The sentence ends with it where nobody waits for the operator. */
export const NOTHING_NEEDS_YOU = 'Nothing needs you.';
const REPAIR = 'It has to be repaired before it can merge.';
const LAST_TESTS = { headline: 'Approved, the last tests run', sentence: 'It can merge when they pass.' };

const PUSH_WORDS: Record<DerivedOperatorPush['status'], string> = {
  push: ISSUE_WORDS.awaitingPush,
  'pull-request': ISSUE_WORDS.awaitingPullRequest,
  'nothing-to-push': ISSUE_WORDS.nothingToPush,
};

/** The headline is the word itself. */
const plain = (text: string, sentence: string): IssueStateWords => ({ text, headline: text, sentence });

const READY: IssueStateWords = { text: ISSUE_WORDS.ready, headline: 'Ready to merge', sentence: 'The review is done and all checks passed.' };
const CHANGES_REQUESTED: IssueStateWords = { text: ISSUE_WORDS.changesRequested, headline: 'The review found problems', sentence: 'They get repaired, then the review runs again.' };
const inReview = (text: string): IssueStateWords => ({ text, headline: 'A reviewer reads the change', sentence: NOTHING_NEEDS_YOU });
const PLANNING: IssueStateWords = { text: ISSUE_WORDS.planning, headline: 'An agent plans it', sentence: `The plan comes before any code. ${NOTHING_NEEDS_YOU}` };

const ATTENTION_WORDS = {
  'needs-you': { headline: 'The agent has a question', sentence: 'Work waits until you answer.' },
  stuck: { headline: 'The agent got stuck', sentence: 'It makes no progress.' },
  'api-error': { headline: 'The agent cannot go on', sentence: 'Its model provider answers with errors.' },
  'work-not-started': { headline: 'The work agent did not start', sentence: 'Start the work again.' },
} as const;

/** The headline and the sentence of an issue that needs a look, for a surface that learns of it before the state does. */
export function attentionWords(attention: keyof typeof ATTENTION_WORDS): { headline: string; sentence: string } {
  return ATTENTION_WORDS[attention];
}

/** Why the agent does not go on, for a list to say after the word. Null when neither is the case. */
export function agentStoppedReason(attention: DerivedIssueState['attention']): string | null {
  if (attention !== 'stuck' && attention !== 'api-error') return null;
  const { headline } = attentionWords(attention);
  return headline.charAt(0).toLowerCase() + headline.slice(1);
}

function reviewWords(derived: DerivedIssueState): IssueStateWords {
  const { pr, prOutsidePipeline } = derived;
  const step = presentSpan(derived.times)?.step;
  if (derived.state === 'in-review' && prOutsidePipeline) {
    return prOutsidePipeline.workingConversation
      ? { text: ISSUE_WORDS.builtInConversation, headline: 'A conversation builds it', sentence: 'The review starts after the conversation asks for it.', title: prOutsidePipeline.fix }
      : { text: ISSUE_WORDS.reviewNeverStarted, headline: 'Nobody has reviewed this', sentence: 'There is a pull request, but no review ever ran.', title: prOutsidePipeline.fix };
  }
  if (step === 'build') return CHANGES_REQUESTED;
  if (derived.state === 'changes-requested') return isInReviewAgain(derived) ? inReview(ISSUE_WORDS.inReviewAgain) : CHANGES_REQUESTED;
  if (pr?.approvedAtHead) {
    if (pr.checks === 'red') return plain(ISSUE_WORDS.approvedTestFailed, REPAIR);
    if (pr.mergeable === false) return plain(ISSUE_WORDS.approvedConflicts, 'It can merge after the conflict is gone.');
    if (pr.checksLeft) return { text: `Approved, ${pr.checksLeft} ${pr.checksLeft === 1 ? 'test' : 'tests'} left`, ...LAST_TESTS };
    return pr.checks === 'green' ? READY : { text: ISSUE_WORDS.approvedWaitsForTests, ...LAST_TESTS };
  }
  if (pr?.isDraft) return plain(ISSUE_WORDS.draft, 'The review starts when it is no draft any more.');
  return pr?.checks === 'red' ? plain(ISSUE_WORDS.inReviewTestFailed, REPAIR) : inReview(ISSUE_WORDS.inReview);
}

/** The moment of a standing's words. The present step has it only when it is the step that the words name. */
export function standingSince(derived: DerivedIssueState | undefined, standing: NonNullable<IssueStateWordsInput['standing']>): number | null | undefined {
  if (standing.kind === 'waiting' || standing.kind === 'stalled') return standing.sinceMs ?? null;
  return presentSpan(derived?.times)?.step === (standing.kind === 'planning' ? 'plan' : 'build') ? undefined : null;
}

function closedWords(derived: DerivedIssueState | undefined): IssueStateWords {
  const open = derived?.pr && !derived.pr.merged;
  return {
    text: ISSUE_WORDS.closed,
    headline: open ? 'Its pull request is still open' : ISSUE_WORDS.closed,
    sentence: open ? 'This issue is closed. Close the pull request, or merge it if you still want the change.' : `This issue is closed. ${NOTHING_NEEDS_YOU}`,
  };
}

function mergedIssueWords(derived: DerivedIssueState | undefined, now: number): IssueStateWords {
  const words = mergedWords(derived?.closeOut, now, derived?.times?.spans.some((span) => span.step === 'restart' && span.to !== undefined));
  const ticket = derived?.ticket;
  const next = ticket?.closedOut ? NOTHING_NEEDS_YOU : 'Close out cleans up and leaves the ticket alone.';
  return { ...words, headline: ISSUE_WORDS.merged, sentence: ticket ? `The ticket is ${ticketStatusText(ticket)}. ${next}` : words.title };
}

function taskProgress(issue: Issue | undefined): string {
  const tasks = issue?.taskCounts;
  return tasks && tasks.total > 0 ? `${tasks.completed} of ${tasks.total} tasks are done.` : NOTHING_NEEDS_YOU;
}

/** The headline and the sentence while an agent builds the issue, also for a surface that sees the agent before the state does. */
export function agentBuildsWords(issue: Issue | undefined): { headline: string; sentence: string } {
  return { headline: 'An agent writes the code', sentence: taskProgress(issue) };
}

/** The plan waits. The tracker can say that somebody started without Overdeck (PAN-8035). */
function plannedWords(issue: Issue | undefined): IssueStateWords {
  const progress = trackerProgress(issue);
  const tracker = trackerName(issue?.source);
  const says = progress ? ` ${tracker.charAt(0).toUpperCase()}${tracker.slice(1)} says it is ${progress === 'in_progress' ? 'in progress' : 'in review'}.` : '';
  return plain(ISSUE_WORDS.plannedNotStarted, `The plan is ready. No agent works on it.${says}`);
}

/** Overdeck did nothing for the issue: the tracker says who does, or nobody started it. */
function notStartedWords(derived: DerivedIssueState | undefined, issue: Issue | undefined): IssueStateWords {
  const progress = progressElsewhere(derived, issue);
  if (!progress) return plain(ISSUE_WORDS.notStarted, 'It has no plan yet. An agent plans it first.');
  return plain(
    `${progress === 'in_progress' ? ISSUE_WORDS.inProgressIn : ISSUE_WORDS.inReviewIn} ${trackerName(issue?.source)}`,
    'No Overdeck agent works on it. Ask who does before you start one.',
  );
}

/** PAN-8174: the plan is ready, and Docker refused the workspace a network. After the last retry nobody tries again. */
function waitsForDockerWords(workStart: NonNullable<DerivedIssueState['workStart']>): IssueStateWords {
  const next = workStart.nextRetryAt && !workStart.held ? 'Overdeck keeps trying.' : 'Start it again when there is room.';
  return { text: ISSUE_WORDS.waitsForDockerRoom, headline: 'The work has not started yet', sentence: `Docker has no free network for this issue. ${next}` };
}

/** Before the review: who works on it, or why nobody does. */
function buildWords({ derived, issue, standing, agentLive }: IssueStateWordsInput): IssueStateWords {
  const agentBuilds = agentBuildsWords(issue);
  // The commits of the plan can make the state `working` or the issue stalled before any work started.
  const dockerWait = derived?.workStart?.waitsFor && !(agentLive ?? derived.agentLive) ? waitsForDockerWords(derived.workStart) : null;
  if (dockerWait && standing?.kind === 'stalled') return dockerWait;
  if (standing) {
    const says = standing.kind === 'planning' ? PLANNING
      : agentLive ? agentBuilds
        : standing.kind === 'building' ? { headline: 'A conversation builds it', sentence: agentBuilds.sentence }
          : { headline: 'Nobody works on it now', sentence: standing.title };
    return { headline: says.headline, sentence: says.sentence, text: standing.text, title: standing.title, since: standingSince(derived, standing) };
  }
  // A live planner makes the state `working`.
  if (derived?.plan === 'planning' && (derived.state === 'working' || derived.state === 'planned')) return PLANNING;
  if (dockerWait) return dockerWait;
  if (derived?.state === 'working') {
    return {
      text: ISSUE_WORDS.building,
      ...(agentLive ?? derived.agentLive ? agentBuilds : { headline: 'The work has stopped', sentence: 'It was started, but no agent works on it now.' }),
    };
  }
  const words = derived?.state === 'planned' ? plannedWords(issue)
    : derived?.state === 'parked' ? plain(ISSUE_WORDS.parked, 'Nothing starts it until you unpark it.')
      : notStartedWords(derived, issue);
  // The surface sees the agent before the state does.
  if (agentLive) return { ...words, ...agentBuilds };
  // PAN-5279: an open epic between two parts. One part is on main; the epic is not.
  if (derived?.mergedSlice && derived.state !== 'parked') {
    return { ...words, headline: `One part is merged (#${derived.mergedSlice.number})`, sentence: 'The next part starts when it is picked up.' };
  }
  return words;
}

/** PAN-8466: one part is merged and the next one goes on. The headline says so, whoever works on it. */
function nextPartWords({ derived, issue, standing, agentLive }: IssueStateWordsInput, words: IssueStateWords): IssueStateWords {
  const next = derived?.mergedSlice?.nextPart;
  // Why the work did not start says more.
  if (!next || derived.state === 'parked' || words.text === ISSUE_WORDS.waitsForDockerRoom) return words;
  const headlineOf = (text: string) => text.replace('{merged}', String(next.mergedPart)).replace('{next}', String(next.part));
  if (next.phase === 'planning' || standing?.kind === 'planning') {
    return { ...words, text: PLANNING.text, headline: headlineOf(ISSUE_WORDS.partPlanning), sentence: PLANNING.sentence };
  }
  // The surface can see the agent before the state does.
  if (next.phase === 'building' || agentLive) return { ...words, headline: headlineOf(ISSUE_WORDS.partBuilding), sentence: taskProgress(issue) };
  return { ...words, headline: headlineOf(ISSUE_WORDS.partWaiting), sentence: 'No agent works on it now.' };
}

/** The words of an open issue without what it asks of a person. */
function wordsWithoutAttention(input: IssueStateWordsInput): IssueStateWords {
  const { derived } = input;
  if (derived?.operatorPush) return { ...plain(PUSH_WORDS[derived.operatorPush.status], derived.operatorPush.fix), title: derived.operatorPush.fix };
  if (derived?.state === 'ready') return READY;
  if (derived?.state === 'in-review' || derived?.state === 'changes-requested') return reviewWords(derived);
  return nextPartWords(input, buildWords(input));
}

export function issueStateWords(input: IssueStateWordsInput): IssueStateWords {
  const { derived, issue, now } = input;
  if (derived?.state === 'closed' || (issue && isClosedIssue(issue))) return closedWords(derived);
  // The tracker's membership can know of the merge before the derived state does.
  const merged = derived?.state === 'merged' || (getPipelineIssuePhase(derived, issue) === 'ship' && shipRowStatus(derived, issue) === 'merged');
  if (merged) return mergedIssueWords(derived, now);
  const words = wordsWithoutAttention(input);
  switch (derived?.attention) {
    case 'needs-you':
      return {
        ...words, text: ISSUE_WORDS.needsYou, title: words.text, needsYou: true,
        // PAN-7580: no agent asks here. Only a person can move the refused merge, and the refusal says how.
        ...(derived.mergeRefusal ? { headline: 'The merge needs you', sentence: derived.mergeRefusal.text } : attentionWords('needs-you')),
      };
    case 'work-not-started':
      // These words already say why it did not start.
      return words.text === ISSUE_WORDS.waitsForDockerRoom ? words : { ...words, ...attentionWords(derived.attention) };
    case 'stuck':
    case 'api-error':
      return { ...words, ...attentionWords(derived.attention) };
    default:
      return derived?.mergeRefusal ? { ...words, title: derived.mergeRefusal.text } : words;
  }
}

/** A fact that the word does not say, for a muted text beside it. The word stays the state of the issue. */
export interface IssueStateNote {
  key: 'work-not-started' | 'work-start-held' | 'work-start-retrying' | 'unmerged-commits';
  text: string;
  title: string;
}

export function issueStateNote({ derived, agentLive }: Pick<IssueStateWordsInput, 'derived' | 'agentLive'>): IssueStateNote | null {
  if (!derived || derived.operatorPush || derived.prOutsidePipeline) return null;
  const { workStart } = derived;
  if (workStart?.status === 'not-started') {
    return { key: 'work-not-started', text: 'Work agent not started', title: 'Planning finished but the work agent never started. Start it from Needs you or run pan start.' };
  }
  if (workStart?.held) {
    return { key: 'work-start-held', text: 'Work start held', title: 'The automatic work-agent start is deferred and held while the Deacon is frozen — unfreeze it, or run pan start.' };
  }
  if (workStart) return { key: 'work-start-retrying', text: 'Work start retrying', title: 'The automatic work-agent start was refused and is being retried.' };
  // PAN-7130: "working" with no live pane is a branch with commits ahead of main and no agent running it.
  if (derived.state === 'working' && !(agentLive ?? derived.agentLive)) {
    return { key: 'unmerged-commits', text: 'Unmerged commits', title: 'The branch has commits that are not on main, and no agent is running.' };
  }
  return null;
}
