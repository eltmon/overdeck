import { describe, it, expect } from 'vitest';
import type { DerivedIssueState, IssueState } from '@overdeck/contracts';
import { issueStateWords } from '../../../lib/issueStateWords';
import { builderStanding, PLANNING_STANDING, stalledStanding, type IssueStanding } from '../issueStanding';
import { badgeTextParts, resolveFeatureStateBadge } from './featureStateBadge';

const NOW = Date.parse('2026-12-27T12:00:00Z');
const builder = { name: 'Fix login', href: '/conv/41', hint: 'Fix login waits for an answer.', onlyLinked: false };
const building = builderStanding({ ...builder, kind: 'building' });
const waiting = builderStanding({ ...builder, kind: 'waiting' });
const stalled = stalledStanding(0, NOW);

/** The badge as the header builds it: the text of the table and the tone of this module. */
function badge(state: Partial<DerivedIssueState> | undefined, standing: IssueStanding | null = null) {
  const derived = state && { issueId: 'PAN-1', state: 'backlog' as const, ...state };
  const { text } = issueStateWords({ derived, standing, now: NOW });
  return resolveFeatureStateBadge({ text, state: derived?.state, prOutsidePipeline: derived?.prOutsidePipeline, operatorPush: derived?.operatorPush, standing });
}

describe('resolveFeatureStateBadge', () => {
  it.each<[IssueState, string]>([
    ['backlog', 'rest'], ['parked', 'rest'], ['planned', 'rest'], ['working', 'machine'], ['in-review', 'human'], ['changes-requested', 'human'], ['ready', 'human'], ['merged', 'outcome'], ['closed', 'rest'],
  ])('the tone of %s is %s', (state, tone) => {
    expect(badge({ state })).toEqual({ key: state, tone });
  });

  it('a question has the tone of what needs a person, but not on a finished issue (PAN-8028)', () => {
    expect(badge({ state: 'working', attention: 'needs-you' })).toEqual({ key: 'needs-you', tone: 'human' });
    expect(badge({ state: 'merged', attention: 'needs-you' })).toEqual({ key: 'merged', tone: 'outcome' });
  });

  it('knows a wait for the push (PAN-7128) and a pull request outside the pipeline (PAN-4605, PAN-6824)', () => {
    expect(badge({ state: 'working', operatorPush: { status: 'push', at: '', fix: 'f', repos: [] } }, building)).toEqual({ key: 'awaiting-push', tone: 'human' });
    expect(badge({ state: 'in-review', prOutsidePipeline: { prNumber: 7, fix: 'f' } })).toEqual({ key: 'pr-outside-pipeline', tone: 'human' });
    expect(badge({ state: 'in-review', prOutsidePipeline: { prNumber: 7, fix: 'f', workingConversation: 'c' } })).toEqual({ key: 'pr-in-conversation', tone: 'machine' });
  });

  it.each([['building', building, 'machine'], ['waiting', waiting, 'rest'], ['stalled', stalled, 'rest'], ['planning', PLANNING_STANDING, 'specialist']] as const)(
    'has the tone of who works on it: %s (PAN-7562)', (key, standing, tone) => {
      expect(badge({ state: 'planned' }, standing)).toEqual({ key, tone });
    });

  it.each(['in-review', 'changes-requested', 'ready', 'merged', 'closed'] as const)('leaves the badge of an issue that is %s', (state) => {
    expect(badge({ state }, stalled)?.key).toBe(state);
  });

  // PAN-7582: only a conversation is named without a state; Stalled would name a phase nobody knows.
  it('has no badge without a state, but names a conversation or a planner', () => {
    expect(badge(undefined)).toBeNull();
    expect(badge(undefined, stalled)).toBeNull();
    expect(badge(undefined, building)?.key).toBe('building');
    expect(badge(undefined, PLANNING_STANDING)?.key).toBe('planning');
  });
});

describe('badgeTextParts', () => {
  it('cuts a long name and leaves the word whole', () => {
    expect(badgeTextParts('Building: Fix login', building.link)).toEqual(['Building: ', 'Fix login']);
    const long = 'Say which conversation builds an issue';
    expect(badgeTextParts(`Waiting: ${long}`, { text: long, href: '/conv/1' })).toEqual(['Waiting: ', 'Say which conversation buil…']);
  });

  it('has one part when the words do not name the conversation', () => {
    expect(badgeTextParts('Needs you', building.link)).toEqual(['Needs you', '']);
    expect(badgeTextParts('In review', undefined)).toEqual(['In review', '']);
  });
});
