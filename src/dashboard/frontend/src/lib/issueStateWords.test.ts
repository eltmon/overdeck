import { describe, expect, it } from 'vitest';
import type { DerivedIssueState, IssueStep } from '@overdeck/contracts';
import type { Issue } from '../types';
import { issueStateWords, type IssueStateWordsInput } from './issueStateWords';

const NOW = Date.parse('2026-12-27T12:00:00Z');
const PR = { url: 'https://example.test/pull/8', number: 8, reviewState: 'none', checks: 'pending', mergeable: true } as const;
type Pr = NonNullable<DerivedIssueState['pr']>;
type Standing = NonNullable<IssueStateWordsInput['standing']>;

const at = (step: IssueStep): Partial<DerivedIssueState> => ({ times: { spans: [{ step, from: NOW - 60_000 }] } });
const review = (pr: Partial<Pr>, over: Partial<DerivedIssueState> = {}): Partial<DerivedIssueState> => ({ state: 'in-review', pr: { ...PR, ...pr }, ...over });
const approved = (pr: Partial<Pr>) => review({ approvedAtHead: true, ...pr });
const merged = (closeOut?: DerivedIssueState['closeOut'], over: Partial<DerivedIssueState> = {}): Partial<DerivedIssueState> => ({ state: 'merged', ...(closeOut ? { closeOut } : {}), ...over });
const closesIn = (minutes: number) => ({ status: 'scheduled' as const, closesAt: new Date(NOW + minutes * 60_000).toISOString() });
const push = (status: 'push' | 'pull-request' | 'nothing-to-push'): Partial<DerivedIssueState> => ({ state: 'working', operatorPush: { status, at: '', fix: 'Do this.', repos: [] } });
const outside = { prNumber: 8, fix: 'Ask for a review.' };
const restarted: Partial<DerivedIssueState> = { times: { spans: [{ step: 'restart', from: NOW - 90_000, to: NOW - 60_000 }, { step: 'closing', from: NOW - 60_000 }] } };

const ROWS: Array<[string, Partial<DerivedIssueState>]> = [
  ['Closed', { state: 'closed' }],
  ['Merged, waits for a restart', merged({ status: 'not-live' })],
  ['Live, closes by itself in 39 min', merged(closesIn(39), restarted)],
  ['Merged, closes by itself in 39 min', merged(closesIn(38.5))],
  ['Merged, closes by itself in 2h 5m', merged(closesIn(125))],
  ['Live, closes by itself soon', merged(closesIn(0), restarted)],
  ['Merged, not closed: it is parked', merged({ status: 'held', reason: 'it is parked' })],
  ['Merged, close it yourself', merged({ status: 'manual' })],
  ['Merged', merged()],
  ['Ready, waiting for your push', push('push')],
  ['Pushed, waiting for the pull request', push('pull-request')],
  ['Finished, nothing to push', push('nothing-to-push')],
  ['Approved, waits for the merge', { state: 'ready' }],
  ['Review never started', review({}, { prOutsidePipeline: outside })],
  ['Built in a conversation', review({}, { prOutsidePipeline: { ...outside, workingConversation: 'c' } })],
  ['Changes requested', review({}, at('build'))],
  ['Changes requested', { ...review({ reviewState: 'changes-requested' }, at('build')), state: 'changes-requested' }],
  ['Changes requested', { state: 'changes-requested' }],
  ['In review again', { state: 'changes-requested', ...at('review') }],
  ['Approved, a test failed', approved({ checks: 'red', checksLeft: 3 })],
  ['Approved, conflicts with main', approved({ mergeable: false })],
  ['Approved, 2 tests left', approved({ checksLeft: 2 })],
  ['Approved, 1 test left', approved({ checksLeft: 1 })],
  ['Approved, waits for the merge', approved({ checks: 'green', checksLeft: 0, mergeable: null })],
  ['Approved, waits for its tests', approved({ checks: 'unknown' })],
  ['Draft pull request', review({ isDraft: true, checks: 'red' })],
  ['In review, a test failed', review({ checks: 'red' }, at('review'))],
  ['In review', review({}, at('review'))],
  ['Building', { state: 'working', ...at('build') }],
  ['Planning', { state: 'working', plan: 'planning', ...at('plan') }],
  ['Planning', { state: 'planned', plan: 'planning' }],
  ['Planned, not started', { state: 'planned' }],
  ['Parked', { state: 'parked' }],
  ['Not started', { state: 'backlog' }],
];

describe('issueStateWords (PAN-7616)', () => {
  it.each(ROWS)('%s: %j', (text, state) => {
    const words = issueStateWords({ derived: { issueId: 'PAN-1', state: 'backlog', ...state }, now: NOW });
    expect(words.text).toBe(text);
    // FR-6: only a closed issue is complete.
    expect(`${words.text} ${words.title ?? ''}`).not.toMatch(/complete|done/i);
  });

  it('says who builds it in place of the bare state, but not of an issue that is past the build', () => {
    const standing = { kind: 'building', text: 'Building: Fix login', title: 'Fix login is building it.' } as const;
    const words = (state: DerivedIssueState['state']) => issueStateWords({ derived: { issueId: 'PAN-1', state }, standing, now: NOW }).text;
    for (const state of ['working', 'planned', 'parked', 'backlog'] as const) expect(words(state)).toBe('Building: Fix login');
    expect(words('in-review')).toBe('In review');
    expect(words('merged')).toBe('Merged');
  });

  it.each<[string, Pick<Standing, 'kind' | 'sinceMs'>, DerivedIssueState['state'], IssueStep, number | null | undefined]>([
    ['a planner in the planning step', { kind: 'planning' }, 'planned', 'plan', undefined],
    ['a planner in another step', { kind: 'planning' }, 'planned', 'start', null],
    ['a builder in the building step', { kind: 'building' }, 'working', 'build', undefined],
    ['a builder of a planned issue', { kind: 'building' }, 'planned', 'start', null],
    ['a conversation that waits', { kind: 'waiting', sinceMs: 7 }, 'planned', 'start', 7],
    ['a conversation that went on', { kind: 'waiting' }, 'working', 'build', null],
    ['a stalled issue', { kind: 'stalled', sinceMs: 5 }, 'working', 'build', 5],
    ['a stalled issue without a known activity', { kind: 'stalled', sinceMs: null }, 'working', 'build', null],
    ['a review, whatever the standing says', { kind: 'waiting', sinceMs: 7 }, 'in-review', 'review', undefined],
  ])('says since when its own words hold: %s (PAN-7647)', (_name, standing, state, step, since) => {
    const derived = { issueId: 'PAN-1', state, ...at(step) };
    expect(issueStateWords({ derived, standing: { text: 't', title: 'h', ...standing }, now: NOW }).since).toBe(since);
  });

  it('believes the tracker that it is closed, and its membership that it is merged', () => {
    const row = (over: Partial<Issue>) => ({ identifier: 'PAN-1', status: 'In Progress', labels: [], ...over }) as Issue;
    const derived = { issueId: 'PAN-1', state: 'working' } as const;
    expect(issueStateWords({ derived, issue: row({ stateType: 'completed' }), now: NOW }).text).toBe('Closed');
    const limbo = row({ pipelineMembership: { available: true, inPipeline: true, bucket: 'post_merge_limbo', labelDrift: null } });
    expect(issueStateWords({ derived, issue: limbo, now: NOW }).text).toBe('Merged');
    expect(issueStateWords({ derived: undefined, now: NOW }).text).toBe('Not started');
  });

  it('has what a person can do as the hover text', () => {
    const words = (state: Partial<DerivedIssueState>) => issueStateWords({ derived: { issueId: 'PAN-1', state: 'backlog', ...state }, now: NOW });
    expect(words(push('push')).title).toBe('Do this.');
    expect(words(review({}, { prOutsidePipeline: outside })).title).toBe('Ask for a review.');
    expect(words({ state: 'ready', mergeRefusal: { text: 'Sign the commits.', url: 'u' } }).title).toBe('Sign the commits.');
    expect(words(merged({ status: 'held', reason: 'r', details: 'Full.', needsYou: true }))).toMatchObject({ title: 'Full. Overdeck looks again by itself.', needsYou: true });
  });
});
