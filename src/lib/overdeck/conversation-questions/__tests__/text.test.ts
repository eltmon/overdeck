/** PAN-7670 WI-2: the rules for one text. */
import { describe, expect, it } from 'vitest';

import {
  asksSomething, contentWords, headingOf, isNoticeOrCommand, isShortReply, labelOf, plainText, readAnswer, readQuestion, readsLikeReport, repeatsQuestion,
  sameQuestion, sentencesOf, startsLikeReply,
} from '../text.js';

describe('sentencesOf', () => {
  it.each([
    ['Version 0.101.0 is out. It works.', ['Version 0.101.0 is out.', 'It works.']],
    ['Use a tool, e.g. Vitest. Then stop.', ['Use a tool, e.g. Vitest.', 'Then stop.']],
    ['See No. 5 there. No. That is wrong.', ['See No. 5 there.', 'No.', 'That is wrong.']],
    ['He asked "ready?" Then he left', ['He asked "ready?"', 'Then he left']],
    // A lower-case word goes on with a sentence that ended with a full stop.
    ['Wait... what?! Yes', ['Wait... what?!', 'Yes']],
    ['', []],
  ])('splits %j', (text, expected) => {
    expect(sentencesOf(text)).toEqual(expected);
  });

  // An expression that backtracks would run into the timeout of the test.
  it('takes linear time on a long run of marks', () => {
    expect(sentencesOf(`${'.'.repeat(1_000_000)}x ${'a.b'.repeat(400_000)}`)).toHaveLength(1);
  });
});

describe('plainText', () => {
  it('keeps the words of a link, and takes linear time on brackets without an end', () => {
    expect(plainText('See [the page](https://example.com/a) and ![x](b.png)')).toBe('See the page and x');
    expect(plainText('['.repeat(1_000_000))).toHaveLength(1_000_000);
  });
});

describe('headingOf', () => {
  it.each([
    ['## Costs', 'Costs'],
    ['**1. Many projects**', 'Many projects'],
    ['**Why it stopped:**', 'Why it stopped:'],
    ['**Why it stopped**:', 'Why it stopped'],
    ['**Why it stopped:** nobody asked', null],
    ['- **Favorites**', null],
    ['#1234 is merged', null],
  ])('reads %j', (line, expected) => {
    expect(headingOf(line)).toBe(expected);
  });
});

describe('contentWords', () => {
  it('keeps long words without stop words and endings', () => {
    expect([...contentWords('What about the **builds** of PAN-7436, still building a plan?')]).toEqual(['build', '7436', 'plan']);
  });

  it.each([['phone', 'phones'], ['fixed', 'fixes'], ['delete', 'deleting'], ['delete', 'deletion'], ['connection', 'connected']])('makes %j and %j equal', (a, b) => {
    expect([...contentWords(`${a} xxxx`)]).toEqual([...contentWords(`${b} xxxx`)]);
  });
});

describe('labelOf', () => {
  it('keeps a short message whole, in one line', () => {
    expect(labelOf('This is\n**confusing** me.')).toBe('This is confusing me.');
  });

  it('takes the first question of a long message', () => {
    expect(labelOf(`${'I looked at this for a while. '.repeat(6)}Why is it slow? And who knows?`)).toBe('Why is it slow?');
  });

  it('cuts a long message without a question', () => {
    const label = labelOf('word '.repeat(60));
    expect(label.endsWith('…')).toBe(true);
    expect(label.length).toBeLessThanOrEqual(121);
  });

  it('names a message that is only an attachment', () => {
    expect(labelOf('')).toBe('Attached files');
  });
});

describe('readAnswer', () => {
  it('takes the first sentence below a heading, and adds the next one to a very short one', () => {
    expect(readAnswer('## Result\n\nYes. It works on both machines. More follows here.')?.sentence).toBe('Yes. It works on both machines.');
    expect(readAnswer('**Result**\nIt works on both of the machines now.')?.sentence).toBe('It works on both of the machines now.');
  });

  it('leaves out code, tables, pictures and the status line', () => {
    const text = '```\nWhat is this?\n```\n| a | b? |\n![shot](/x.png)\nThe build is green on every machine.\nflywheel-tick: needs-you=May I merge?';
    expect(readAnswer(text)).toMatchObject({ sentence: 'The build is green on every machine.' });
    expect(readAnswer(text)?.ask).toBeUndefined();
  });

  it('has no answer in a status line alone, but one in code alone', () => {
    expect(readAnswer('flywheel-tick: tick=1')).toBeNull();
    expect(readAnswer('```\nnpm test\n```')?.sentence).toContain('npm test');
  });

  it.each([
    ['a question at the end', 'All done.\n\nShould I merge it?', 'Should I merge it?'],
    ['the last question, before more text', 'May I? Shall I merge it now? I would wait.', 'Shall I merge it now?'],
    ['a rhetorical one', 'It is slow.\n\nWhy is it slow? The disk is full.', undefined],
    ['why with "you"', 'Why do you want this one?', 'Why do you want this one?'],
    ['a rhetorical one after a lead-in', 'One thing: so why did it stop? No memory.', undefined],
    ['a question four blocks before the end', 'Shall I?\n\nOne.\n\nTwo.\n\nThree.', undefined],
    ['a heading', 'Text.\n\n**What is next?**', undefined],
  ])('finds the question back: %s', (_name, text, expected) => {
    expect(readAnswer(text)?.ask?.question).toBe(expected);
  });

  it.each([
    ['If something is missing, I\'ll tell you first.', true],
    ['After that you’ll get one proposal.', true],
    ['The full answer follows tomorrow.', true],
    ['I will check the disk.', false],
    ['You will need a key.', false],
  ])('finds the promise in %j: %s', (text, found) => {
    expect(readAnswer(text)?.promise).toBe(found ? text : undefined);
  });

  it('reads sections only from two headings on, and knows where the question stands', () => {
    expect(readAnswer('**Costs**\n\nIt is free for everybody here.')?.sections).toBeUndefined();
    const answer = readAnswer('Intro.\n\n## Costs\n\nIt is free. Do you want it?\n\n## Time\n\nIt takes two days.');
    expect(answer?.sections?.map(({ heading, sentence }) => [heading, sentence])).toEqual([
      ['Costs', 'It is free. Do you want it?'], ['Time', 'It takes two days.'],
    ]);
    expect(answer?.ask).toEqual({ question: 'Do you want it?', section: 0, about: ['intro', 'fre'] });
  });

  it('says what a question points at, from the blocks up to it', () => {
    const list = 'Two mistakes in the garden.\n\n1. The gate is open.\n2. The pump leaks.';
    expect(readAnswer(`${list}\n\nShould I start them? The weather stays dry.`)?.ask).toEqual({ question: 'Should I start them?', about: ['gat', 'open', 'pump', 'leak', 'start'] });
    expect(readAnswer(`${list}\n\nShould I repair the gate and the pump?`)?.ask).toEqual({ question: 'Should I repair the gate and the pump?' });
    const long = Array.from({ length: 200 }, (_, index) => `word${index}x`).join(' ');
    expect(readAnswer(`${long}\n\nShould I?`)?.ask?.about).toHaveLength(80);
  });

  it('keeps at most 80 words of a section', () => {
    const long = Array.from({ length: 200 }, (_, index) => `word${index}x`).join(' ');
    expect(readAnswer(`## A\n\n${long}\n\n## B\n\nText.`)?.sections?.[0]?.words).toHaveLength(80);
  });
});

describe('replies, notices and reports', () => {
  it.each(['yes', 'Ok, do that', '1A 2A', 'B', 'A', 'a and c', 'let’s go', 'Go on', '2 please', '2', '1 and 3', '1. and 2.', '1, 2', '1.', '2)'])('%j is a short reply', (text) => {
    expect(isShortReply(text)).toBe(true);
  });

  it.each(['A new button for exports', '3 projects are missing', '404 on the page', '1,000 rows are gone', '3.5 GB are gone', 'Google Chat works', 'Nothing works', 'Oklahoma', 'Yeah I think we would prefer to wait a bit longer here'])('%j is no short reply', (text) => {
    expect(isShortReply(text)).toBe(false);
  });

  it('knows a longer reply by its first word', () => {
    expect(startsLikeReply('Yeah I think we would prefer to wait a bit longer here')).toBe(true);
  });

  it.each([['yes, why was it stopped', true], ['ok and what now', true], ['Yes you can close it', false], ['I know why', false]])('%j asks something: %s', (text, expected) => {
    expect(asksSomething(text)).toBe(expected);
  });

  it.each([
    ['Operator answered your question (q-1): yes', true], ['Operator answered the pending question: Q: Which color? A: Blue', true], ['Resumed from dashboard', true], ['/model opus', true], ['/pan:status', true],
    ['<command-message>x</command-message> <command-name>/x</command-name>', true], ['/home/me/a.txt is missing', false], ['Go on', false],
  ])('%j is a notice or command: %s', (text, expected) => {
    expect(isNoticeOrCommand(text)).toBe(expected);
  });

  it.each([['PAN-7442 is ready', true], ['#12 is green', true], ['Is PAN-7442 ready?', false], ['Go on', false]])('%j reads like a report: %s', (text, expected) => {
    expect(readsLikeReport(text)).toBe(expected);
  });
});

describe('sameQuestion', () => {
  it.each([
    ['Do you want me to build it now?', 'My question back was: do you want me to build it now?', true],
    ['May I close the old collection issue today?', 'So may I close that old collection issue?', true],
    ['May I close it?', 'May I merge it?', false],
    ['Should the list open at the bars?', 'Should the report open in a tab?', false],
  ])('%j and %j: %s', (a, b, expected) => {
    expect(sameQuestion(readQuestion(a), readQuestion(b))).toBe(expected);
  });
});

describe('repeatsQuestion', () => {
  const pointing = ['delet', 'account', 'lost', 'phon', 'start'];
  it.each([
    ['Shall I publish the page?', [], 'May I publish that page tomorrow?', [], true],
    ['Should I start them?', pointing, 'Should I start the fixes for deleting accounts and lost phones?', [], true],
    ['Should I start the fixes for deleting accounts and lost phones?', [], 'Should I start them?', pointing, true],
    ['Should I start them?', pointing, 'Should I start the account of the museum?', [], false],
    ['Shall I publish it?', [], 'Shall I merge it?', [], false],
    ['Shall I order the lamp?', [], 'Shall I order the camera?', [], false],
    // What has another number is something else. A count is no number of a thing.
    ['Shall I delete the workspace PAN-7111?', [], 'Shall I delete the workspace PAN-7222?', [], false],
    ['Shall I delete the workspace PAN-7111?', [], 'May I delete that workspace, #7111?', [], true],
    ['Shall I delete the old workspace folder PAN-7111 today?', [], 'Shall I delete the old workspace folder PAN-7222 today?', [], false],
    ['Shall I publish the 3 pages?', [], 'May I publish the 5 pages?', [], true],
    ['Shall I delete the workspace PAN-7111?', [], 'Shall I delete that workspace now?', [], true],
  ])('%j %j and %j %j: %s', (a, aboutA, b, aboutB, expected) => {
    expect(repeatsQuestion(readQuestion(a, aboutA), readQuestion(b, aboutB))).toBe(expected);
  });
});
