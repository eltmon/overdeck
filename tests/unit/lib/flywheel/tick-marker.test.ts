import { describe, expect, it } from 'vitest';

import {
  TICK_MARKER_PREFIX,
  findLastTick,
  formatTickMarker,
  needsYouBlocks,
  needsYouContext,
  parseTickMarker,
  pickNeedsYouBlock,
  resolveNeedsYouItems,
  type TickMarker,
  type TickMarkerMessage,
} from '../../../../src/lib/flywheel/tick-marker.js';
import { needsYouAnswerMessage } from '@overdeck/contracts';
import { LONG_TICK_ITEM, LONG_TICK_MESSAGE, LONG_TICK_PASSAGE } from '../../../../src/dashboard/frontend/tests/fixtures/flywheel-long-tick.js';

const fixtures: TickMarker[] = [
  { tick: 3, pick: 'PAN-3964', phase: 'watch', inFlight: ['PAN-3964', 'PAN-3920'], needsYou: null },
  { tick: 0, pick: null, phase: 'idle', inFlight: [], needsYou: 'pipeline idle — nothing pickable' },
  { tick: 12, pick: 'MIN-7', phase: 'stopping', inFlight: ['MIN-7'], needsYou: 'merge PAN-1 when x=y holds' },
];

describe('tick marker (PAN-3964 FR-2)', () => {
  it.each(fixtures)('round-trips tick $tick', (fixture) => {
    const line = formatTickMarker(fixture);
    expect(line.startsWith(TICK_MARKER_PREFIX)).toBe(true);
    expect(parseTickMarker(line)).toEqual(fixture);
  });

  it('prints the exact shape the skill documents', () => {
    expect(formatTickMarker(fixtures[0]!)).toBe(
      'flywheel-tick: tick=3 pick=PAN-3964 phase=watch in-flight=PAN-3964,PAN-3920 needs-you=none',
    );
  });

  it('the last marker line wins', () => {
    const text = [
      'Oriented.',
      'flywheel-tick: tick=1 pick=PAN-1 phase=launch in-flight=PAN-1 needs-you=none',
      'more prose',
      'flywheel-tick: tick=2 pick=none phase=watch in-flight=none needs-you=none',
      'trailing prose',
    ].join('\n');
    expect(parseTickMarker(text)).toEqual({ tick: 2, pick: null, phase: 'watch', inFlight: [], needsYou: null });
  });

  it('maps `none` to null / empty', () => {
    const parsed = parseTickMarker('flywheel-tick: tick=4 pick=none phase=park in-flight=none needs-you=none');
    expect(parsed).toEqual({ tick: 4, pick: null, phase: 'park', inFlight: [], needsYou: null });
  });

  it('parses an unknown phase as watch', () => {
    expect(parseTickMarker('flywheel-tick: tick=5 pick=none phase=dancing in-flight=none needs-you=none')?.phase).toBe('watch');
  });

  it('needs-you keeps spaces and `=` inside its value', () => {
    const parsed = parseTickMarker('flywheel-tick: tick=6 pick=PAN-2 phase=watch in-flight=PAN-2 needs-you=decide a=b or c = d');
    expect(parsed?.needsYou).toBe('decide a=b or c = d');
  });

  it('tolerates a backtick-wrapped line', () => {
    expect(parseTickMarker('`flywheel-tick: tick=7 pick=none phase=idle in-flight=none needs-you=none`')?.tick).toBe(7);
  });

  it('returns null without a marker or with a template placeholder tick', () => {
    expect(parseTickMarker('no marker here')).toBeNull();
    expect(parseTickMarker('print flywheel-tick: … phase=stopping, then end.')).toBeNull();
  });

  it('a backtick-wrapped marker with a target in needs-you keeps the target text (PAN-5239)', () => {
    const parsed = parseTickMarker(
      '`flywheel-tick: tick=8 pick=none phase=idle in-flight=none needs-you=upload AAB <https://play.google.com/console/x>`',
    );
    expect(parsed?.needsYou).toBe('upload AAB <https://play.google.com/console/x>');
  });

  it('findLastTick reads assistant messages only, newest first', () => {
    const messages = [
      { role: 'assistant', text: 'flywheel-tick: tick=1 pick=PAN-1 phase=launch in-flight=PAN-1 needs-you=none', createdAt: '2026-09-23T10:00:00Z' },
      { role: 'assistant', text: 'working…', createdAt: '2026-09-23T10:01:00Z' },
      { role: 'user', text: 'flywheel-tick: tick=99 pick=none phase=stopping in-flight=none needs-you=none', createdAt: '2026-09-23T10:02:00Z' },
    ];
    expect(findLastTick(messages)).toEqual({
      tick: 1, pick: 'PAN-1', phase: 'launch', inFlight: ['PAN-1'], needsYou: null, at: '2026-09-23T10:00:00Z',
    });
    expect(findLastTick([])).toBeNull();
  });

  it('findLastTick carries the tick message id when present (PAN-4751)', () => {
    const messages = [
      {
        role: 'assistant',
        text: 'flywheel-tick: tick=1 pick=PAN-1 phase=launch in-flight=PAN-1 needs-you=none',
        createdAt: '2026-09-23T10:00:00Z',
        id: 'msg-1',
      },
    ];
    expect(findLastTick(messages)).toEqual({
      tick: 1, pick: 'PAN-1', phase: 'launch', inFlight: ['PAN-1'], needsYou: null, at: '2026-09-23T10:00:00Z', messageId: 'msg-1',
    });
  });
});

function tickMessage(tick: number, needsYou: string | null, id?: string, createdAt?: string): TickMarkerMessage {
  return {
    role: 'assistant',
    text: formatTickMarker({ tick, pick: null, phase: 'watch', inFlight: [], needsYou }),
    createdAt: createdAt ?? `2026-09-23T10:${String(tick).padStart(2, '0')}:00Z`,
    ...(id ? { id } : {}),
  };
}

describe('resolveNeedsYouItems (PAN-5198)', () => {
  it('extends an item back through consecutive ticks that carry it', () => {
    const messages = [
      tickMessage(1, null, 'm1'),
      tickMessage(2, 'merge PR #7', 'm2'),
      tickMessage(3, 'merge PR #7', 'm3'),
      tickMessage(4, 'merge PR #7', 'm4'),
      tickMessage(5, 'merge PR #7', 'm5'),
    ];
    expect(resolveNeedsYouItems(messages)).toEqual([
      { text: 'merge PR #7', firstRaisedTick: 2, firstRaisedAt: tickMessage(2, 'merge PR #7', 'm2').createdAt, firstRaisedMessageId: 'm2' },
    ]);
  });

  it('a run ends at the first older tick lacking the item', () => {
    const messages = [tickMessage(1, 'a'), tickMessage(2, 'b'), tickMessage(3, 'a; b')];
    const items = resolveNeedsYouItems(messages);
    expect(items.find((i) => i.text === 'a')?.firstRaisedTick).toBe(3);
    expect(items.find((i) => i.text === 'b')?.firstRaisedTick).toBe(2);
  });

  it('matches case- and space-insensitively but keeps the newest spelling', () => {
    const messages = [tickMessage(1, 'A thing'), tickMessage(2, ' a THING ')];
    expect(resolveNeedsYouItems(messages)).toEqual([
      { text: 'a THING', firstRaisedTick: 1, firstRaisedAt: tickMessage(1, 'A thing').createdAt },
    ]);
  });

  it('a non-tick user message between ticks neither breaks nor extends a run', () => {
    const messages = [
      tickMessage(2, 'a', 'm2'),
      { role: 'user', text: 'flywheel-tick: tick=99 pick=none phase=watch in-flight=none needs-you=a', createdAt: '2026-09-23T10:02:30Z' },
      tickMessage(3, 'a', 'm3'),
    ];
    expect(resolveNeedsYouItems(messages)).toEqual([
      { text: 'a', firstRaisedTick: 2, firstRaisedAt: tickMessage(2, 'a', 'm2').createdAt, firstRaisedMessageId: 'm2' },
    ]);
  });

  it('returns [] when the newest tick has needs-you=none or there is no tick', () => {
    expect(resolveNeedsYouItems([tickMessage(1, null)])).toEqual([]);
    expect(resolveNeedsYouItems([])).toEqual([]);
  });

  it('an item absent from the newest tick produces no entry', () => {
    const messages = [tickMessage(1, 'a; b'), tickMessage(2, 'a')];
    expect(resolveNeedsYouItems(messages)).toEqual([
      { text: 'a', firstRaisedTick: 1, firstRaisedAt: tickMessage(1, 'a; b').createdAt },
    ]);
  });

  it('a first-raised message without an id has no firstRaisedMessageId key', () => {
    const messages = [tickMessage(1, 'a')];
    const [item] = resolveNeedsYouItems(messages);
    expect(item).not.toHaveProperty('firstRaisedMessageId');
  });

  it('adding a target on a later tick does not reset firstRaisedTick (PAN-5239 FR-3)', () => {
    const messages = [
      tickMessage(1, 'upload AAB', 'm1'),
      tickMessage(2, 'upload AAB <https://a.test>', 'm2'),
    ];
    const items = resolveNeedsYouItems(messages);
    expect(items).toHaveLength(1);
    expect(items[0]?.firstRaisedTick).toBe(1);
  });
  function proseTick(tick: number, needsYou: string, prose: string): TickMarkerMessage {
    const base = tickMessage(tick, needsYou);
    return { ...base, text: `${prose}\n${base.text}` };
  }

  it('needs-you items carry the first-raised message prose without the tick line (PAN-5283 D18)', () => {
    const messages = [proseTick(4, 'fix main', 'CI is red on main.'), tickMessage(5, 'fix main')];
    const [item] = resolveNeedsYouItems(messages);
    expect(item?.firstRaisedTick).toBe(4);
    expect(item?.context).toBe('CI is red on main.');
  });

  it('context is omitted when the message is only the tick line', () => {
    const [item] = resolveNeedsYouItems([tickMessage(4, 'fix main')]);
    expect(item).not.toHaveProperty('context');
  });

  it('picks the paragraph that asks, not the first bullet that names one of two ids (PAN-7710)', () => {
    const [item] = resolveNeedsYouItems([
      { role: 'assistant', text: LONG_TICK_MESSAGE, createdAt: '2026-12-27T18:35:00Z', id: 'm1199' },
    ]);
    expect(item?.text).toBe(LONG_TICK_ITEM);
    expect(item?.context).toBe(LONG_TICK_PASSAGE);
  });

  it('gives no context when no block belongs to the item (PAN-7710)', () => {
    const [item] = resolveNeedsYouItems([proseTick(4, 'fix main', 'The deploy ran clean. Nothing else happened.')]);
    expect(item).not.toHaveProperty('context');
  });
});

const PAN_3290_ITEM = 'PAN-3290 has an empty leftover workspace, remove it or start the issue?';
const PAN_3290_MESSAGE = [
  'Tick 41 summary.',
  '',
  '- PAN-3290 has an empty leftover workspace (workspaces/feature-pan-3290, no commits, no PR). Remove it, or start the issue?',
  '- PAN-6340 merged; the deploy ran clean.',
  '',
  'Bookmarks: PAN-6351 shipped the hover affordance on messages and a Bookmarks button in the conversation header, so bookmarks are now discoverable from every conversation. That closes the last open item in the bookmarks epic and leaves nothing pending on that front for the operator to decide today.',
  'flywheel-tick: tick=41 pick=none phase=watch in-flight=none needs-you=PAN-3290 has an empty leftover workspace, remove it or start the issue?',
].join('\n');
const PAN_3290_PASSAGE = 'PAN-3290 has an empty leftover workspace (workspaces/feature-pan-3290, no commits, no PR). Remove it, or start the issue?';

describe('needsYouContext passage (PAN-6356)', () => {
  it('picks the item\'s own passage, not the message tail', () => {
    const [item] = resolveNeedsYouItems([
      { role: 'assistant', text: PAN_3290_MESSAGE, createdAt: '2026-12-09T00:00:00Z', id: 'm41' },
    ]);
    expect(item?.context).toBe(PAN_3290_PASSAGE);
  });

  it('a tie on ID count is broken by the block that shares more item words (D4)', () => {
    const message = [
      '- PAN-3290: no PR yet',
      '- PAN-3290 has an empty leftover workspace, remove it or start the issue?',
      'flywheel-tick: tick=1 pick=none phase=watch in-flight=none needs-you=PAN-3290 has an empty leftover workspace, remove it or start the issue?',
    ].join('\n');
    expect(needsYouContext(message, PAN_3290_ITEM)).toBe(
      'PAN-3290 has an empty leftover workspace, remove it or start the issue?',
    );
  });

  it('falls back to the word rule when the item has no IDs', () => {
    const message = [
      '- Unrelated note about deploys.',
      '- Please restart the stalled review convoy for this batch.',
      'flywheel-tick: tick=1 pick=none phase=watch in-flight=none needs-you=restart the stalled review convoy',
    ].join('\n');
    expect(needsYouContext(message, 'restart the stalled review convoy')).toBe(
      'Please restart the stalled review convoy for this batch.',
    );
  });

  it('a question about another issue does not win for an item without ids (PAN-7710)', () => {
    const message = [
      '- The npm sign in expired on this machine, so the publish step waits for a sign in to npm.',
      '- PAN-6978 has two approaches for the npm publish step. Which one do you prefer?',
    ].join('\n');
    expect(needsYouContext(message, 'npm needs a new sign in on this machine before the publish step')).toBe(
      'The npm sign in expired on this machine, so the publish step waits for a sign in to npm.',
    );
  });

  it('takes the question below an item without ids when it names no issue (PAN-7710)', () => {
    const message = [
      'The npm sign in expired on this machine.',
      '',
      'Can you do it tonight?',
      '',
      'Will it rain?',
    ].join('\n');
    expect(needsYouContext(message, 'npm sign in expired')).toBe('Can you do it tonight?');
  });

  it('an asking block after the bullets is not taken across a block about another issue (PAN-7710)', () => {
    const own = 'PAN-9101 is not fixed yet.';
    const other = 'PAN-9200 waits for its review.';
    const question = 'Should I start it?';
    expect(needsYouContext([`- ${own}`, '', question].join('\n'), 'start PAN-9101')).toBe(question);
    expect(needsYouContext([`- ${own}`, `- ${other}`, '', question].join('\n'), 'start PAN-9101')).toBe(own);
    // The third block after it is too far away to belong to it.
    expect(needsYouContext([own, 'One.', 'Two.', question].join('\n\n'), 'start PAN-9101')).toBe(own);
  });

  it('the words of an address do not count, and an address with a ? asks nothing (PAN-7710)', () => {
    const message = [
      '- See [the log](https://ci.test/shared/mailbox/address?).',
      '- The shared mailbox is not set up.',
    ].join('\n');
    expect(needsYouContext(message, 'set up the shared mailbox address')).toBe('The shared mailbox is not set up.');
  });

  it('keeps the Markdown of a block whole and cuts a long one as plain text (PAN-7710)', () => {
    const link = `[PAN-3290](https://github.com/eltmon/overdeck/issues/3290?${'q'.repeat(700)})`;
    const short = `**Decide** about ${link} today.`;
    // Long only because of its address: the reader sees 30 characters.
    expect(needsYouContext(short, 'PAN-3290 needs a decision')).toBe(short);

    const long = `${'before '.repeat(100)}**${link}** has two ways out. Which **one** do you want? ${'after '.repeat(100)}`;
    const cut = needsYouContext(long, 'PAN-3290 needs a decision')!;
    expect(cut.length).toBeLessThanOrEqual(600);
    expect(cut).toMatch(/^….*PAN-3290 has two ways out\. Which one do you want\? .*…$/);
    expect(cut).not.toMatch(/\*\*|\]\(/);

    const statement = `${'x'.repeat(900)} PAN-3290 ${'y'.repeat(196)}`;
    const aroundId = needsYouContext(statement, 'PAN-3290 needs a decision')!;
    expect(aroundId).toMatch(/^….*PAN-3290/);
    expect(aroundId.length).toBeLessThanOrEqual(600);

    const longSentence = `PAN-3290: ${'z'.repeat(900)} yes or no?`;
    expect(needsYouContext(longSentence, 'PAN-3290 needs a decision')).toMatch(/yes or no\?$/);
  });

  it('shows a table row with dots between its cells (PAN-7710)', () => {
    const message = ['| Issue | State |', '|---|---|', '| PAN-3290 | waits for you |'].join('\n');
    expect(needsYouContext(message, 'PAN-3290 needs a decision')).toBe('PAN-3290 · waits for you');
  });

  it('pickNeedsYouBlock returns null when no block qualifies', () => {
    expect(pickNeedsYouBlock(['totally unrelated text'], 'PAN-9999 fix the widget')).toBeNull();
  });

  it('a shorter or mismatched fence-like line inside a fence does not close it (CodeRabbit)', () => {
    const message = [
      '````',
      '```',
      'PAN-3290 delete workspace?',
      '````',
      'flywheel-tick: tick=1 pick=none phase=watch in-flight=none needs-you=PAN-3290 delete workspace?',
    ].join('\n');
    expect(needsYouBlocks(message)).toEqual([]);
  });

  it('a fence closes only with a matching character and at least the opening length (CodeRabbit)', () => {
    const message = ['~~~', 'code', '~~~~', 'after the fence'].join('\n');
    expect(needsYouBlocks(message)).toEqual(['after the fence']);
  });

  it('matches an item word containing a Unicode letter (CodeRabbit)', () => {
    const message = [
      'Please review café settings before merging.',
      'flywheel-tick: tick=1 pick=none phase=watch in-flight=none needs-you=review café settings',
    ].join('\n');
    expect(needsYouContext(message, 'review café settings')).toBe('Please review café settings before merging.');
  });
});

describe('the answer of a needs-you item (PAN-7710)', () => {
  const answered = (text: string, minute: number): TickMarkerMessage =>
    ({ role: 'user', text, createdAt: `2026-09-23T10:${String(minute).padStart(2, '0')}:30Z` });

  it('an answer inside pasted_content marks its item', () => {
    const wrapped = `<pasted_content id="13bc">\n${needsYouAnswerMessage('Which name? <https://a.test>', 'Overdeck')}\n</pasted_content id="13bc">`;
    const messages = [tickMessage(1, 'which name?; which address?'), answered(wrapped, 1), tickMessage(2, 'which name?; which address?')];
    const [name, address] = resolveNeedsYouItems(messages);
    expect(name?.answer).toEqual({ text: 'Overdeck', at: '2026-09-23T10:01:30Z' });
    expect(address).not.toHaveProperty('answer');
  });

  it('an answer after the newest tick counts, the newest one wins, and one message can hold two', () => {
    const both = `${needsYouAnswerMessage('a thing', 'new')}\n${needsYouAnswerMessage('b thing', 'yes')}`;
    const items = resolveNeedsYouItems([tickMessage(1, 'a thing; b thing'), answered(needsYouAnswerMessage('a thing', 'old'), 2), answered(both, 3)]);
    expect(items.map((item) => item.answer?.text)).toEqual(['new', 'yes']);
  });

  it('an answer from before the item was raised again does not count', () => {
    const messages = [
      tickMessage(1, 'which name?'),
      answered(needsYouAnswerMessage('which name?', 'Overdeck'), 1),
      tickMessage(2, null),
      tickMessage(3, 'which name?; other'),
      tickMessage(4, 'which name?; other'),
    ];
    expect(resolveNeedsYouItems(messages)[0]).not.toHaveProperty('answer');
  });

  it('an assistant message that quotes the format answers nothing', () => {
    const quote = { ...answered(needsYouAnswerMessage('which name?', 'x'), 2), role: 'assistant' };
    expect(resolveNeedsYouItems([tickMessage(1, 'which name?'), quote])[0]).not.toHaveProperty('answer');
  });
});
