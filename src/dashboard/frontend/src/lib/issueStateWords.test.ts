import { describe, expect, it } from 'vitest';
import { ISSUE_STATES, ISSUE_WORDS, type DerivedIssueState, type IssueStep } from '@overdeck/contracts';
import type { Issue } from '../types';
import { attentionWords, issueStateNote, issueStateWords, type IssueStateWordsInput } from './issueStateWords';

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

const row = (over: Partial<Issue>) => ({ identifier: 'PAN-1', status: 'In Progress', labels: [], ...over }) as Issue;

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
    const words = issueStateWords({ derived: { issueId: 'PAN-1', state: 'backlog', ...state }, standing: null, now: NOW });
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
    const derived = { issueId: 'PAN-1', state: 'working' } as const;
    expect(issueStateWords({ derived, issue: row({ stateType: 'completed' }), standing: null, now: NOW }).text).toBe('Closed');
    const limbo = row({ pipelineMembership: { available: true, inPipeline: true, bucket: 'post_merge_limbo', labelDrift: null } });
    expect(issueStateWords({ derived, issue: limbo, standing: null, now: NOW }).text).toBe('Merged');
    expect(issueStateWords({ derived: undefined, standing: null, now: NOW }).text).toBe('Not started');
  });

  it('has what a person can do as the hover text', () => {
    const words = (state: Partial<DerivedIssueState>) => issueStateWords({ derived: { issueId: 'PAN-1', state: 'backlog', ...state }, standing: null, now: NOW });
    expect(words(push('push')).title).toBe('Do this.');
    expect(words(review({}, { prOutsidePipeline: outside })).title).toBe('Ask for a review.');
    expect(words({ state: 'ready', mergeRefusal: { text: 'Sign the commits.', url: 'u' } }).title).toBe('Sign the commits.');
    expect(words(merged({ status: 'held', reason: 'r', details: 'Full.', needsYou: true }))).toMatchObject({ title: 'Full. Overdeck looks again by itself.', needsYou: true });
  });

  describe('of an issue that the tracker calls in progress or in review (PAN-8035)', () => {
    const says = (source: Issue['source'], status: string, state?: DerivedIssueState['state'], over: Partial<Issue> = {}) => issueStateWords({
      derived: state && { issueId: 'PAN-1', state }, issue: row({ source, status, ...over }), standing: null, now: NOW,
    });

    it.each([
      ['linear', 'In Progress', 'In progress in Linear'], ['linear', 'In Review', 'In review in Linear'],
      ['github', 'In Progress', 'In progress in GitHub'], ['github', 'In Review', 'In review in GitHub'],
      ['jira', 'QA', 'In review in Jira'], ['rally', 'Started', 'In progress in Rally'], ['gitlab', 'In Progress', 'In progress in GitLab'],
      [undefined, 'In Progress', 'In progress in the tracker'],
    ] as const)('%s, %s: %s, with and without a plan, also without a state', (source, status, word) => {
      const words = { text: word, headline: word, sentence: 'No Overdeck agent works on it. Ask who does before you start one.' };
      for (const state of ['backlog', undefined] as const) {
        for (const hasPlan of [false, true]) expect(says(source, status, state, { hasPlan })).toEqual(words);
      }
    });

    it('only adds it to the sentence of a planned issue', () => {
      expect(says('linear', 'In Progress', 'planned')).toMatchObject({ text: 'Planned, not started', headline: 'Planned, not started', sentence: 'The plan is ready. No agent works on it. Linear says it is in progress.' });
      expect(says('github', 'In Review', 'planned').sentence).toBe('The plan is ready. No agent works on it. GitHub says it is in review.');
      expect(says(undefined, 'In Review', 'planned').sentence).toBe('The plan is ready. No agent works on it. The tracker says it is in review.');
      expect(says('linear', 'Todo', 'planned').sentence).toBe('The plan is ready. No agent works on it.');
    });

    it('changes nothing in Todo, in another state, or while an agent of Overdeck is there', () => {
      for (const over of [{ plan: 'planning' }, { agentLive: true }] as const) {
        expect(issueStateWords({ derived: { issueId: 'PAN-1', state: 'backlog', ...over }, issue: row({ source: 'linear' }), standing: null, now: NOW }).text).toBe('Not started');
      }
      expect(says('linear', 'Todo', 'backlog').text).toBe('Not started');
      expect(says('linear', 'In Progress', 'parked')).toMatchObject({ text: 'Parked', sentence: 'Nothing starts it until you unpark it.' });
      expect(says('linear', 'In Progress', 'working').text).toBe('Building');
    });
  });

  /** One issue per state, with the word that the state has without anything else. */
  const STATE_WORDS: Record<DerivedIssueState['state'], string> = {
    backlog: ISSUE_WORDS.notStarted, parked: ISSUE_WORDS.parked, planned: ISSUE_WORDS.plannedNotStarted, working: ISSUE_WORDS.building,
    'in-review': ISSUE_WORDS.inReview, 'changes-requested': ISSUE_WORDS.changesRequested, ready: ISSUE_WORDS.ready, merged: ISSUE_WORDS.merged, closed: ISSUE_WORDS.closed,
  };
  const says = (state: Partial<DerivedIssueState>, over: Partial<IssueStateWordsInput> = {}) =>
    issueStateWords({ derived: { issueId: 'PAN-1', state: 'backlog', ...state }, standing: null, now: NOW, ...over });

  it.each([...ISSUE_STATES])('gives a word, a headline and a sentence in every state: %s (PAN-8028)', (state) => {
    const words = says({ state });
    expect(words.text).toBe(STATE_WORDS[state]);
    expect(words.headline).not.toBe('');
    expect(words.sentence).toMatch(/\.$/);
  });

  it.each(ISSUE_STATES.filter((state) => state !== 'closed' && state !== 'merged'))('needs-you wins and keeps the state as hover text: %s', (state) => {
    expect(says({ state, attention: 'needs-you' })).toMatchObject({
      text: 'Needs you', title: STATE_WORDS[state], needsYou: true, headline: 'The agent has a question', sentence: 'Work waits until you answer.',
    });
  });

  it('needs-you of a refused merge says what to do, because no agent asks', () => {
    const mergeRefusal = { text: 'Sign the commits.', url: 'u' };
    expect(says({ state: 'ready', attention: 'needs-you', mergeRefusal })).toMatchObject({ text: 'Needs you', headline: 'The merge needs you', sentence: 'Sign the commits.' });
  });

  it('a finished issue keeps its word when somebody asks', () => {
    expect(says({ state: 'merged', attention: 'needs-you' }).text).toBe('Merged');
    expect(says({ state: 'closed', attention: 'needs-you' }).text).toBe('Closed');
  });

  it('a stopped build is told in the sentence and not in the word', () => {
    const stopped = { text: 'Building', headline: 'The work has stopped', sentence: 'It was started, but no agent works on it now.' };
    const works = { text: 'Building', headline: 'An agent writes the code', sentence: '3 of 7 tasks are done.' };
    const issue = { identifier: 'PAN-1', status: 'In Progress', labels: [], taskCounts: { completed: 3, total: 7 } } as unknown as Issue;
    expect(says({ state: 'working' })).toMatchObject(stopped);
    expect(says({ state: 'working', agentLive: true }, { issue })).toMatchObject(works);
    expect(says({ state: 'working' }, { issue, agentLive: true })).toMatchObject(works);
    expect(says({ state: 'working', agentLive: true }, { issue, agentLive: false })).toMatchObject(stopped);
    expect(says({ state: 'working', agentLive: true }).sentence).toBe('Nothing needs you.');
  });

  it('a live agent changes the headline of a planned issue, never the word', () => {
    expect(says({ state: 'planned' }, { agentLive: true })).toMatchObject({ text: 'Planned, not started', headline: 'An agent writes the code' });
    const standing = { kind: 'waiting', text: 'Waiting: Fix login', title: 'Fix login has stopped for now.' } as const;
    expect(says({ state: 'working' }, { standing })).toMatchObject({ text: standing.text, headline: 'Nobody works on it now', sentence: standing.title });
    expect(says({ state: 'working' }, { standing, agentLive: true })).toMatchObject({ text: standing.text, headline: 'An agent writes the code' });
  });

  it.each([
    ['stuck', 'The agent got stuck'], ['api-error', 'The agent cannot go on'], ['work-not-started', 'The work agent did not start'],
  ] as const)('%s changes the headline and the sentence, never the word', (attention, headline) => {
    expect(says({ state: 'planned', attention })).toMatchObject({ text: 'Planned, not started', headline, sentence: attentionWords(attention).sentence });
  });

  describe('a start that waits for a network in Docker (PAN-8174)', () => {
    const waits = (over: Partial<NonNullable<DerivedIssueState['workStart']>> = {}) =>
      ({ status: 'retrying', at: '', nextRetryAt: '2026-12-27T12:10:00Z', waitsFor: 'docker-network', ...over }) as const;
    const WORDS = {
      text: 'Waits for room in Docker', headline: 'The work has not started yet',
      sentence: 'Docker has no free network for this issue. Overdeck keeps trying.',
    };

    it.each(['planned', 'working'] as const)('says so while the state is %s, before and after it needs a person', (state) => {
      expect(says({ state, workStart: waits() })).toEqual(WORDS);
      expect(says({ state, workStart: waits({ status: 'not-started' }), attention: 'work-not-started' })).toEqual(WORDS);
    });

    it('says who has the next move when nobody tries again', () => {
      const { nextRetryAt: _next, ...gaveUp } = waits({ status: 'not-started' });
      const sentence = 'Docker has no free network for this issue. Start it again when there is room.';
      expect(says({ state: 'planned', workStart: gaveUp }).sentence).toBe(sentence);
      expect(says({ state: 'planned', workStart: waits({ held: true }) }).sentence).toBe(sentence);
    });

    it('takes the place of a stalled standing, which names no reason', () => {
      const standing = { kind: 'stalled', text: 'Stalled: no agent since Dec 26', title: 't', sinceMs: 5 } as const;
      expect(says({ state: 'working', workStart: waits() }, { standing })).toEqual(WORDS);
      expect(says({ state: 'working', workStart: waits() }, { standing, agentLive: true }).text).toBe(standing.text);
    });

    it('gives way to an agent, a standing and every other refusal', () => {
      expect(says({ state: 'working', workStart: waits() }, { agentLive: true }).text).toBe('Building');
      expect(says({ state: 'working', workStart: waits() }, { standing: { kind: 'building', text: 'Building: Fix login', title: 't' } }).text).toBe('Building: Fix login');
      const { waitsFor: _waits, ...guardrail } = waits({ status: 'not-started' });
      expect(says({ state: 'planned', workStart: guardrail, attention: 'work-not-started' })).toMatchObject({ text: 'Planned, not started', headline: 'The work agent did not start' });
    });
  });

  it('says of an epic that one part is merged, and of a closed issue that its pull request is open', () => {
    expect(says({ state: 'planned', mergedSlice: { number: 8, url: 'u' } })).toMatchObject({ text: 'Planned, not started', headline: 'One part is merged (#8)' });
    expect(says({ state: 'closed', pr: PR })).toMatchObject({ text: 'Closed', headline: 'Its pull request is still open' });
    expect(says({ state: 'closed', pr: { ...PR, merged: true } }).headline).toBe('Closed');
  });

  describe('a ticket that goes on after a merged part (PAN-8466)', () => {
    type Phase = NonNullable<NonNullable<DerivedIssueState['mergedSlice']>['nextPart']>['phase'];
    const part = (phase: Phase, over: Partial<DerivedIssueState> = {}): Partial<DerivedIssueState> =>
      ({ state: 'working', mergedSlice: { number: 8420, url: 'u', nextPart: { part: 2, mergedPart: 1, phase } }, ...over });
    const building = { kind: 'building', text: 'Building: Fix login', title: 't' } as const;

    it('says which part is merged and what happens to the next one', () => {
      expect(says(part('planning'))).toMatchObject({ text: 'Planning', headline: 'Part 1 is merged. Part 2 is being planned', sentence: 'The plan comes before any code. Nothing needs you.' });
      expect(says(part('building', { agentLive: true }))).toMatchObject({ text: 'Building', headline: 'Part 1 is merged. Part 2 is being built' });
      expect(says(part('waiting', { state: 'planned' }))).toMatchObject({ headline: 'Part 1 is merged. Part 2 waits for its agent', sentence: 'No agent works on it now.' });
    });

    it('also where the surface knows who works on it', () => {
      expect(says(part('building'), { standing: building })).toMatchObject({ text: building.text, headline: 'Part 1 is merged. Part 2 is being built' });
      expect(says(part('waiting'), { agentLive: true }).headline).toBe('Part 1 is merged. Part 2 is being built');
    });

    it('gives way to what asks for a person, to a refused start, and to a parked issue', () => {
      expect(says(part('planning', { attention: 'needs-you' }))).toMatchObject({ text: 'Needs you', title: 'Planning', headline: 'The agent has a question' });
      expect(says(part('waiting', { state: 'planned', attention: 'work-not-started' })).headline).toBe('The work agent did not start');
      expect(says(part('waiting', { state: 'planned', workStart: { status: 'retrying', at: '', waitsFor: 'docker-network' } })).headline).toBe('The work has not started yet');
      expect(says(part('waiting', { state: 'parked' })).text).toBe('Parked');
      expect(says(part('waiting', { state: 'parked' })).headline).toBe('Parked');
    });
  });

  it('says the status of a ticket that its tracker owns', () => {
    const ticket = { tracker: 'jira', status: 'QA', closedOut: false } as const;
    expect(says(merged(undefined, { ticket })).sentence).toBe('The ticket is QA in Jira. Close out cleans up and leaves the ticket alone.');
    expect(says(merged(undefined, { ticket: { ...ticket, closedOut: true } })).sentence).toBe('The ticket is QA in Jira. Nothing needs you.');
  });

  it('notes what the word does not say', () => {
    const note = (state: Partial<DerivedIssueState>, agentLive?: boolean) => issueStateNote({ derived: { issueId: 'PAN-1', state: 'planned', ...state }, agentLive })?.text ?? null;
    expect(note({ workStart: { status: 'not-started', at: '' } })).toBe('Work agent not started');
    expect(note({ workStart: { status: 'retrying', at: '' } })).toBe('Work start retrying');
    expect(note({ workStart: { status: 'retrying', at: '', held: true } })).toBe('Work start held');
    expect(note({ state: 'working' })).toBe('Unmerged commits');
    expect(note({ state: 'working' }, true)).toBeNull();
    expect(note({ state: 'working', agentLive: true })).toBeNull();
    expect(note({ state: 'working', operatorPush: { status: 'push', at: '', fix: '', repos: [] } })).toBeNull();
    expect(note({})).toBeNull();
  });
});
