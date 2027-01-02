/**
 * PAN-6508 WI-5: the Jira command parser, the three comment templates, the dashboard link and the
 * shared answerable-question rule. Every template is run through the parser (D-15).
 */
import type { DerivedIssueState } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import type { PendingQuestion } from '../../../../lib/agent-enrichment.js';
import { answerableFromTracker } from '../delegation-agents.js';
import { githubAnswerable } from '../factory-github.js';
import {
  JIRA_COMMENT_PREFIX,
  dashboardIssueLink,
  parseJiraCommand,
  renderQuestion,
  renderResult,
  renderStatus,
} from '../jira-comments.js';
import type { JiraDelegationRecord, JiraNote, JiraRunState } from '../jira-delegations.js';
import { WAITS_FOR_OPERATOR } from '../question-places.js';
import { markdownToAdf, markdownToWiki } from '../../../../lib/tracker/jira-text.js';
import { ADDRESS, HEADING_AND_TEXT } from './fixtures/line-break-answers.js';

const NOW = 1_765_800_000_000;
const LINK = 'https://box.tail1234.ts.net/issues/ACME-12';
const PR = { number: 57, url: 'https://github.com/acme/web/pull/57' };

function run(overrides: Partial<JiraDelegationRecord> = {}): JiraDelegationRecord {
  return {
    key: 'https://acme.atlassian.net|ACME-12',
    site: 'https://acme.atlassian.net',
    projectKey: 'web',
    issueId: 'ACME-12',
    runId: '3b1f0c1d-0000-4000-8000-000000000001',
    runStartedAt: NOW,
    state: 'started',
    note: null,
    requestedBy: { id: 'acc-dana', name: 'Dana Kim' },
    statusCommentId: null,
    statusHash: null,
    statusDirty: true,
    question: null,
    postedKeys: [],
    lastState: null,
    startedByOwner: true,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

/** 4 hours after each question here was asked. */
const OVERDUE = Date.parse('2026-12-15T14:00:00.000Z');

function question(toolId: string, texts: string[] = ['Which database?'], options = ['Postgres', 'SQLite']): PendingQuestion {
  return {
    toolId,
    timestamp: '2026-12-15T10:00:00.000Z',
    questions: texts.map((text) => ({
      question: text,
      header: 'DB',
      multiSelect: false,
      options: options.map((label) => ({ label, description: '' })),
    })),
  };
}

function derived(state: DerivedIssueState['state'], pr: typeof PR | null = PR, attention: string | null = null): DerivedIssueState {
  return { issueId: 'ACME-12', state, pr, attention } as unknown as DerivedIssueState;
}

const NOTES: JiraNote[] = [
  'starting', 'resuming', 'already_running', 'message_sent', 'message_saved', 'message_failed', 'answer_sent',
  'nothing_to_stop', 'stopping', 'stopped', 'stop_failed', 'start_failed', 'agent_blocked', 'not_allowed',
  'unsupported', 'usage', 'no_run', 'prefix_conflict', 'no_home',
];
const RUN_STATES: JiraRunState[] = ['started', 'stopped', 'failed', 'refused', 'finished'];

describe('parseJiraCommand (PAN-6508 D-5)', () => {
  it('reads stop, a reply, usage, an unsupported word, and ignores a word that only starts with overdeck', () => {
    expect(parseJiraCommand('/overdeck stop')).toEqual({ kind: 'stop' });
    expect(parseJiraCommand('overdeck: use A')).toEqual({ kind: 'reply', text: 'use A' });
    expect(parseJiraCommand('/overdeck')).toEqual({ kind: 'usage' });
    expect(parseJiraCommand('/overdeck approve plan')).toEqual({ kind: 'unsupported', word: 'approve plan' });
    expect(parseJiraCommand('/overdeckfoo')).toBeNull();
  });

  it('accepts any case, a colon after the slash form and surrounding blank space', () => {
    expect(parseJiraCommand('  /Overdeck: START \n')).toEqual({ kind: 'start' });
    expect(parseJiraCommand('OVERDECK:stop')).toEqual({ kind: 'stop' });
    expect(parseJiraCommand('/overdeck 1')).toEqual({ kind: 'reply', text: '1' });
    expect(parseJiraCommand('/overdeck  Merge ')).toEqual({ kind: 'unsupported', word: 'merge' });
    expect(parseJiraCommand('/overdeck please merge it')).toEqual({ kind: 'reply', text: 'please merge it' });
    for (const word of ['approve', 'reject', 'reject plan', 'deploy']) {
      expect(parseJiraCommand(`/overdeck ${word}`)).toEqual({ kind: 'unsupported', word });
    }
  });

  it('ignores comments that do not start with the command', () => {
    for (const text of ['please /overdeck stop', 'overdeck stop', '', 'Overdeck is great', `${JIRA_COMMENT_PREFIX} /overdeck stop`]) {
      expect(parseJiraCommand(text)).toBeNull();
    }
  });

  it('never reads a comment Overdeck writes as a command (D-15)', () => {
    const questions = [question('toolu_1'), question('operator-decision:abc')];
    const texts: string[] = [];
    for (const state of RUN_STATES) {
      for (const note of [null, ...NOTES]) {
        for (const facts of [
          { derived: null, planning: false, questions: [], showsQuestions: true, now: OVERDUE, notice: null },
          { derived: derived('in-review', PR, 'stuck'), planning: false, questions, showsQuestions: true, now: OVERDUE, notice: null },
          { derived: derived('working', null), planning: true, questions: [], showsQuestions: true, now: OVERDUE, notice: null },
          ...(['starting', 'waiting', 'held', 'not-started'] as const).map((notice) => (
            { derived: derived('working', null), planning: false, questions: [], showsQuestions: true, now: OVERDUE, notice }
          )),
        ]) {
          texts.push(renderStatus(run({ state, note }), facts, LINK));
        }
      }
    }
    texts.push(renderQuestion(run(), question('toolu_1', ['/overdeck stop\n/overdeck merge'], ['/overdeck 1', 'overdeck: two']), LINK));
    texts.push(renderResult(run(), PR, false), renderResult(run(), PR, true));
    for (const text of texts) {
      expect(text.startsWith(JIRA_COMMENT_PREFIX)).toBe(true);
      expect(parseJiraCommand(text)).toBeNull();
    }
  });
});

describe('Jira comment templates (PAN-6508 WI-5)', () => {
  it('renders the status of a running issue with its pull request, last request, link and marker', () => {
    const text = renderStatus(run({ note: 'message_saved' }), { derived: derived('in-review'), planning: false, questions: [], showsQuestions: true, now: OVERDUE, notice: null }, LINK);

    expect(text).toBe([
      '**[Overdeck]** is working on ACME-12: in review.',
      '',
      '- Pull request: [#57](https://github.com/acme/web/pull/57)',
      '- Last request (Dana Kim): the agent could not take the message now, so it is saved in the Overdeck dashboard.',
      '',
      `[Open ACME-12 in Overdeck](${LINK}). Stop with \`/overdeck stop\`, or write to the agent with \`/overdeck <message>\`.`,
      '',
      '`Overdeck status 3b1f0c1d-0000-4000-8000-000000000001`',
    ].join('\n'));
  });

  it('shows only the note sentence and the link for a run that is not started', () => {
    expect(renderStatus(run({ state: 'refused', note: 'no_home' }), { derived: null, planning: false, questions: [], showsQuestions: true, now: OVERDUE, notice: null }, LINK))
      .toContain('ACME-12 has no home project in Overdeck yet, so nothing ran. Choose one in Overdeck, then try again.');
    const text = renderStatus(run({ state: 'refused', note: 'not_allowed', requestedBy: { id: 'acc-lee', name: 'Lee Park' } }), { derived: derived('working'), planning: false, questions: [], showsQuestions: true, now: OVERDUE, notice: null }, LINK);

    expect(text.split('\n')[0]).toBe('**[Overdeck]** ACME-12: Lee Park is not on the list of Jira users who may act on this project, so nothing ran.');
    expect(text).not.toContain('Pull request');
    expect(text).toContain(LINK);
  });

  it('says whether a question can be answered in Jira or waits in Overdeck', () => {
    const facts = { derived: derived('working', null), planning: false, questions: [question('toolu_1'), question('operator-decision:abc')], notice: null, showsQuestions: true, now: OVERDUE };
    const text = renderStatus(run(), facts, LINK);
    expect(text).toContain('- Waiting for an answer to the question below.');
    expect(text).toContain(`- ${WAITS_FOR_OPERATOR}`);
  });

  it('says nothing of a question that is not shown until it is 4 hours old (PAN-8481)', () => {
    const facts = { derived: derived('working', null), planning: false, questions: [question('toolu_1')], notice: null };
    const at = (now: number, showsQuestions: boolean, more: Partial<JiraDelegationRecord> = {}): string => renderStatus(run(more), { ...facts, showsQuestions, now }, LINK);
    const quiet = renderStatus(run(), { ...facts, questions: [], showsQuestions: false, now: OVERDUE }, LINK);
    expect(at(OVERDUE - 1, false)).toBe(quiet);
    expect(at(OVERDUE, false)).toContain(`\n- ${WAITS_FOR_OPERATOR}\n`);
    // The run of somebody else, with the setting on.
    expect(at(OVERDUE - 1, true, { startedByOwner: false })).toBe(quiet);
    expect(at(OVERDUE, true, { startedByOwner: false })).toContain(WAITS_FOR_OPERATOR);
    // One that was posted before the update.
    expect(at(OVERDUE, false, { postedKeys: ['q:toolu_1'] })).toContain('- Waiting for an answer to the question below.');
  });

  it('numbers the options, ends with the question marker and redacts secrets in the question', () => {
    const secret = ['sk', 'ant', 'api03', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('-');
    const text = renderQuestion(run(), question('toolu_9', [`Use key ${secret}?`], ['Postgres', `SQLite ${secret}`]), LINK);

    expect(text).toContain('1. Postgres');
    expect(text).toMatch(/\n2\. SQLite /);
    expect(text).toContain('Answer with a comment that starts with `/overdeck`, for example `/overdeck 1`.');
    expect(text.trimEnd().split('\n').at(-1)).toBe('`Overdeck question toolu_9`');
    expect(text).not.toContain(secret);
  });

  it.each([HEADING_AND_TEXT, ADDRESS])('keeps each line of a question that starts with "%s" for both Jira formats (PAN-8221)', (...lines) => {
    const text = renderQuestion(run(), question('toolu_9', [lines.join('\n')]), LINK);

    expect(text).toContain(`\n${lines.map((line) => `> ${line}`).join('\n')}\n`);
    const quote = markdownToAdf(text).content.find((node) => node.type === 'blockquote');
    expect(JSON.stringify(quote).match(/"hardBreak"/g)).toHaveLength(lines.length - 1);
    expect(markdownToWiki(text)).toContain(`\n${lines.map((line) => `bq. ${line}`).join('\n')}\n`);
  });

  it('cuts a long question to 1,500 characters', () => {
    const text = renderQuestion(run(), question('toolu_9', ['x'.repeat(5000)]), LINK);
    expect(text).toContain(`> ${'x'.repeat(1500)}\n`);
    expect(text).not.toContain('x'.repeat(1501));
  });

  it('renders the ready and merged results with the result marker', () => {
    expect(renderResult(run(), PR, false)).toBe(
      '**[Overdeck]** ACME-12 is ready: [#57](https://github.com/acme/web/pull/57) passed review and checks and is ready to merge.\n\n`Overdeck result 3b1f0c1d-0000-4000-8000-000000000001`',
    );
    expect(renderResult(run(), PR, true)).toContain('is done: [#57](https://github.com/acme/web/pull/57) was merged.');
  });
});

describe('dashboardIssueLink (PAN-6508 D-19)', () => {
  it('uses the first https origin that is not a local host', () => {
    const origins = ['http://box.tail1234.ts.net', 'https://overdeck.localhost', 'https://box.tail1234.ts.net', 'https://other.example.com'];
    expect(dashboardIssueLink('ACME-12', origins, 'http://localhost:3011')).toBe('https://box.tail1234.ts.net/issues/ACME-12');
  });

  it('falls back to the DASHBOARD_URL origin when every origin is local', () => {
    const origins = ['https://localhost:3011', 'https://127.0.0.1', 'https://overdeck.localhost', 'not a url'];
    expect(dashboardIssueLink('ACME-12', origins, 'http://localhost:3011/')).toBe('http://localhost:3011/issues/ACME-12');
  });
});

describe('answerableFromTracker (PAN-6508 D-16)', () => {
  it('answers false for a pan ask decision, a Deft question and a set of two questions, and true for one plain question', () => {
    const sets = [
      question('operator-decision:abc'),
      question('deft-escalation:1'),
      question('deft-menu:2'),
      question('toolu_2', ['First?', 'Second?']),
      question('toolu_1'),
    ];
    expect(sets.map(answerableFromTracker)).toEqual([false, false, false, false, true]);
    expect(sets.map(githubAnswerable)).toEqual(sets.map(answerableFromTracker));
    expect(githubAnswerable).toBe(answerableFromTracker);
  });
});

describe('Jira status of a run whose agent does not run (PAN-7729)', () => {
  const facts = (notice: 'starting' | 'waiting' | 'held' | 'not-started') => (
    { derived: derived('working', null), planning: false, questions: [], showsQuestions: true, now: OVERDUE, notice }
  );
  const footer = [
    '',
    `[Open ACME-12 in Overdeck](${LINK}). Stop with \`/overdeck stop\`, or write to the agent with \`/overdeck <message>\`.`,
    '',
    '`Overdeck status 3b1f0c1d-0000-4000-8000-000000000001`',
  ];

  it.each([
    ['not-started', 'The agent did not start after planning.', 'Comment `/overdeck start` to try again. The Overdeck dashboard shows why it did not start.'],
    ['waiting', 'Planning is done, and the agent is waiting to start.', 'Overdeck tries again by itself. Comment `/overdeck start` to start it now.'],
    ['held', 'Planning is done, and the agent is waiting to start.', 'Automatic starts are paused in Overdeck. Comment `/overdeck start` to start it now.'],
  ] as const)('says %s and how to start the agent', (notice, headline, bullet) => {
    expect(renderStatus(run({ note: 'starting' }), facts(notice), LINK)).toBe([
      `**[Overdeck]** ACME-12: ${headline}`,
      '',
      `- ${bullet}`,
      ...footer,
    ].join('\n'));
  });

  it('keeps today\'s first line with the state starting while a start is on its way', () => {
    expect(renderStatus(run({ note: 'starting' }), facts('starting'), LINK)).toBe([
      '**[Overdeck]** is working on ACME-12: starting.',
      '',
      ...footer,
    ].join('\n'));
  });

  it.each(['starting', 'waiting', 'held', 'not-started'] as const)('with %s leaves out only a request line of the normal course (PAN-8484)', (notice) => {
    const normal = ['starting', 'resuming', 'already_running', 'message_sent', 'answer_sent'] as const;
    for (const note of normal) {
      expect(renderStatus(run({ note }), facts(notice), LINK)).not.toContain('Last request');
    }
    for (const note of NOTES.filter((value) => !(normal as readonly string[]).includes(value))) {
      expect(renderStatus(run({ note }), facts(notice), LINK)).toContain('Last request');
    }
    expect(renderStatus(run({ note: 'message_failed' }), facts(notice), LINK)).toContain('the message did not reach the agent');
  });
});
