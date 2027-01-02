import { describe, expect, it } from 'vitest';
import { isTeammateRefusal, NO_ACCESS, TeammateRefusedError } from '../teammateRefusal';

describe('the refusal of a teammate (PAN-8446)', () => {
  it('has these words', () => {
    expect(NO_ACCESS).toBe('You have no access to this page. Ask the person who runs this Overdeck.');
    expect(new TeammateRefusedError().message).toBe(NO_ACCESS);
  });

  it('is a 403 with the code of the team member fence', () => {
    expect(isTeammateRefusal(403, { code: 'team-route-not-shared' })).toBe(true);
  });

  it.each([
    [401, { code: 'team-route-not-shared' }],
    [503, { code: 'team-route-not-shared' }],
    [403, { code: 'host-not-allowed' }],
    [403, null],
  ])('is not %i with %o', (status, body) => {
    expect(isTeammateRefusal(status, body)).toBe(false);
  });
});
