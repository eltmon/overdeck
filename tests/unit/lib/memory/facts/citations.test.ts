import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  citationProblem,
  fingerprintLines,
  formatCitation,
  MAX_CITATION_LENGTH,
  parseCitation,
  type Citation,
} from '../../../../../src/lib/memory/facts/citations.js';

const SHA = '89643b3cebd0123456789abcdef0123456789abc';
const FINGERPRINT = '0123456789abcdef';

describe('parseCitation and formatCitation', () => {
  const stored: Array<[string, Citation]> = [
    [`repo:src/x.ts@${SHA}#L183-L186~${FINGERPRINT}`, { kind: 'file', path: 'src/x.ts', sha: SHA, start: 183, end: 186, fingerprint: FINGERPRINT }],
    [`repo:src/x.ts@${SHA}#L183~${FINGERPRINT}`, { kind: 'file', path: 'src/x.ts', sha: SHA, start: 183, end: 183, fingerprint: FINGERPRINT }],
    [`repo:src/x.ts@${SHA}#L5-L6`, { kind: 'file', path: 'src/x.ts', sha: SHA, start: 5, end: 6 }],
    [`repo:src/x.ts@${SHA}`, { kind: 'file', path: 'src/x.ts', sha: SHA }],
    [`repo:docs/my%20notes%23100%25.md@${SHA}`, { kind: 'file', path: 'docs/my notes#100%.md', sha: SHA }],
    [`repo:packages/@scope/a:b@2.ts@${SHA}#L1`, { kind: 'file', path: 'packages/@scope/a:b@2.ts', sha: SHA, start: 1, end: 1 }],
    ['issue:PAN-7923', { kind: 'issue', id: 'PAN-7923' }],
    ['issue:US100', { kind: 'issue', id: 'US100' }],
    ['pr:github.com/eltmon/overdeck#7940', { kind: 'pr', host: 'github.com', repository: 'eltmon/overdeck', number: 7940 }],
    ['pr:gitlab.example.com/group/sub/repo#4', { kind: 'pr', host: 'gitlab.example.com', repository: 'group/sub/repo', number: 4 }],
    [`commit:github.com/eltmon/overdeck@${SHA}`, { kind: 'commit', repo: 'github.com/eltmon/overdeck', sha: SHA }],
    [`commit:${SHA}`, { kind: 'commit', repo: null, sha: SHA }],
    ['https://example.com/a?page=2#token', { kind: 'url', url: 'https://example.com/a?page=2#token' }],
    ['conversation:conv-1#msg_42', { kind: 'conversation', name: 'conv-1', messageId: 'msg_42' }],
    ['conversation:conv-1', { kind: 'conversation', name: 'conv-1' }],
  ];

  it.each(stored)('round-trips %s', (text, citation) => {
    expect(citationProblem(text)).toBeNull();
    expect(parseCitation(text)).toEqual(citation);
    expect(formatCitation(citation)).toBe(text);
  });

  it.each([
    'repo:src/x.ts',
    'repo:src/x.ts@HEAD#L1',
    `repo:src/x.ts@${SHA}#L0`,
    `repo:src/x.ts@${SHA}#L9-L3`,
    'pr:7940',
    'commit:abc1234',
    'ticket:42',
  ])('keeps %s but does not read it', (text) => {
    expect(citationProblem(text)).toBeNull();
    expect(parseCitation(text)).toBeNull();
  });
});

describe('citationProblem', () => {
  // Joined at runtime: a whole token in the source would trip push protection.
  const token = ['ghp', 'a'.repeat(36)].join('_');

  it.each([
    ['no kind', 'src/x.ts', /needs a kind/],
    ['a sentence', 'conversation:abc he said so', /spaces/],
    ['a control character', 'issue:PAN-1\u0007', /control/],
    ['an absolute path', '/home/alice/x.ts', /needs a kind/],
    ['an absolute path behind a kind', `repo:/etc/passwd@${SHA}`, /local path/],
    ['an absolute path behind an unknown kind', 'note:/etc/passwd', /local path/],
    ['a home path', 'repo:~/x.ts', /local path/],
    ['a path with ..', `repo:src/../../x.ts@${SHA}`, /not inside/],
    ['an encoded ..', `repo:%2e%2e/x.ts@${SHA}`, /not inside/],
    ['a Windows path', `repo:C:/Users/alice/x.ts@${SHA}`, /not inside/],
    ['a broken percent sign', `repo:src/100%.md@${SHA}`, /percent/],
    ['http', 'http://example.com/', /https/],
    ['file', 'file:x', /https/],
    ['https without slashes', 'https:localhost/x', /https:\/\//],
    ['an unreadable address', 'https://', /not valid/],
    ['a user name', 'https://alice@example.com/', /user name/],
    ['a password', 'https://alice:pw@example.com/', /user name/],
    ['localhost', 'https://localhost:3011/x', /this computer/],
    ['a .localhost name', 'https://overdeck.localhost/x', /this computer/],
    ['a loopback address', 'https://127.0.0.1/x', /this computer/],
    ['a loopback address as a number', 'https://2130706433/x', /this computer/],
    ['an IPv6 loopback address', 'https://[::1]/x', /this computer/],
    ['a token parameter', 'https://example.com/?token=abc', /token/],
    ['a signed address', 'https://example.com/f?X-Amz-Signature=abc', /token/],
    ['a camel-case parameter', 'https://example.com/?accessToken=abc', /token/],
    ['a key id', 'https://example.com/?AWSAccessKeyId=abc', /token/],
    ['a fragment parameter', 'https://example.com/#access_token=abc', /token/],
    ['a fragment route parameter', 'https://example.com/#/page?api-key=abc', /token/],
    ['a token in the path', `https://example.com/${token}`, /secret-like/],
    ['too many characters', `https://example.com/${'a'.repeat(MAX_CITATION_LENGTH)}`, /500 characters/],
  ])('refuses %s', (_name, text, reason) => {
    expect(citationProblem(text)).toMatch(reason);
    expect(parseCitation(text)).toBeNull();
  });

  it('never repeats the refused text', () => {
    expect(citationProblem(`https://example.com/${token}`)).not.toContain(token);
  });

  it.each([
    'https://example.com/monkey?author=bob&keyboard=us',
    'https://docs.example.com/auth#token',
    'https://127.example.com/',
  ])('accepts %s', (text) => {
    expect(citationProblem(text)).toBeNull();
  });
});

describe('fingerprintLines', () => {
  it('is the first 16 hex digits of the sha256 over the lines, without CR, joined by LF', () => {
    const expected = createHash('sha256').update('a\nb').digest('hex').slice(0, 16);
    expect(fingerprintLines(['a', 'b'])).toBe(expected);
    expect(fingerprintLines(['a\r', 'b\r'])).toBe(expected);
    expect(fingerprintLines(['a ', 'b'])).not.toBe(expected);
  });
});
