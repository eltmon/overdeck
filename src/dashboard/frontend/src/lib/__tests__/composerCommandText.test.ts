import { describe, expect, it } from 'vitest';

import { isConversationOnlyCommand, isPortableComposerCommand } from '../composerCommandText';

describe('composer command predicates (PAN-6034)', () => {
  it('recognizes /pan commands', () => {
    expect(isPortableComposerCommand('/pan status')).toBe(true);
    expect(isPortableComposerCommand('/pan')).toBe(true);
    expect(isPortableComposerCommand('/pancake')).toBe(false);
    expect(isPortableComposerCommand('hello /pan status')).toBe(false);
  });

  it('recognizes commands that need an open conversation', () => {
    expect(isConversationOnlyCommand('/pan fork')).toBe(true);
    expect(isConversationOnlyCommand('/handoff x')).toBe(true);
    expect(isConversationOnlyCommand('/pan-handoff')).toBe(true);
    expect(isConversationOnlyCommand('/pan handoff --model opus')).toBe(true);
    expect(isConversationOnlyCommand('/pan status')).toBe(false);
    expect(isConversationOnlyCommand('/handoffs')).toBe(false);
  });
});
