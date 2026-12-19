import { describe, expect, it } from 'vitest';

import { getRowSearchText } from '../helpers';
import type { MessagesTimelineRow } from '../../MessagesTimeline.logic';
import type { ChatMessage } from '../../chat-types';

const MARKER = 'flywheel-tick: tick=49 pick=none phase=watch in-flight=none needs-you=none';

function messageRow(message: ChatMessage): MessagesTimelineRow {
  return { kind: 'message', id: message.id, createdAt: message.createdAt, message, durationStart: message.createdAt };
}

describe('getRowSearchText (PAN-6814)', () => {
  it('drops a hidden marker line from an assistant message row', () => {
    const row = messageRow({ id: 'asst-1', role: 'assistant', text: `Prose.\n\n${MARKER}`, createdAt: '2026-11-01T00:00:00Z' });
    expect(getRowSearchText(row)).toBe('Prose.');
  });

  it('leaves a user message row with a marker line unchanged', () => {
    const row = messageRow({ id: 'user-1', role: 'user', text: `My question.\n\n${MARKER}`, createdAt: '2026-11-01T00:00:00Z' });
    expect(getRowSearchText(row)).toBe(`My question.\n\n${MARKER}`);
  });
});
