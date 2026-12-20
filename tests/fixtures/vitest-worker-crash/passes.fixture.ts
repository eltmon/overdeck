import { expect, it } from 'vitest';

// Proves the fixture directory was found and at least one fixture ran
// normally alongside the two that kill their own worker (PAN-6932).
it('passes normally', () => {
  expect(true).toBe(true);
});
