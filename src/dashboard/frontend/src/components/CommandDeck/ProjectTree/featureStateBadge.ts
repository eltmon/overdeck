/**
 * The tone of an issue's state badge. The text comes from `issueStateWords` and a
 * fact beside it from `issueStateNote` (PAN-8028); this module has no words.
 */
import { ISSUE_WORDS, type DerivedOperatorPush, type DerivedPrOutsidePipeline, type IssueState } from '@overdeck/contracts';
import type { IssueStanding } from '../issueStanding';

export type FeatureStateTone = 'rest' | 'machine' | 'specialist' | 'human' | 'outcome';

export interface FeatureStateBadge {
  /** Stable key: an IssueState, a standing's kind, or one of the keys below. */
  key: string;
  tone: FeatureStateTone;
}

const LINK_NAME_MAX = 28;

/** The words in two parts, "Building: " and the conversation's name, cut so that the badge fits a narrow column. */
export function badgeTextParts(text: string, link: IssueStanding['link']): [text: string, name: string] {
  if (!link || !text.endsWith(link.text)) return [text, ''];
  const name = link.text.length > LINK_NAME_MAX ? `${link.text.slice(0, LINK_NAME_MAX - 1).trimEnd()}…` : link.text;
  return [text.slice(0, -link.text.length), name];
}

export interface FeatureStateBadgeInput {
  /** The badge's text (`IssueStateWords.text`). */
  text: string;
  state: IssueState | undefined;
  /** PAN-4605: an open PR the pipeline never picked up. */
  prOutsidePipeline?: DerivedPrOutsidePipeline;
  /** PAN-7128: push_policy is operator and the work waits for the operator's push. */
  operatorPush?: DerivedOperatorPush;
  /** PAN-7562: who builds the issue, or since when nobody does. */
  standing: IssueStanding | null;
}

/** In these states the pull request or the closed issue is the news, not who builds it. */
const PAST_BUILDING: ReadonlySet<IssueState> = new Set(['in-review', 'changes-requested', 'ready', 'merged', 'closed']);

const STATE_TONES: Record<IssueState, FeatureStateTone> = {
  backlog: 'rest', parked: 'rest', planned: 'rest', working: 'machine', 'in-review': 'human', 'changes-requested': 'human', ready: 'human', merged: 'outcome', closed: 'rest',
};
const STANDING_TONES: Record<IssueStanding['kind'], FeatureStateTone> = { planning: 'specialist', building: 'machine', waiting: 'rest', stalled: 'rest' };

export function resolveFeatureStateBadge({ text, state, prOutsidePipeline, operatorPush, standing }: FeatureStateBadgeInput): FeatureStateBadge | null {
  if (state === 'closed' || state === 'merged') return { key: state, tone: STATE_TONES[state] };
  if (text === ISSUE_WORDS.needsYou) return { key: 'needs-you', tone: 'human' };
  if (state !== undefined) {
    if (operatorPush) return { key: 'awaiting-push', tone: 'human' };
    if (prOutsidePipeline) return prOutsidePipeline.workingConversation ? { key: 'pr-in-conversation', tone: 'machine' } : { key: 'pr-outside-pipeline', tone: 'human' };
  }
  // PAN-7582: without a state only a conversation or a planner is named. Stalled would name a phase that nobody knows.
  if (standing && !(state !== undefined && PAST_BUILDING.has(state)) && (state !== undefined || standing.kind !== 'stalled')) {
    return { key: standing.kind, tone: STANDING_TONES[standing.kind] };
  }
  return state === undefined ? null : { key: state, tone: STATE_TONES[state] };
}
