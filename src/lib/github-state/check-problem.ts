/**
 * PAN-7746: what kind of fault a failed check is, read from the text of the
 * failure, because the pulse keeps only GitHub's message. Pure; asks nothing.
 */
import type { CheckProblemKind } from '@overdeck/contracts';

import { TOO_MANY_OPEN } from './detail-reads.js';

/** 403 is also the status of a rate limit, so this is looked at first. */
const RATE_LIMIT = /rate limit/i;

/** The first row that matches counts. */
const GITHUB_KINDS: ReadonlyArray<[(reason: string) => boolean, CheckProblemKind]> = [
  [(reason) => RATE_LIMIT.test(reason), 'other'],
  [(reason) => /no gh login|\b(HTTP|REST) 401\b|Bad credentials/i.test(reason), 'signed-out'],
  [(reason) => /SAML/.test(reason), 'sso'],
  [(reason) => reason === TOO_MANY_OPEN, 'too-many-pull-requests'],
  // GitHub says the same for a repository that is gone and for one the account may not see.
  [(reason) => /could not resolve to a repository|repository was not found|\b(HTTP|REST) 404\b/i.test(reason), 'not-found'],
  [(reason) => /resource not accessible|\b(HTTP|REST) 403\b/i.test(reason), 'no-access'],
];

/** Kinds that stay until a person changes something. */
const LASTING: ReadonlySet<CheckProblemKind> = new Set(['sso', 'too-many-pull-requests', 'not-found', 'no-access']);

export function gitHubProblemKind(reason: string): CheckProblemKind {
  return GITHUB_KINDS.find(([matches]) => matches(reason))?.[1] ?? 'other';
}

/** For Linear, Jira and Rally, whose 401 must not read as "GitHub is signed out". */
export function trackerProblemKind(reason: string): CheckProblemKind {
  return !RATE_LIMIT.test(reason) && /\b40[13]\b|unauthori|authenticat|forbidden|api key/i.test(reason) ? 'tracker-refused' : 'other';
}

/** Whether asking GitHub about the repository again cannot help until a person changes something. */
export function isLastingFailure(reason: string): boolean {
  return LASTING.has(gitHubProblemKind(reason));
}
