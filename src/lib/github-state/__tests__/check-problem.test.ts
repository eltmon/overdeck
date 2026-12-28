import { describe, expect, it } from 'vitest';

import { gitHubProblemKind, isLastingFailure, trackerProblemKind } from '../check-problem.js';
import { TOO_MANY_OPEN } from '../detail-reads.js';

describe('the kind of a failed check (PAN-7746)', () => {
  it.each([
    ['no gh login', 'signed-out', false],
    ['HTTP 401', 'signed-out', false],
    ['REST 401: Unauthorized', 'signed-out', false],
    ['Bad credentials', 'signed-out', false],
    ['Resource protected by organization SAML enforcement', 'sso', true],
    [TOO_MANY_OPEN, 'too-many-pull-requests', true],
    ["Could not resolve to a Repository with the name 'o/a'.", 'not-found', true],
    ['the repository was not found', 'not-found', true],
    ['REST 404', 'not-found', true],
    ['Resource not accessible by integration', 'no-access', true],
    ['HTTP 403', 'no-access', true],
    ['HTTP 403: API rate limit exceeded', 'other', false],
    ['API rate limit already exceeded for user', 'other', false],
    ['getaddrinfo ENOTFOUND api.github.com', 'other', false],
    ['HTTP 502', 'other', false],
    ['GitHub did not answer for this repository', 'other', false],
  ])('GitHub: "%s" is %s', (reason, kind, lasting) => {
    expect(gitHubProblemKind(reason)).toBe(kind);
    expect(isLastingFailure(reason)).toBe(lasting);
  });

  it.each([
    ['Linear API error: 401', 'tracker-refused'],
    ['Request failed with status 403', 'tracker-refused'],
    ['Authentication required, not authenticated', 'tracker-refused'],
    ['Invalid API key', 'tracker-refused'],
    ['403 rate limit exceeded', 'other'],
    ['fetch failed', 'other'],
  ])('another tracker: "%s" is %s', (reason, kind) => {
    expect(trackerProblemKind(reason)).toBe(kind);
  });
});
