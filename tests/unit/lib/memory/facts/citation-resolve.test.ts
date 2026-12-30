import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resolveCitation,
  resolveCitations,
  type CitationContext,
  type CitationLookups,
} from '../../../../../src/lib/memory/facts/citation-resolve.js';
import { fingerprintLines } from '../../../../../src/lib/memory/facts/citations.js';
import { IssueNotFoundError } from '../../../../../src/lib/tracker/interface.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', OVERDECK_PAN_GIT_OP: '1',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    },
  }).trim();
}

describe('resolveCitation', () => {
  let tmpRoot: string;
  let repo: string;
  let sha: string;
  let lookups: { [K in keyof CitationLookups]: ReturnType<typeof vi.fn> };
  let ctx: CitationContext;

  beforeEach(() => {
    tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'cite-')));
    repo = join(tmpRoot, 'repo');
    mkdirSync(join(repo, 'src'), { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'remote', 'add', 'origin', 'https://github.com/eltmon/overdeck.git');
    writeFileSync(join(repo, 'src', 'x.ts'), 'one\ntwo\nthree\nfour\nfive\n');
    writeFileSync(join(repo, 'src', 'my notes#1.md'), 'note\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'first');
    sha = git(repo, 'rev-parse', 'HEAD');
    lookups = {
      hasProjectForIssue: vi.fn().mockResolvedValue(true),
      readIssue: vi.fn().mockResolvedValue('open'),
      readPullRequest: vi.fn().mockResolvedValue({}),
      hasConversation: vi.fn().mockResolvedValue(true),
      readMessageIds: vi.fn().mockResolvedValue(new Set(['m1'])),
    };
    ctx = { cwd: repo, checkoutRoot: repo, scope: 'project', lookups: lookups as unknown as CitationLookups };
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const reason = async (input: string, over: Partial<CitationContext> = {}) => {
    const result = await resolveCitation(input, { ...ctx, ...over });
    return result.ok ? `accepted: ${result.citation}` : result.reason;
  };
  const citation = async (input: string, over: Partial<CitationContext> = {}) => {
    const result = await resolveCitation(input, { ...ctx, ...over });
    if (!result.ok) throw new Error(result.reason);
    return result.citation;
  };

  describe('files', () => {
    it('completes a short path with the HEAD commit and the fingerprint', async () => {
      const lines = `repo:src/x.ts@${sha}#L2-L4~${fingerprintLines(['two', 'three', 'four'])}`;
      expect(await citation('src/x.ts:2-4')).toBe(lines);
      expect(await citation('x.ts:2-4', { cwd: join(repo, 'src') })).toBe(lines);
      expect(await citation(join(repo, 'src', 'x.ts:2-4'))).toBe(lines);
      expect(await citation('src/x.ts:2')).toBe(`repo:src/x.ts@${sha}#L2~${fingerprintLines(['two'])}`);
      expect(await citation('src/x.ts')).toBe(`repo:src/x.ts@${sha}`);
      expect(await citation('src/my notes#1.md:1')).toBe(`repo:src/my%20notes%231.md@${sha}#L1~${fingerprintLines(['note'])}`);
    });

    it('resolves a short path against the checkout root when the command runs in another project', async () => {
      expect(await citation('src/x.ts', { cwd: tmpRoot })).toBe(`repo:src/x.ts@${sha}`);
    });

    it('the full form reads the lines from the commit it names and computes the fingerprint itself', async () => {
      writeFileSync(join(repo, 'src', 'x.ts'), 'ONE\nTWO\n');
      git(repo, 'commit', '-qam', 'second');
      const expected = `repo:src/x.ts@${sha}#L2~${fingerprintLines(['two'])}`;
      expect(await citation(`repo:src/x.ts@${sha.slice(0, 7)}#L2`)).toBe(expected);
      expect(await citation(`repo:src/x.ts@${sha}#L2~0000000000000000`, { cwd: join(repo, 'src') })).toBe(expected);
    });

    it('finds the repository of a member folder of a polyrepo project', async () => {
      expect(await citation('repo/src/x.ts:1', { cwd: tmpRoot, checkoutRoot: tmpRoot }))
        .toBe(`repo:repo/src/x.ts@${sha}#L1~${fingerprintLines(['one'])}`);
    });

    it('accepts a checkout with CRLF line ends', async () => {
      writeFileSync(join(repo, 'src', 'x.ts'), 'one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n');
      expect(await citation('src/x.ts:2')).toBe(`repo:src/x.ts@${sha}#L2~${fingerprintLines(['two'])}`);
    });

    it('refuses what does not exist, with the reason', async () => {
      const short = sha.slice(0, 7);
      expect(await reason('src/none.ts')).toBe('no file src/none.ts in this checkout');
      expect(await reason('src')).toBe('no file src in this checkout');
      expect(await reason('src/x.ts:183')).toBe('src/x.ts has 5 lines; line 183 does not exist');
      expect(await reason('src/x.ts:4-9')).toBe('src/x.ts has 5 lines; line 6 does not exist');
      expect(await reason('src/x.ts:0')).toBe('src/x.ts has 5 lines; line 0 does not exist');
      expect(await reason('src/x.ts:1-101')).toBe('a citation can have at most 100 lines');
      expect(await reason('repo:src/x.ts@abc1234#L1')).toBe('commit abc1234 is not in this repository');
      writeFileSync(join(repo, 'src', 'new.ts'), 'new\n');
      expect(await reason('src/new.ts:1')).toBe(`src/new.ts is not in commit ${short}`);
    });

    it('refuses cited lines that are not committed, and accepts other uncommitted lines', async () => {
      writeFileSync(join(repo, 'src', 'x.ts'), 'one\nTWO\nthree\nfour\nfive\n');
      const short = sha.slice(0, 7);
      expect(await reason('src/x.ts:1-3')).toBe(`src/x.ts lines 1-3 differ from commit ${short}; commit the file first, then cite it`);
      expect(await reason('src/x.ts:2')).toBe(`src/x.ts line 2 differs from commit ${short}; commit the file first, then cite it`);
      expect(await citation('src/x.ts:3')).toContain('#L3~');
    });

    it('refuses a file outside of the project without looking at it', async () => {
      const outside = 'is outside of this project; cite an https address instead';
      expect(await reason('/etc/hostname')).toBe(`/etc/hostname ${outside}`);
      expect(await reason('../none.ts')).toBe(`../none.ts ${outside}`);
      expect(await reason(`repo:../x.ts@${sha}`)).toBe(`../x.ts ${outside}`);
    });

    it('a link that leads outside reads like a missing file', async () => {
      writeFileSync(join(tmpRoot, 'secret.txt'), 'secret\n');
      symlinkSync(join(tmpRoot, 'secret.txt'), join(repo, 'link.txt'));
      symlinkSync(tmpRoot, join(repo, 'up'));
      expect(await reason('link.txt:1')).toBe('no file link.txt in this checkout');
      expect(await reason('up/secret.txt:1')).toBe('no file up/secret.txt in this checkout');
    });

    it('refuses a file in the operator and machine stores', async () => {
      for (const scope of ['user', 'machine'] as const) {
        expect(await reason('src/x.ts:1', { scope, checkoutRoot: null }))
          .toBe('a file can be cited only in a project fact; cite its https address instead');
      }
    });

    it('says so when nothing is committed yet', async () => {
      const empty = join(tmpRoot, 'empty');
      mkdirSync(empty);
      git(empty, 'init', '-q');
      writeFileSync(join(empty, 'a.ts'), 'a\n');
      expect(await reason('a.ts', { cwd: empty, checkoutRoot: empty })).toBe('a.ts is in no commit; commit the file first, then cite it');
    });
  });

  describe('issues and pull requests', () => {
    it('stores what the tracker and GitHub know', async () => {
      expect(await citation('issue:pan-7923')).toBe('issue:PAN-7923');
      const stored = 'pr:github.com/eltmon/overdeck#7940';
      for (const input of ['pr:7940', 'pr:eltmon/overdeck#7940', 'pr:https://github.com/eltmon/overdeck/pull/7940/files', stored]) {
        expect(await citation(input)).toBe(stored);
      }
      expect(lookups.readPullRequest).toHaveBeenLastCalledWith({ host: 'github.com', repository: 'eltmon/overdeck', number: 7940, forge: 'github' });
    });

    it('refuses what does not exist', async () => {
      lookups.readIssue.mockRejectedValue(new Error('wrapped', { cause: new IssueNotFoundError({ id: 'PAN-99999999', tracker: 'github' }) }));
      expect(await reason('issue:PAN-99999999')).toBe('issue PAN-99999999 does not exist');
      lookups.readIssue.mockRejectedValue(new Error('GitHub API GET /repos/a/b/issues/1 failed: 404 {"message":"Not Found"}'));
      expect(await reason('issue:PAN-1')).toBe('issue PAN-1 does not exist');
      lookups.hasProjectForIssue.mockResolvedValue(false);
      expect(await reason('issue:ABC-1')).toBe('no project here has issues named ABC-1');
      lookups.readPullRequest.mockRejectedValue(
        Object.assign(new Error('Command failed: gh pr view'), { stderr: 'GraphQL: Could not resolve to a PullRequest with the number of 99999999.' }),
      );
      expect(await reason('pr:99999999')).toBe('pull request #99999999 does not exist in eltmon/overdeck');
    });

    it('no answer becomes a warning', async () => {
      lookups.readIssue.mockRejectedValue(new Error('connect ETIMEDOUT\nmore'));
      expect(await resolveCitation('issue:PAN-1', ctx)).toEqual({
        ok: true, citation: 'issue:PAN-1', warning: 'Not checked: issue:PAN-1 (connect ETIMEDOUT); saved as given.',
      });
      lookups.readPullRequest.mockRejectedValue(new Error('gh auth login'));
      expect(await resolveCitation('pr:7940', ctx)).toEqual({
        ok: true,
        citation: 'pr:github.com/eltmon/overdeck#7940',
        warning: 'Not checked: pr:github.com/eltmon/overdeck#7940 (gh auth login); saved as given.',
      });
    });

    it('asks no GitLab and no host that only the reference names', async () => {
      const gitlab = await resolveCitation('pr:https://gitlab.com/group/sub/repo/-/merge_requests/4', ctx);
      expect(gitlab).toMatchObject({ ok: true, citation: 'pr:gitlab.com/group/sub/repo#4', warning: expect.stringContaining('Not checked:') });
      const other = await resolveCitation('pr:https://internal.example/a/b/pull/1', ctx);
      expect(other).toMatchObject({ ok: true, citation: 'pr:internal.example/a/b#1', warning: expect.stringContaining('Not checked:') });
      expect(lookups.readPullRequest).not.toHaveBeenCalled();
    });
  });

  it('completes a commit and names its repository only with a linkable origin', async () => {
    const full = `commit:github.com/eltmon/overdeck@${sha}`;
    expect(await citation(`commit:${sha.slice(0, 8)}`)).toBe(full);
    expect(await citation(full)).toBe(full);
    expect(await reason('commit:abc1234')).toBe('commit abc1234 is not in this repository');
    expect(await reason(`commit:github.com/other/repo@${sha}`)).toBe(`commit ${sha.slice(0, 7)} is not in this repository`);
    git(repo, 'remote', 'remove', 'origin');
    expect(await citation(`commit:${sha.slice(0, 8)}`)).toBe(`commit:${sha}`);
  });

  it('checks a conversation and its message', async () => {
    expect(await citation('conversation:conv-1')).toBe('conversation:conv-1');
    expect(await citation('conversation:conv-1#m1')).toBe('conversation:conv-1#m1');
    expect(await reason('conversation:conv-1#m2')).toBe('no message "m2" in conversation "conv-1"');
    lookups.readMessageIds.mockResolvedValue(null);
    expect(await resolveCitation('conversation:conv-1#m2', ctx)).toMatchObject({ ok: true, warning: expect.stringContaining('transcript') });
    lookups.hasConversation.mockResolvedValue(false);
    expect(await reason('conversation:x')).toBe('no conversation "x"');
  });

  it('checks only the form of an address', async () => {
    expect(await citation('https://example.com/a,b?page=2')).toBe('https://example.com/a,b?page=2');
    expect(await reason('https://localhost:3011/')).toBe('the address works only on this computer');
  });

  it.each(['ticket:42x', 'http://example.com/', 'repo:src/x.ts', 'repo:src/x.ts@HEAD#L1', 'commit:HEAD', 'commit:--all', 'pr:x', 'issue:', 'conversation:a b', 'src/x.ts:4-2'])(
    'cannot read %s',
    async (input) => {
      expect(await reason(input)).toBe(`cannot read the reference "${input}"; use a path, issue:, pr:, commit:, conversation: or https://`);
    },
  );

  it('resolveCitations keeps the order, drops duplicates and stops at the first refusal', async () => {
    expect(await resolveCitations(['issue:PAN-2', 'issue:PAN-1', 'issue:pan-2'], ctx))
      .toEqual({ ok: true, citations: ['issue:PAN-2', 'issue:PAN-1'], warnings: [] });
    expect(await resolveCitations(['issue:PAN-2', 'none.ts', 'other.ts'], ctx)).toEqual({ ok: false, reason: 'no file none.ts in this checkout' });
    expect(await resolveCitations(Array.from({ length: 11 }, (_, index) => `issue:PAN-${index}`), ctx))
      .toEqual({ ok: false, reason: 'a fact can have at most 10 citations' });
  });
});
