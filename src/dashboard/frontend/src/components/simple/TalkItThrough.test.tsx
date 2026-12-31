/**
 * PAN-2908 · C-SIMPLE — seedDiscussPrompt's pure-function contract. The composer
 * is covered by components/home/__tests__/HomeComposer.test.tsx.
 */
import { describe, expect, it } from 'vitest';
import { seedDiscussPrompt } from './TalkItThrough';

describe('seedDiscussPrompt', () => {
  it('seeds the conversation with a discuss-first, file-only-when-told prompt', () => {
    const prompt = seedDiscussPrompt('add dark mode to the mobile app');
    expect(prompt).toContain('do not file anything yet');
    expect(prompt).toContain('add dark mode to the mobile app');
    expect(prompt).toContain('file it as an issue');
  });
});
