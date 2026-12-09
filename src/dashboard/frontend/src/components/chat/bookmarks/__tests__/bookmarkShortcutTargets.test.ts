/** PAN-6351 WI-6: every D-9/D-10 rule for the bookmark shortcut targets. */
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../chat-types';
import {
  focusedMessageId,
  isBookmarkableMessage,
  isShortcutTargetPanel,
  lastBookmarkableMessage,
  markActiveConversationPanel,
} from '../bookmarkShortcutTargets';

const mounted: HTMLElement[] = [];

function mount<T extends HTMLElement>(el: T): T {
  document.body.appendChild(el);
  mounted.push(el);
  return el;
}

function html(markup: string): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.innerHTML = markup;
  return mount(wrapper);
}

/** Dispatches a keydown on `target` and returns the event, so its `.target` is set. */
function press(target: EventTarget): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

afterEach(() => {
  for (const el of mounted.splice(0)) el.remove();
  markActiveConversationPanel(null);
});

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'm1',
    role: 'assistant',
    text: 'hello',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('isBookmarkableMessage (D-10)', () => {
  it('skips an optimistic id', () => {
    expect(isBookmarkableMessage(makeMessage({ id: 'optimistic-1' }), false)).toBe(false);
  });

  it('skips subagent, held and scheduled delivery states', () => {
    expect(isBookmarkableMessage(makeMessage({ role: 'user', deliveryState: 'subagent' }), false)).toBe(false);
    expect(isBookmarkableMessage(makeMessage({ role: 'user', deliveryState: 'held' }), false)).toBe(false);
    expect(isBookmarkableMessage(makeMessage({ role: 'user', deliveryState: 'scheduled' }), false)).toBe(false);
  });

  it('skips a slash-command user message', () => {
    const text = '<command-name>/effort</command-name>\n<command-message>effort</command-message>';
    expect(isBookmarkableMessage(makeMessage({ role: 'user', text }), false)).toBe(false);
  });

  it('skips a summary-fork user message', () => {
    const text = '## Conversation Summary Fork\n\nsummary context';
    expect(isBookmarkableMessage(makeMessage({ role: 'user', text }), false)).toBe(false);
  });

  it('skips a reviewer-context user message', () => {
    const text = '# Review Context\nreviewer context';
    expect(isBookmarkableMessage(makeMessage({ role: 'user', text }), false)).toBe(false);
  });

  it('skips a streaming assistant message with no completedAt', () => {
    expect(isBookmarkableMessage(makeMessage({ role: 'assistant', completedAt: undefined }), true)).toBe(false);
  });

  it('does not skip a non-streaming assistant message with no completedAt', () => {
    expect(isBookmarkableMessage(makeMessage({ role: 'assistant', completedAt: undefined }), false)).toBe(true);
  });

  it('skips a role other than user or assistant', () => {
    expect(isBookmarkableMessage(makeMessage({ role: 'system' }), false)).toBe(false);
  });

  it('allows a finished assistant message and a plain user message', () => {
    expect(isBookmarkableMessage(makeMessage({ role: 'assistant', completedAt: '2026-01-01T00:00:01.000Z' }), true)).toBe(true);
    expect(isBookmarkableMessage(makeMessage({ role: 'user', text: 'hi there' }), false)).toBe(true);
  });
});

describe('lastBookmarkableMessage (D-10)', () => {
  it('returns the last bookmarkable message, skipping trailing skip-rule messages', () => {
    const messages: ChatMessage[] = [
      makeMessage({ id: 'm1', role: 'user', text: 'first' }),
      makeMessage({ id: 'm2', role: 'assistant', completedAt: '2026-01-01T00:00:01.000Z' }),
      makeMessage({ id: 'optimistic-3', role: 'user', text: 'pending' }),
    ];
    expect(lastBookmarkableMessage(messages, false)?.id).toBe('m2');
  });

  it('returns null when nothing is bookmarkable', () => {
    const messages: ChatMessage[] = [
      makeMessage({ id: 'optimistic-1' }),
      makeMessage({ id: 'm2', role: 'user', deliveryState: 'held' }),
    ];
    expect(lastBookmarkableMessage(messages, false)).toBeNull();
  });
});

describe('isShortcutTargetPanel (D-9)', () => {
  it('returns false for a null root', () => {
    expect(isShortcutTargetPanel(null, press(document.body))).toBe(false);
  });

  it('returns false for a detached root', () => {
    const root = document.createElement('div');
    expect(isShortcutTargetPanel(root, press(document.body))).toBe(false);
  });

  it('with two panels in the document, returns true only for the one focus is inside', () => {
    const wrapperA = html('<div data-conversation-panel=""><button id="a-btn"></button></div>');
    const wrapperB = html('<div data-conversation-panel=""><button id="b-btn"></button></div>');
    const panelA = wrapperA.querySelector('[data-conversation-panel]')!;
    const panelB = wrapperB.querySelector('[data-conversation-panel]')!;
    const aButton = wrapperA.querySelector('#a-btn')!;

    const event = press(aButton);

    expect(isShortcutTargetPanel(panelA, event)).toBe(true);
    expect(isShortcutTargetPanel(panelB, event)).toBe(false);
  });

  it('with focus on document.body, returns true only for the last-marked active panel', () => {
    const wrapperA = html('<div data-conversation-panel=""></div>');
    const wrapperB = html('<div data-conversation-panel=""></div>');
    const panelA = wrapperA.querySelector('[data-conversation-panel]')!;
    const panelB = wrapperB.querySelector('[data-conversation-panel]')!;
    markActiveConversationPanel(panelA);

    const event = press(document.body);

    expect(isShortcutTargetPanel(panelA, event)).toBe(true);
    expect(isShortcutTargetPanel(panelB, event)).toBe(false);
  });

  it('returns true when no panel holds focus and no connected panel was marked active', () => {
    const wrapper = html('<div data-conversation-panel=""></div>');
    const panel = wrapper.querySelector('[data-conversation-panel]')!;
    expect(isShortcutTargetPanel(panel, press(document.body))).toBe(true);
  });

  it('ignores a marked-active panel that has since been removed from the document', () => {
    const wrapperA = html('<div data-conversation-panel=""></div>');
    const wrapperB = html('<div data-conversation-panel=""></div>');
    const panelA = wrapperA.querySelector('[data-conversation-panel]')!;
    const panelB = wrapperB.querySelector('[data-conversation-panel]')!;
    markActiveConversationPanel(panelA);
    panelA.remove();

    expect(isShortcutTargetPanel(panelB, press(document.body))).toBe(true);
  });
});

describe('focusedMessageId (D-10)', () => {
  it('returns the data-message-id of the focus element when it is inside root', () => {
    const wrapper = html('<div data-conversation-panel=""><div data-message-id="m1"><button id="btn"></button></div></div>');
    const root = wrapper.querySelector('[data-conversation-panel]')!;
    const button = wrapper.querySelector('#btn')!;
    expect(focusedMessageId(root, press(button))).toBe('m1');
  });

  it('returns null when the focus element is outside root', () => {
    const wrapper = html('<div data-conversation-panel=""></div>');
    const root = wrapper.querySelector('[data-conversation-panel]')!;
    const outside = html('<div data-message-id="m1"><button id="btn"></button></div>');
    const button = outside.querySelector('#btn')!;
    expect(focusedMessageId(root, press(button))).toBeNull();
  });

  it('returns null when nothing with data-message-id is focused', () => {
    const wrapper = html('<div data-conversation-panel=""><button id="btn"></button></div>');
    const root = wrapper.querySelector('[data-conversation-panel]')!;
    const button = wrapper.querySelector('#btn')!;
    expect(focusedMessageId(root, press(button))).toBeNull();
  });

  it('returns null for a null root', () => {
    expect(focusedMessageId(null, press(document.body))).toBeNull();
  });
});
