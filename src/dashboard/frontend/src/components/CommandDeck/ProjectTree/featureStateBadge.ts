import type { DerivedOperatorPush, DerivedPrOutsidePipeline, DerivedWorkStart, IssueState, PipelineBucket, SessionNode } from '@overdeck/contracts';
import type { IssueStanding } from '../issueStanding';

export type FeatureStateTone = 'rest' | 'machine' | 'specialist' | 'human' | 'outcome';

export interface FeatureStateBadge {
  /** Stable key: an IssueState, a standing's kind, or 'planning' / 'merged-closeout' / 'closed-tracker'. */
  key: string;
  label: string;
  tone: FeatureStateTone;
  /** Full-sentence tooltip. */
  title: string;
  /** PAN-7562: the conversation that the end of the label names. */
  link?: { text: string; href: string };
}

const LINK_NAME_MAX = 28;

/** The label in two parts, "Building: " and the conversation's name, cut so that the badge fits a narrow column. */
export function badgeLabelParts({ label, link }: FeatureStateBadge): [text: string, name: string] {
  if (!link) return [label, ''];
  const name = link.text.length > LINK_NAME_MAX ? `${link.text.slice(0, LINK_NAME_MAX - 1).trimEnd()}…` : link.text;
  return [label.slice(0, -link.text.length), name];
}

export interface FeatureStateBadgeInput {
  storeState?: IssueState | null;   // useDerivedIssueState(id)?.state
  restState?: IssueState | null;    // feature.state
  sessions?: readonly SessionNode[];
  pipelineBucket?: PipelineBucket;
  rawTrackerState?: string;
  /** PAN-4399: the workspace journal's read on a post-planning auto-start. */
  workStart?: DerivedWorkStart | null;
  /** PAN-4605: an open PR the pipeline never picked up. */
  prOutsidePipeline?: DerivedPrOutsidePipeline | null;
  /** PAN-7128: push_policy is operator and the work waits for the operator's push. */
  operatorPush?: DerivedOperatorPush | null;
  /** PAN-7130: a live pane carries this issue's token right now. */
  agentLive?: boolean;
  /** PAN-7562: who builds the issue, or since when nobody does. */
  standing?: IssueStanding | null;
}

/** In these states the pull request or the closed issue is the news, not who builds it. */
const PAST_BUILDING: ReadonlySet<IssueState> = new Set(['in-review', 'changes-requested', 'ready', 'merged', 'closed']);

const STATE_BADGES: Record<IssueState, Omit<FeatureStateBadge, 'key'>> = {
  backlog: { label: 'Backlog', tone: 'rest', title: 'Open issue with no plan yet.' },
  parked: { label: 'Parked', tone: 'rest', title: 'Parked by the operator; the pipeline will not pick it up.' },
  planned: { label: 'Planned', tone: 'rest', title: 'Planned and waiting for a work agent.' },
  working: { label: 'Working', tone: 'machine', title: 'A work agent owns this issue.' },
  'in-review': { label: 'In review', tone: 'human', title: 'The pull request is in review.' },
  'changes-requested': { label: 'Changes requested', tone: 'human', title: 'Review asked for changes.' },
  ready: { label: 'Ready', tone: 'human', title: 'Approved, green and mergeable — awaiting your merge.' },
  merged: { label: 'Merged', tone: 'outcome', title: 'The pull request is merged.' },
  closed: { label: 'Closed', tone: 'rest', title: 'The tracker issue is closed.' },
};

function hasActivePlanningSession(sessions?: readonly SessionNode[]): boolean {
  if (!sessions) return false;
  return sessions.some(
    (session) => session.type === 'planning' && (session.presence === 'active' || session.presence === 'idle'),
  );
}

function standingBadge({ kind, text, title, link }: IssueStanding): FeatureStateBadge {
  return { key: kind, label: text, tone: kind === 'building' ? 'machine' : 'rest', title, ...(link ? { link } : {}) };
}

export function resolveFeatureStateBadge(input: FeatureStateBadgeInput): FeatureStateBadge | null {
  const state = input.storeState ?? input.restState ?? null;

  if ((state === 'planned' || state === 'backlog' || state === null) && hasActivePlanningSession(input.sessions)) {
    return {
      key: 'planning',
      label: 'Planning',
      tone: 'specialist',
      title: 'A planning agent is writing the plan for this issue.',
    };
  }

  if (state !== null) {
    if (input.operatorPush) {
      return { key: 'awaiting-push', label: 'Waiting for your push', tone: 'human', title: input.operatorPush.fix };
    }
    if (input.prOutsidePipeline?.workingConversation) {
      return { key: 'pr-in-conversation', label: 'In a conversation', tone: 'machine', title: input.prOutsidePipeline.fix };
    }
    if (input.prOutsidePipeline) {
      return { key: 'pr-outside-pipeline', label: 'Review never started', tone: 'human', title: input.prOutsidePipeline.fix };
    }
    if (input.standing && !PAST_BUILDING.has(state)) return standingBadge(input.standing);
    if (input.workStart?.status === 'not-started') {
      return {
        key: 'work-not-started',
        label: 'Work agent not started',
        tone: 'human',
        title: 'Planning finished but the work agent never started. Start it from Needs you or run pan start.',
      };
    }
    if (input.workStart?.status === 'retrying' && input.workStart.held) {
      return {
        key: 'work-start-held',
        label: 'Work start held',
        tone: 'machine',
        title: 'The automatic work-agent start is deferred and held while the Deacon is frozen — unfreeze it, or run pan start.',
      };
    }
    if (input.workStart?.status === 'retrying') {
      return {
        key: 'work-start-retrying',
        label: 'Work start retrying',
        tone: 'machine',
        title: 'The automatic work-agent start was refused and is being retried.',
      };
    }
    // PAN-7130: "working" with no live pane is a branch with commits ahead of
    // main and no agent running it.
    if (state === 'working' && !input.agentLive) {
      return {
        key: 'unmerged-commits',
        label: 'Unmerged commits',
        tone: 'rest',
        title: 'The branch has commits that are not on main, and no agent is running.',
      };
    }
    return { key: state, ...STATE_BADGES[state] };
  }

  if (input.pipelineBucket === 'post_merge_limbo') {
    return { key: 'merged-closeout', label: 'Merged', tone: 'outcome', title: 'Merged; close-out has not run yet.' };
  }

  const rawTrackerState = input.rawTrackerState?.toLowerCase();
  if (rawTrackerState && (rawTrackerState.includes('closed') || rawTrackerState.includes('done') || rawTrackerState.includes('canceled'))) {
    return { key: 'closed-tracker', label: 'Closed', tone: 'rest', title: 'The tracker issue is closed.' };
  }

  // PAN-7582: without a state only a conversation is named. Stalled would name a phase that nobody knows.
  return input.standing?.link ? standingBadge(input.standing) : null;
}
