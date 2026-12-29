import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { identity } = vi.hoisted(() => ({ identity: vi.fn() }));
vi.mock('../../../../../src/lib/code-links.js', () => ({ readRepoIdentity: identity }));
vi.mock('../../../../../src/lib/projects.js', () => ({ findProjectByPath: () => null }));

import { citationLink, citationView, newCitationReads } from '../../../../../src/lib/memory/facts/citation-links.js';
import { fingerprintLines } from '../../../../../src/lib/memory/facts/citations.js';

const SHA = '89643b3cebd0123456789abcdef0123456789abc';

describe('citationLink', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cite-links-')));
    mkdirSync(join(root, '.git'));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'a b.ts'), 'one\ntwo\n');
    identity.mockReset().mockResolvedValue({ top: root, repo: 'github.com/acme/app' });
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('links cited lines to the cited commit, without the fingerprint', async () => {
    const ref = `repo:src/a%20b.ts@${SHA}#L1-L2~${fingerprintLines(['one', 'two'])}`;
    expect(await citationLink(root, ref)).toEqual({
      ref, label: 'src/a b.ts:1-2 at 89643b3', url: `https://github.com/acme/app/blob/${SHA}/src/a%20b.ts#L1-L2`, path: null,
    });
    expect(await citationLink(root, `repo:src/a%20b.ts@${SHA}#L2`)).toMatchObject({ label: 'src/a b.ts:2 at 89643b3', url: expect.stringMatching(/#L2$/) });
    expect(await citationLink(root, `repo:src/a%20b.ts@${SHA}`)).toMatchObject({ label: 'src/a b.ts at 89643b3', url: expect.stringMatching(/a%20b\.ts$/) });
  });

  it('uses the line form of GitLab, and the repository in a member folder', async () => {
    mkdirSync(join(root, 'api', '.git'), { recursive: true });
    identity.mockResolvedValue({ top: join(root, 'api'), repo: 'gitlab.com/acme/group/api' });
    // The folder of the file is gone too, so the nearest one that exists names the repository.
    expect(await citationLink(root, `repo:api/src/x.ts@${SHA}#L1-L2`)).toMatchObject({
      url: `https://gitlab.com/acme/group/api/-/blob/${SHA}/src/x.ts#L1-2`,
    });
    expect(identity).toHaveBeenCalledWith(join(root, 'api'));
  });

  it('has no address without an origin, without a checkout, or outside of it', async () => {
    const ref = `repo:src/a%20b.ts@${SHA}#L1`;
    expect(await citationLink(null, ref)).toMatchObject({ label: 'src/a b.ts:1 at 89643b3', url: null, path: null });
    rmSync(join(root, '.git'), { recursive: true });
    expect(await citationLink(root, `repo:api/x.ts@${SHA}`)).toMatchObject({ url: null }); // not cloned here
    expect(identity).not.toHaveBeenCalled();
    identity.mockResolvedValue(null);
    expect(await citationLink(root, ref)).toMatchObject({ url: null, path: null });
  });

  it('gives the address of the repository on another host, which has no line form', async () => {
    identity.mockResolvedValue({ top: root, repo: 'git.example.com/acme/app' });
    expect(await citationLink(root, `repo:src/a%20b.ts@${SHA}#L1`)).toMatchObject({ url: 'https://git.example.com/acme/app' });
  });

  it.each([
    ['issue:PAN-1', 'PAN-1', null, '/issues/PAN-1'],
    ['pr:github.com/acme/app#4', 'acme/app#4', 'https://github.com/acme/app/pull/4', null],
    ['pr:gitlab.com/acme/group/app#4', 'acme/group/app#4', 'https://gitlab.com/acme/group/app/-/merge_requests/4', null],
    [`commit:github.com/acme/app@${SHA}`, 'commit 89643b3', `https://github.com/acme/app/commit/${SHA}`, null],
    [`commit:gitlab.com/acme/app@${SHA}`, 'commit 89643b3', `https://gitlab.com/acme/app/-/commit/${SHA}`, null],
    [`commit:${SHA}`, 'commit 89643b3', null, null],
    ['https://example.com/a', 'https://example.com/a', 'https://example.com/a', null],
    ['conversation:20261229-1', 'conversation 20261229-1', null, '/conv/20261229-1'],
    ['conversation:20261229-1#abc', 'conversation 20261229-1, message abc', null, '/conv/20261229-1'],
    ['ticket:42', 'ticket:42', null, null],
  ])('%s', async (ref, label, url, path) => {
    expect(await citationLink(root, ref)).toEqual({ ref, label, url, path });
  });

  it('citationView adds the evidence state and reads each repository once', async () => {
    const reads = newCitationReads();
    const cite = (line: number, text: string) => citationView(root, `repo:src/a%20b.ts@${SHA}#L${line}~${fingerprintLines([text])}`, reads);
    expect((await Promise.all([cite(1, 'one'), cite(2, 'other')])).map(({ state }) => state)).toEqual(['same', 'changed']);
    expect(identity).toHaveBeenCalledTimes(1);
    expect(await citationView(root, 'issue:PAN-1', reads)).toMatchObject({ state: 'unknown' });
  });
});
