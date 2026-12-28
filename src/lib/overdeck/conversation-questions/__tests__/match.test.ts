/** PAN-7670 WI-2: the rules for a conversation. `real-day.json` has the shape of a real day with invented texts. */
import { countQuestions } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { matchQuestions, type ConversationFact, type MatchOptions } from '../match.js';
import { readAnswer } from '../text.js';
import { BEFORE_REPLIES, BUTTON, FIRST_REPORT, LONG_CONVERSATION, NOTICE, SECOND_REPORT, SHORT_QUESTION } from './longConversation.js';
import realDay from './real-day.json' with { type: 'json' };

type Entry = { kind: string; id: string; at: string; text: string; from?: string };

const facts = (entries: readonly Entry[]): ConversationFact[] => entries.map(({ kind, id, at, text, from }, index) => {
  const place = { messageId: id, position: index * 100, at };
  return kind === 'answer'
    ? { ...place, kind: 'answer', answer: readAnswer(text)! }
    : { ...place, kind: 'message', from: from as 'typed' | 'agent', text };
});

const at = (time: string): string => `2026-12-27T${time}.000Z`;
/** The rows as they were at `until`. */
const day = (until = '23:59:59') => matchQuestions(facts(realDay.filter((entry) => entry.at <= at(until))));
const rowsAt = (time: string, until?: string) => day(until).filter((row) => row.at === at(time));

/** A short conversation: `+` typed, `~` agent, `-` a finished text. One entry every 10 minutes. */
function talk(...lines: string[]): ConversationFact[] {
  return facts(lines.map((line, index) => ({
    kind: line[0] === '-' ? 'answer' : 'message',
    from: line[0] === '~' ? 'agent' : 'typed',
    id: `m${index}`,
    at: new Date(Date.UTC(2026, 11, 1) + index * 600_000).toISOString(),
    text: line.slice(2),
  })));
}
const rows = (lines: string[], options?: MatchOptions) => matchQuestions(talk(...lines), options);
const labels = (...lines: string[]) => rows(lines).map((row) => row.label);

describe('the real day', () => {
  it('15:18:47 has three parts, the third in doubt', () => {
    const parts = rowsAt('15:18:47');
    expect(parts.map((row) => [row.id, row.part?.heading, row.doubt])).toEqual([
      ['m-15:18:47#0', 'What I\'ve been working on', undefined],
      ['m-15:18:47#1', 'Why issues stay open so long', undefined],
      ['m-15:18:47#2', 'What\'s wrong in your screenshots', 'part'],
    ]);
    expect(parts.map((row) => row.answer?.at)).toEqual([at('15:20:30'), at('15:20:30'), at('15:20:30')]);
    expect(parts[0]!.answer?.sentence).toBe('Forty small repairs were merged since yesterday.');
  });

  it('the report of 15:38:15 waits for A, B or C, until 16:24:42', () => {
    expect(rowsAt('15:38:15', '15:38:00')).toEqual([]);
    expect(rowsAt('15:18:47', '16:24:41').some((row) => row.waits)).toBe(false);
    expect(rowsAt('15:38:15', '16:24:41')).toEqual([expect.objectContaining({
      id: 'a-15:38:15', messageId: 'a-15:38:15', label: 'The next repair is approved.', answer: null, asks: true,
      waits: expect.objectContaining({ question: 'Which kind of row do you want for the issue times, A, B or C?', messageId: 'a-15:38:15' }),
    })]);
    expect(rowsAt('15:38:15', '16:24:42')).toEqual([]);
  });

  it('16:24:42 and 16:39:54 are replies and not listed', () => {
    expect([...rowsAt('16:24:42'), ...rowsAt('16:39:54')]).toEqual([]);
  });

  it('16:33:57 promises more, which came at 16:36:42', () => {
    expect(rowsAt('16:33:57')[0]).toMatchObject({
      promise: 'If the agent does find something, I\'ll tell you first.',
      later: { messageId: 'a-16:36:42', sentence: 'The check on the straggler is done.', isNew: false },
    });
  });

  it('17:09:53 is answered at 17:10:12 and waits until 22:25:34', () => {
    const question = 'Do you want me to build it now?';
    expect(rowsAt('17:09:53', '17:10:12')).toEqual([expect.objectContaining({
      id: 'm-17:09:53', label: 'What is the status of overdeck slack integration?', isNew: false,
      answer: expect.objectContaining({ at: at('17:10:12'), sentence: 'The Slack integration is about a quarter built, and nobody can use it yet.' }),
      waits: { question, messageId: 'a-17:10:12', position: expect.any(Number), at: expect.stringContaining('17:10:12') },
    })]);
    expect(rowsAt('17:09:53', '22:25:14')[0]!.waits?.question).toBe(question);
    expect(rowsAt('17:09:53', '22:25:34')[0]!.waits).toBeUndefined();
  });

  it('22:20:58 has four parts, and "Many projects" was probably answered at 22:44', () => {
    const parts = rowsAt('22:20:58');
    expect(parts.map((row) => [row.part?.heading, row.doubt])).toEqual([
      ['Many projects', undefined], ['Council', undefined], ['What "multiplayer" means', undefined], ['Finding answers to your questions', undefined],
    ]);
    expect(parts[0]).toMatchObject({
      promise: 'After that you\'ll get one proposal and a mockup.',
      later: { messageId: 'a-22:44:17', at: at('22:44:17') },
    });
    expect(rowsAt('22:20:58', '22:43:00')[0]!.later).toBeUndefined();
  });

  it('the report of 22:25:14 waits for A or B until the notice of 22:43:25', () => {
    expect(rowsAt('22:20:58', '22:43:00').some((row) => row.waits)).toBe(false);
    expect(rowsAt('22:25:14', '22:43:00')).toEqual([expect.objectContaining({ asks: true, waits: expect.objectContaining({ messageId: 'a-22:25:14' }) })]);
    expect(rowsAt('22:25:14', '22:43:25')).toEqual([]);
  });

  it('22:25:34 closes the Slack question and is listed too', () => {
    expect(rowsAt('22:25:34')).toHaveLength(1);
    expect(rowsAt('22:25:34')[0]!.answer?.at).toBe(at('22:26:57'));
  });

  it('19:59:26 and 22:26:12 are reports of agents and not listed', () => {
    expect([...rowsAt('19:59:26'), ...rowsAt('22:26:12'), ...rowsAt('22:43:25')]).toEqual([]);
  });

  it('nothing waits at the end of the day', () => {
    expect(day().filter((row) => row.waits)).toEqual([]);
  });
});

describe('what is listed', () => {
  it('lists every typed message, also without a question mark', () => {
    expect(labels('+ This is confusing me.', '- The page is wrong, not you.')).toEqual(['This is confusing me.']);
  });

  it('leaves out agents, notices, commands and replies', () => {
    expect(labels('~ Ticket 4242 is done.', '+ /model opus', '+ Resumed from dashboard', '+ ok', '+ yes, please', '- Fine.')).toEqual([]);
  });

  it('lists a reply that also asks', () => {
    expect(labels('+ Is it ready', '- Yes. Shall I merge it?', '+ ok, what comes next')).toEqual(['Is it ready', 'ok, what comes next']);
  });

  it('lists a short message that only starts like a reply, when nothing was asked', () => {
    const texts = ['3 projects are missing from the list', 'Correct the typo in the header', 'Both pages are broken on the phone'];
    for (const text of texts) expect(labels(`+ ${text}`)).toEqual([text]);
    expect(labels('+ ok thanks', '+ go ahead')).toEqual([]);
    // A number of things is no choice, also while something waits.
    expect(labels('+ Is it ready', '- Yes. Shall I merge it?', '+ 3 projects are missing from the list')).toHaveLength(2);
  });

  it('lists a longer message that shares only the topic with what waits', () => {
    const lines = ['+ Is the Overdeck export ready', '- Almost. Should I delete the old folder first?'];
    expect(labels(...lines, '+ Yes I am happy to put Overdeck on the marketplace of Google this week')).toHaveLength(2);
    expect(labels(...lines, '+ Yes you can delete it, and please tell the others about it today')).toHaveLength(1);
  });

  it('leaves out old reports without a sender, in a conversation with agents only', () => {
    const lines = ['+ PAN-4242 is ready now', '+ Is PAN-4242 ready?', '~ Hello from an agent'];
    const old = { sendersSince: '2026-12-02T00:00:00.000Z' };
    expect(rows(lines, old).map((row) => row.label)).toEqual(['Is PAN-4242 ready?']);
    expect(rows(lines.slice(0, 2), old)).toHaveLength(2);
    expect(rows(lines, { sendersSince: '2026-11-30T00:00:00.000Z' })).toHaveLength(2);
    expect(rows(lines)).toHaveLength(2);
  });
});

describe('the answer', () => {
  it('is the first finished text, and null without one', () => {
    const [first, second] = rows(['+ What is slow here?', '- The disk is slow.', '- Another agent finished.', '+ And the network?']);
    expect(first!.answer).toMatchObject({ messageId: 'm1', position: 100, sentence: 'The disk is slow.' });
    expect(second!.answer).toBeNull();
    expect(second!.isNew).toBe(false);
  });

  it('answers several messages at once, and doubts the one it shares no word with', () => {
    const both = rows(['+ Why is the disk slow?', '+ Who painted the garage?', '- The disk is almost full.']);
    expect(both.map((row) => [row.answer?.messageId, row.doubt])).toEqual([['m2', undefined], ['m2', 'shared']]);
    expect(rows(['+ Who painted the garage?', '- The disk is almost full.'])[0]!.doubt).toBeUndefined();
  });

  it('is not split by bold words at the start of its paragraphs', () => {
    const split = rows(['+ What do the costs look like? And how long is the wait time?', '- **Costs:** it is free.\n\n**Wait time:** two days.']);
    expect(split.map((row) => [row.id, row.part])).toEqual([['m0', undefined]]);
  });

  it('is not split when only one heading matches', () => {
    expect(rows(['+ What do the costs look like? And who decides?', '- ## Costs\n\nFree.\n\n## Garden\n\nGreen.'])).toHaveLength(1);
  });

  it('never matches two headings with one sentence', () => {
    expect(rows(['+ How are costs and time for this? Thanks for the help.', '- ## Costs\n\nFree.\n\n## Time\n\nTwo days.'])).toHaveLength(1);
  });

  it('gets no later text after an interrupt', () => {
    const list = talk('+ What is slow here?', '- x', '+ And the network?', '- The network is fine.');
    list[1] = { messageId: 'm1', position: 100, at: list[1]!.at, kind: 'stopped' };
    expect(matchQuestions(list).map((row) => row.answer?.messageId)).toEqual([undefined, 'm3']);
  });

  it('keeps a promise only within 24 hours', () => {
    const lines = ['+ How slow is the disk of the server?', '- I check the disk of the server, and I\'ll tell you.', '- The disk of the server is slow.'];
    expect(rows(lines)[0]!.later?.messageId).toBe('m2');
    const late = talk(...lines);
    late[2] = { ...late[2]!, at: '2026-12-02T01:00:00.000Z' };
    expect(matchQuestions(late)[0]!).toMatchObject({ promise: expect.any(String) });
    expect(matchQuestions(late)[0]!.later).toBeUndefined();
  });
});

describe('a question back', () => {
  const ASK = ['+ Is the export ready?', '- Almost. Should I delete the old folder first?'];
  const chat = (count: number) => Array.from({ length: count }, (_, index) => [`+ Topic ${index} looks odd today`, '- Noted.']).flat();

  it('waits, and a reply ends that', () => {
    expect(rows(ASK)[0]!.waits).toEqual({ question: 'Should I delete the old folder first?', messageId: 'm1', position: 100, at: expect.any(String) });
    expect(rows([...ASK, '+ sure'])[0]!.waits).toBeUndefined();
    expect(rows([...ASK, '+ I need no old folder, so delete it'])[0]!.waits).toBeUndefined();
    expect(rows([...ASK, '+ Yeah I think we would prefer to paint the garage in green'])[0]!.waits).toBeDefined();
  });

  it('stops waiting after 5 later messages, and waits again when the agent repeats it', () => {
    expect(rows([...ASK, ...chat(4)])[0]!.waits).toBeDefined();
    expect(rows([...ASK, ...chat(5)])[0]!.waits).toBeUndefined();
    expect(rows([...ASK, ...chat(5), '- Still open: should I delete the old folder first?'])[0]!.waits).toBeDefined();
    // The count starts again.
    expect(rows([...ASK, ...chat(4), '- Still open: should I delete the old folder first?', ...chat(4)])[0]!.waits).toBeDefined();
  });

  it('stays closed when the agent repeats it more than 24 hours later', () => {
    const list = talk(...ASK, '+ sure', '- Still open: should I delete the old folder first?');
    list[3] = { ...list[3]!, at: '2026-12-03T00:00:00.000Z' };
    expect(matchQuestions(list)[0]!.waits).toBeUndefined();
  });

  it('in a report has a row of its own at the report, only while it waits', () => {
    const report = '- The build is green. May I start the release today?';
    const asked = expect.objectContaining({
      id: 'm3', label: 'The build is green. May I start the release today?', answer: null, isNew: false, asks: true,
      waits: expect.objectContaining({ messageId: 'm3', question: 'May I start the release today?' }),
    });
    const [message, ...more] = rows([...ASK, '+ sure', report]);
    expect(message!.waits).toBeUndefined();
    expect(more).toEqual([asked]);
    expect(labels(...ASK, '+ sure', report, '+ yes')).toEqual(['Is the export ready?']);
    // Nobody asked anything yet.
    expect(rows([report])).toEqual([]);
  });

  it('gets no answer, promise or later text in the row of a report', () => {
    const [, report] = rows(['+ Is it slow?', '- No, it is fast enough.', '- I check the build of the release, and I\'ll tell you. May I start the release today?', '- The build of the release is green.', '- The release of the build is green too.']);
    expect(report).toMatchObject({ messageId: 'm2', answer: null });
    expect(report).not.toHaveProperty('promise');
    expect(report).not.toHaveProperty('later');
  });

  it('is one row when three reports ask it in other words, and one answer ends it', () => {
    const lines = [
      '+ Is it slow?', '- No, it is fast enough.',
      '- The new page for the export is written.\n\nThe pictures are in it.\n\nPublish now?',
      '- The build is green.\n\nShall I publish the export page with its pictures now?',
      '- Nothing is new since then. May I publish the new export page tonight?',
    ];
    expect(rows(lines).filter((row) => row.waits).map((row) => row.waits!.messageId)).toEqual(['m2']);
    const notice = 'Operator answered your question (q-1):\n\nQ: Publish the export page?\nA: Publish it';
    expect(rows([...lines, `+ ${notice}`]).filter((row) => row.waits)).toEqual([]);
  });

  it('ends with one notice in every place where it waits', () => {
    const list = rows([
      '+ Is it slow?', '- No. Shall I move the backup to the cellar?', '- The key fits. May I paint the cellar and move the shelf there?',
      '+ Operator answered your question (q-1):\n\nQ: Move the backup to the cellar, and paint it?\nA: Yes, all of it',
    ]);
    expect(list.filter((row) => row.waits)).toEqual([]);
  });

  it('is not answered by the words that every notice starts with', () => {
    const lines = ['+ Is it slow?', '- No. Did the operator answer the question of the museum?'];
    expect(rows([...lines, '+ Operator answered your question (q-1):\n\nQ: Paint the garage?\nA: Green'])[0]!.waits).toBeDefined();
  });

  it('waits beside an older one, and a bare reply answers the newest first', () => {
    const both = [...ASK, '- The build is green. May I start the release today?'];
    expect(rows(both).map((row) => row.waits?.messageId)).toEqual(['m1', 'm2']);
    expect(rows([...both, '+ sure']).map((row) => row.waits?.messageId)).toEqual(['m1']);
    expect(rows([...both, '+ sure', '+ yes']).map((row) => row.waits)).toEqual([undefined]);
  });

  it('is one when AskUserQuestion repeats what a text asked, and two when it asks something else', () => {
    const ask = (question: string): ConversationFact => ({ messageId: 'q', position: 200, at: '2026-12-01T01:00:00.000Z', kind: 'ask', question, toolId: 't1' });
    expect(matchQuestions([...talk(...ASK), ask('Should I delete the old folder first?')])[0]!.waits?.messageId).toBe('m1');
    const other = [...talk(...ASK), ask('Which color?')];
    expect(matchQuestions(other).map((row) => [row.label, row.waits?.messageId])).toEqual([['Is the export ready?', 'm1'], ['The agent asked in a dialog', 'q']]);
    const settled: ConversationFact = { messageId: 'r', position: 300, at: '2026-12-01T01:01:00.000Z', kind: 'settled', toolId: 't1' };
    expect(matchQuestions([...other, settled]).map((row) => row.waits?.messageId)).toEqual(['m1']);
    // The dialog that repeats a text also ends the waiting of the text.
    expect(matchQuestions([...talk(...ASK), ask('Should I delete the old folder first?'), settled])[0]!.waits).toBeUndefined();
  });

  it('that was answered in a dialog waits again when a text repeats it, also after another dialog', () => {
    const entry = (index: number) => ({ messageId: `d${index}`, position: 100 + index, at: `2026-12-01T00:0${index}:00.000Z` });
    const list: ConversationFact[] = [
      talk('+ Paint the garage')[0]!,
      { ...entry(1), kind: 'ask', question: 'Should I paint the front door first?', toolId: 't1' }, { ...entry(2), kind: 'settled', toolId: 't1' },
      { ...entry(3), kind: 'ask', question: 'Which color?', toolId: 't2' }, { ...entry(4), kind: 'settled', toolId: 't2' },
    ];
    expect(matchQuestions(list)[0]!.waits).toBeUndefined();
    const repeated: ConversationFact = { ...entry(5), kind: 'answer', answer: readAnswer('The walls are done. Should I paint the front door first?')! };
    expect(matchQuestions([...list, repeated])[0]!.waits?.messageId).toBe('d1');
  });

  it('from AskUserQuestion waits before the turn has ended, until its result', () => {
    const [first, ...rest] = talk('+ Paint the garage', '- x', '- x', '- Painted it all.');
    const place = (index: number) => ({ messageId: `m${index}`, position: index * 100, at: rest[index - 1]!.at });
    const ask: ConversationFact = { ...place(1), kind: 'ask', question: 'Which color?', toolId: 't1' };
    const settled: ConversationFact = { ...place(2), kind: 'settled', toolId: 't1' };
    expect(matchQuestions([first!, ask])).toEqual([expect.objectContaining({ answer: null, waits: { question: 'Which color?', messageId: 'm1', position: 100, at: expect.any(String) } })]);
    const done = matchQuestions([first!, ask, settled, rest[2]!]);
    expect(done[0]!.waits).toBeUndefined();
    expect(done[0]!.answer?.messageId).toBe('m3');
  });
});

describe('a question back that was marked Done (PAN-7734)', () => {
  const HOUR = 3_600_000;
  const START = Date.UTC(2026, 11, 1);
  const ASK = ['+ Is the export ready?', '- Almost. Should I delete the old folder first?'];
  const AGAIN = 'Nothing is new. Should I delete that old folder first?';
  /** The rows that wait when `done` was marked `doneAfter` hours after the start. The later texts come at their hour. */
  const waiting = (lines: string[], done: string[], doneAfter = 1, later: Array<[hour: number, line: string]> = []) => {
    const list = talk(...lines, ...later.map(([, line]) => line));
    later.forEach(([hour], index) => { list[lines.length + index] = { ...list[lines.length + index]!, at: new Date(START + hour * HOUR).toISOString() }; });
    return matchQuestions(list, { done: new Map(done.map((id) => [id, START + doneAfter * HOUR])) }).filter((row) => row.waits).map((row) => row.waits!.messageId);
  };

  it('waits no more, and the message keeps its answer', () => {
    expect(waiting(ASK, [])).toEqual(['m1']);
    expect(waiting(ASK, ['m1'])).toEqual([]);
    expect(rows(ASK, { done: new Map([['m1', START]]) })).toEqual([expect.objectContaining({ id: 'm0', answer: expect.objectContaining({ messageId: 'm1' }) })]);
  });

  it('does not wait again when the agent repeats it within 24 hours, in a report or in an answer', () => {
    expect(waiting(ASK, ['m1'], 1, [[20, `- ${AGAIN}`]])).toEqual([]);
    expect(waiting(ASK, ['m1'], 1, [[20, '+ What is new?'], [20.1, `- ${AGAIN}`]])).toEqual([]);
  });

  it('waits again when a new message gets it as an answer after more than 24 hours', () => {
    expect(waiting(ASK, ['m1'], 1, [[25, '+ What is new?'], [25.1, `- ${AGAIN}`]])).toEqual(['m3']);
  });

  it('covers every repeat until the click, also after days, and 24 hours from the last one', () => {
    const daily: Array<[number, string]> = [[20, `- ${AGAIN}`], [40, `- ${AGAIN}`], [60, `- ${AGAIN}`]];
    expect(waiting(ASK, [], 0, daily)).toEqual(['m1']);
    expect(waiting(ASK, ['m1'], 61, [...daily, [70, '+ What is new?'], [70.1, `- ${AGAIN}`]])).toEqual([]);
    expect(waiting(ASK, ['m1'], 61, [...daily, [90, '+ What is new?'], [90.1, `- ${AGAIN}`]])).toEqual(['m6']);
  });

  it('waits again in a report too, after more than 24 hours', () => {
    expect(waiting(ASK, ['m1'], 1, [[48, `- ${AGAIN}`]])).toEqual(['m2']);
  });

  const BOTH = [...ASK, '- The build is green. May I start the release today?'];
  it('leaves an older one waiting, which a yes after the click ends', () => {
    expect(waiting(BOTH, ['m2'])).toEqual(['m1']);
    expect(waiting(BOTH, ['m2'], 1, [[2, '+ yes']])).toEqual([]);
    expect(waiting(BOTH, ['m1', 'm2'])).toEqual([]);
  });

  it('leaves an older one waiting when the newer one was answered before the click and asked again', () => {
    const again = [...BOTH, '+ yes', '- The tests are green. May I start the release today?'];
    expect(waiting(again, [])).toEqual(['m1', 'm2']);
    expect(waiting(again, ['m2'])).toEqual(['m1']);
    expect(waiting(again, ['m2'], 1, [[2, '- The tests are green. May I start the release today?']])).toEqual(['m1']);
  });

  it('does not list the reply that ended it before the click', () => {
    const lines = [...ASK, '+ yes please do that', `- ${AGAIN}`];
    expect(waiting(lines, [])).toEqual(['m1']);
    expect(rows(lines, { done: new Map([['m1', START + HOUR]]) }).map((row) => [row.id, row.waits])).toEqual([['m0', undefined]]);
  });
});

describe('new answers', () => {
  it('marks what the caller says is new, and counts rows', () => {
    const list = facts(realDay.filter((entry) => entry.at <= at('22:25:14')));
    const marked = matchQuestions(list, { isNew: (answer) => answer.messageId === 'a-22:24:02' });
    expect(marked.filter((row) => row.isNew)).toHaveLength(4);
    expect(countQuestions(marked)).toEqual({ fresh: 4, waiting: 2 });
  });

  it('counts a row once when its later answer is new too', () => {
    const later = matchQuestions(facts(realDay), { isNew: (answer) => answer.messageId === 'a-22:44:17' });
    expect(later.filter((row) => row.later?.isNew)).toHaveLength(1);
    expect(countQuestions(later).fresh).toBe(1);
    expect(countQuestions(matchQuestions(facts(realDay), { isNew: (answer) => answer.at >= at('22:24:00') })).fresh).toBe(5);
  });
});

describe('the long conversation (PAN-7734)', () => {
  const until = (time: string) => LONG_CONVERSATION.filter((fact) => fact.at <= time);
  const waiting = (list: readonly ConversationFact[]) => matchQuestions(list).filter((row) => row.waits);
  const later = (text: string, extra: object = {}): ConversationFact[] => [
    ...until(BEFORE_REPLIES), { messageId: 'later', position: 1e9, at: '2026-12-28T00:50:00.000Z', kind: 'message', from: 'typed', text, ...extra },
  ];

  it('has the size of the real one', () => {
    expect(LONG_CONVERSATION.filter((fact) => fact.kind === 'message').length).toBeGreaterThan(590);
    expect(LONG_CONVERSATION.filter((fact) => fact.kind === 'answer').length).toBeGreaterThan(1180);
  });

  it.each([['the first report', FIRST_REPORT], ['the second one, in full words', SECOND_REPORT], ['a message about the browser', '2026-12-28T00:39:00.000Z'], ['the notice about the browser tabs', '2026-12-28T00:40:00.000Z']])('one question waits at the first report after %s', (_name, time) => {
    expect(waiting(until(time))).toEqual([expect.objectContaining({ at: FIRST_REPORT, asks: true, waits: expect.objectContaining({ question: SHORT_QUESTION, at: FIRST_REPORT }) })]);
  });

  it('nothing waits after the button, also when only the first report asked', () => {
    expect(waiting(until(BUTTON))).toEqual([]);
    expect(waiting([...until(FIRST_REPORT), LONG_CONVERSATION.at(-1)!])).toEqual([]);
    expect(LONG_CONVERSATION.at(-1)).toMatchObject({ text: NOTICE });
  });

  it('a typed reply about the two mistakes ends it, and a message that shares a word does not', () => {
    expect(waiting(later('yes, fix the deletion of accounts and the lost phone'))).toEqual([]);
    expect(waiting(later('My phone shows the wrong picture on the start page today'))).toHaveLength(1);
  });

  it('a new question that only resembles one of last week waits', () => {
    const old = 'Shall I order another heating for the harbor this week?';
    const resembles = 'May I order the heating oil?';
    const report = (text: string): ConversationFact => ({ messageId: 'new', position: 1e9, at: '2026-12-28T00:50:00.000Z', kind: 'answer', answer: readAnswer(text)! });
    const asked: ConversationFact = { ...report(`The cellar is dry. ${old}`), messageId: 'old', position: 1, at: '2026-12-14T00:05:00.000Z' } as ConversationFact;
    const list = [LONG_CONVERSATION[0]!, asked, ...LONG_CONVERSATION.slice(1)];
    expect(waiting(list)).toEqual([]);
    expect(waiting([...list, report(`The tank is empty. ${resembles}`)]).map((row) => row.waits!.question)).toEqual([resembles]);
  });
});

// Comparing each message with every other one would run into the timeout of the test.
it('reads 20,000 messages without comparing each with all others', () => {
  const list = talk(...Array.from({ length: 10_000 }, (_, index) => [`+ Is topic ${index} of the export ready?`, `- Topic ${index} is ready. Should I send number ${index}?`]).flat());
  expect(matchQuestions(list)).toHaveLength(10_000);
});

it('reads 10,000 reports that each ask something else without comparing each with all others', () => {
  const list = talk('+ Is the export ready?', '- It is.', ...Array.from({ length: 10_000 }, (_, index) => `- Topic ${index} is ready. Should I send artifact${index} to customer${index}?`));
  expect(matchQuestions(list).at(-1)!.waits?.question).toBe('Should I send artifact9999 to customer9999?');
});
