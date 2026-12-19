/**
 * Verdict posting on a single-account install (PAN-3917 follow-up).
 *
 * GitHub refuses `gh pr review` on your own pull request, so these cover the
 * two ways out: author the review as the GitHub App, and — when the forge
 * still refuses — post the verdict as a marker comment.
 */
import { describe, it, expect, vi } from 'vitest';

const meteredGh = vi.hoisted(() => vi.fn<(args: string[], options: Record<string, any>) => Promise<{ stdout: string }>>());
// PAN-6698: the default gh runner goes through the metered door.
vi.mock('../../github-quota/run-gh.js', () => ({ runGh: meteredGh }));

import { emptyPrFacts, type PrFacts } from '../pr-facts.js';
import { postReviewVerdict, type PostReviewVerdictDeps } from '../pr-review-verdict.js';

function ghFacts(overrides: Partial<PrFacts> = {}): PrFacts {
  return {
    ...emptyPrFacts('PAN-1'),
    forge: 'github',
    exists: true,
    open: true,
    url: 'https://github.com/eltmon/overdeck/pull/3933',
    number: 3933,
    ...overrides,
  };
}

function selfReviewError(): Error {
  const err = new Error('Command failed: gh pr review 3933');
  (err as Error & { stderr?: string }).stderr =
    'GraphQL: Can not request changes on your own pull request (addPullRequestReview)';
  return err;
}

const baseDeps = (overrides: Partial<PostReviewVerdictDeps> = {}): PostReviewVerdictDeps => ({
  isAppConfigured: () => false,
  ...overrides,
});

describe('postReviewVerdict — GitHub App identity', () => {
  it('passes the installation token as GH_TOKEN when the app is configured', async () => {
    const runGh = vi.fn(async () => {});
    const result = await postReviewVerdict(
      { issueId: 'PAN-1', verdict: 'approve', body: 'looks good', facts: ghFacts() },
      { runGh, isAppConfigured: () => true, getAppToken: async () => 'ghs_installation' },
    );

    expect(result).toMatchObject({ posted: true, via: 'review', verdict: 'approve' });
    expect(runGh).toHaveBeenCalledTimes(1);
    const [args, options] = runGh.mock.calls[0] as unknown as [string[], { env?: NodeJS.ProcessEnv }];
    expect(args).toContain('--approve');
    expect(options?.env?.GH_TOKEN).toBe('ghs_installation');
  });

  it('posts through the metered door by default, as the App, with the 60 s timeout (PAN-6698)', async () => {
    meteredGh.mockResolvedValue({ stdout: '' });
    const result = await postReviewVerdict(
      { issueId: 'PAN-1', verdict: 'approve', body: 'looks good', facts: ghFacts() },
      { isAppConfigured: () => true, getAppToken: async () => 'ghs_installation' },
    );

    expect(result).toMatchObject({ posted: true, via: 'review', verdict: 'approve' });
    expect(meteredGh).toHaveBeenCalledTimes(1);
    const [args, options] = meteredGh.mock.calls[0]!;
    expect(args).toEqual(['pr', 'review', '3933', '--repo', 'eltmon/overdeck', '--approve', '--body', 'looks good']);
    expect(options).toMatchObject({ caller: 'review', timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
    expect(options.env.GH_TOKEN).toBe('ghs_installation');
  });

  it('falls through to the plain gh identity when the token cannot be minted', async () => {
    const runGh = vi.fn(async () => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await postReviewVerdict(
      { issueId: 'PAN-1', verdict: 'approve', body: 'ok', facts: ghFacts() },
      {
        runGh,
        isAppConfigured: () => true,
        getAppToken: async () => { throw new Error('GitHub App not configured'); },
      },
    );
    warn.mockRestore();

    expect(result).toMatchObject({ posted: true, via: 'review' });
    const [, options] = runGh.mock.calls[0] as unknown as [string[], { env?: NodeJS.ProcessEnv } | undefined];
    expect(options?.env).toBeUndefined();
  });

  it('mints for the PR\'s own repository (PAN-5153)', async () => {
    const runGh = vi.fn(async () => {});
    const getAppToken = vi.fn(async (_owner: string, _repo: string) => 'acme-token');
    await postReviewVerdict(
      { issueId: 'PAN-1', verdict: 'approve', body: 'ok', facts: ghFacts({ url: 'https://github.com/acme/web/pull/7', number: 7 }) },
      { runGh, isAppConfigured: () => true, getAppToken },
    );

    expect(getAppToken).toHaveBeenCalledWith('acme', 'web');
    const [args, options] = runGh.mock.calls[0] as unknown as [string[], { env?: NodeJS.ProcessEnv }];
    expect(args).toEqual(expect.arrayContaining(['--repo', 'acme/web']));
    expect(options?.env?.GH_TOKEN).toBe('acme-token');
  });

  it('posts as the gh user where the App is not installed (PAN-5153)', async () => {
    const runGh = vi.fn(async () => {});
    const result = await postReviewVerdict(
      { issueId: 'PAN-1', verdict: 'approve', body: 'ok', facts: ghFacts() },
      { runGh, isAppConfigured: () => true, getAppToken: async () => null },
    );

    expect(result).toMatchObject({ posted: true, via: 'review' });
    const [, options] = runGh.mock.calls[0] as unknown as [string[], { env?: NodeJS.ProcessEnv } | undefined];
    expect(options?.env?.GH_TOKEN).toBeUndefined();
  });

  it('sends no env when the app is not configured', async () => {
    const runGh = vi.fn(async () => {});
    await postReviewVerdict(
      { issueId: 'PAN-1', verdict: 'request-changes', body: 'nope', facts: ghFacts() },
      baseDeps({ runGh }),
    );
    const [, options] = runGh.mock.calls[0] as unknown as [string[], { env?: NodeJS.ProcessEnv } | undefined];
    expect(options?.env).toBeUndefined();
  });
});

describe('postReviewVerdict — self-review refusal fallback', () => {
  it('posts a CHANGES_REQUESTED marker comment when the forge refuses a self-review', async () => {
    const runGh = vi.fn(async (args: string[]) => {
      if (args[1] === 'review') throw selfReviewError();
    });

    const result = await postReviewVerdict(
      { issueId: 'PAN-1', verdict: 'request-changes', body: 'two findings', facts: ghFacts() },
      baseDeps({ runGh }),
    );

    expect(result).toEqual({
      posted: true,
      forge: 'github',
      url: 'https://github.com/eltmon/overdeck/pull/3933',
      verdict: 'request-changes',
      via: 'comment',
    });
    expect(runGh).toHaveBeenCalledTimes(2);
    const [args] = runGh.mock.calls[1] as unknown as [string[]];
    expect(args.slice(0, 2)).toEqual(['pr', 'comment']);
    const body = args[args.indexOf('--body') + 1];
    expect(body.startsWith('<!-- overdeck-verdict: CHANGES_REQUESTED -->')).toBe(true);
    expect(body).toContain('two findings');
  });

  it('posts an APPROVED marker comment for an approval', async () => {
    const runGh = vi.fn(async (args: string[]) => {
      if (args[1] === 'review') throw selfReviewError();
    });
    const result = await postReviewVerdict(
      { issueId: 'PAN-1', verdict: 'approve', body: 'ship it', facts: ghFacts() },
      baseDeps({ runGh }),
    );
    expect(result).toMatchObject({ posted: true, via: 'comment' });
    const [args] = runGh.mock.calls[1] as unknown as [string[]];
    expect(args[args.indexOf('--body') + 1]).toContain('<!-- overdeck-verdict: APPROVED -->');
  });

  it('#3853: names the head in the marker when the head is the reviewed commit', async () => {
    const runGh = vi.fn(async (args: string[]) => {
      if (args[1] === 'review') throw selfReviewError();
    });
    await postReviewVerdict(
      {
        issueId: 'PAN-1', verdict: 'approve', body: 'ship it',
        facts: ghFacts({ headSha: 'CCC97C773F0B1BF70450E9CE0BA4A09CDEB25A54' }),
        reviewedHead: 'ccc97c77',
      },
      baseDeps({ runGh }),
    );
    const [args] = runGh.mock.calls[1] as unknown as [string[]];
    expect(args[args.indexOf('--body') + 1].startsWith(
      '<!-- overdeck-verdict: APPROVED sha=ccc97c773f0b1bf70450e9ce0ba4a09cdeb25a54 -->',
    )).toBe(true);
  });

  // #3853: the review ran on H1 and the head moved to H2 before the verdict
  // was posted. Naming H2 would "prove" an approval of code nobody reviewed,
  // and the next cycle's real blocker on H2 would be refused.
  it('#3853: writes no sha= when the head moved during the review', async () => {
    const runGh = vi.fn(async (args: string[]) => {
      if (args[1] === 'review') throw selfReviewError();
    });
    await postReviewVerdict(
      {
        issueId: 'PAN-1', verdict: 'approve', body: 'ship it',
        facts: ghFacts({ headSha: 'bbbbbbbb00000000000000000000000000000000' }),
        reviewedHead: 'aaaaaaaa',
      },
      baseDeps({ runGh }),
    );
    const [args] = runGh.mock.calls[1] as unknown as [string[]];
    const body = args[args.indexOf('--body') + 1];
    expect(body.startsWith('<!-- overdeck-verdict: APPROVED -->')).toBe(true);
    expect(body).not.toContain('sha=');
  });

  it('#3853: writes no sha= when the reviewed commit is unknown', async () => {
    const runGh = vi.fn(async (args: string[]) => {
      if (args[1] === 'review') throw selfReviewError();
    });
    await postReviewVerdict(
      { issueId: 'PAN-1', verdict: 'approve', body: 'ship it', facts: ghFacts({ headSha: 'bbbbbbbb00000000000000000000000000000000' }) },
      baseDeps({ runGh }),
    );
    const [args] = runGh.mock.calls[1] as unknown as [string[]];
    expect(args[args.indexOf('--body') + 1]).not.toContain('sha=');
  });

  it('does not fall back for any other gh error', async () => {
    const runGh = vi.fn(async () => { throw new Error('HTTP 502 from api.github.com'); });
    const result = await postReviewVerdict(
      { issueId: 'PAN-1', verdict: 'approve', body: 'ok', facts: ghFacts() },
      baseDeps({ runGh }),
    );
    expect(result).toMatchObject({ posted: false });
    expect(runGh).toHaveBeenCalledTimes(1);
  });

  it('reports not posted when the fallback comment also fails', async () => {
    const runGh = vi.fn(async (args: string[]) => {
      if (args[1] === 'review') throw selfReviewError();
      throw new Error('comment rejected');
    });
    const result = await postReviewVerdict(
      { issueId: 'PAN-1', verdict: 'approve', body: 'ok', facts: ghFacts() },
      baseDeps({ runGh }),
    );
    expect(result.posted).toBe(false);
    expect((result as { reason: string }).reason).toContain('fallback comment failed');
  });
});

describe('postReviewVerdict — a read error on the PR facts (PAN-6710)', () => {
  it('still posts when the only error is an unknown earlier verdict marker', async () => {
    const runGh = vi.fn(async () => undefined);
    const result = await postReviewVerdict({
      issueId: 'PAN-1', verdict: 'approve', body: 'ok',
      facts: ghFacts({ error: 'could not verify who posted a verdict marker', verdictUnknown: true }),
    }, baseDeps({ runGh }));
    expect(result.posted).toBe(true);
    expect(runGh).toHaveBeenCalledTimes(1);
  });

  it('refuses when the PR itself could not be read', async () => {
    const runGh = vi.fn(async () => undefined);
    const result = await postReviewVerdict({
      issueId: 'PAN-1', verdict: 'approve', body: 'ok', facts: ghFacts({ error: 'gh pr view failed' }),
    }, baseDeps({ runGh }));
    expect(result).toEqual({ posted: false, reason: 'gh pr view failed' });
    expect(runGh).not.toHaveBeenCalled();
  });
});

describe('postReviewVerdict — pinned head (PAN-4801)', () => {
  const head = 'b'.repeat(40);

  it('approves exactly the pinned commit through the reviews API', async () => {
    const runGh = vi.fn(async () => {});
    const result = await postReviewVerdict(
      { issueId: 'PAN-1', verdict: 'approve', body: 'carried', facts: ghFacts({ headSha: head }), reviewedHead: head, pinHead: head },
      baseDeps({ runGh }),
    );

    expect(result).toMatchObject({ posted: true, via: 'review' });
    expect(runGh).toHaveBeenCalledWith([
      'api', '--method', 'POST', 'repos/eltmon/overdeck/pulls/3933/reviews',
      '-f', 'event=APPROVE', '-f', `commit_id=${head}`, '-f', 'body=carried',
    ], {});
  });

  it('refuses without posting when the PR head is not the pinned commit', async () => {
    const runGh = vi.fn(async () => {});
    const result = await postReviewVerdict(
      { issueId: 'PAN-1', verdict: 'approve', body: 'carried', facts: ghFacts({ headSha: 'c'.repeat(40) }), pinHead: head },
      baseDeps({ runGh }),
    );

    expect(result).toEqual({ posted: false, reason: `PR head is ${'c'.repeat(12)}, not the pinned head ${head.slice(0, 12)}` });
    expect(runGh).not.toHaveBeenCalled();
  });

  it('falls back to a marker naming the pinned commit on a self-review refusal', async () => {
    const err = new Error('Command failed: gh api');
    (err as Error & { stderr?: string }).stderr = 'Unprocessable Entity: Can not approve your own pull request';
    const runGh = vi.fn(async (args: string[]) => { if (args[0] === 'api') throw err; });
    const result = await postReviewVerdict(
      { issueId: 'PAN-1', verdict: 'approve', body: 'carried', facts: ghFacts({ headSha: head }), reviewedHead: head, pinHead: head },
      baseDeps({ runGh }),
    );

    expect(result).toMatchObject({ posted: true, via: 'comment' });
    expect(runGh).toHaveBeenLastCalledWith(
      ['pr', 'comment', '3933', '--repo', 'eltmon/overdeck', '--body', `<!-- overdeck-verdict: APPROVED sha=${head} -->\n\ncarried`],
      {},
    );
  });
});

describe('postReviewVerdict — GitLab rejection of an approved MR (PAN-5819)', () => {
  const MR = 'https://gitlab.com/eltmon/mind-your-now-frontend/-/merge_requests/112';
  const glFacts = (overrides: Partial<PrFacts> = {}): PrFacts => ({
    ...emptyPrFacts('MIN-1161'),
    forge: 'gitlab',
    exists: true,
    open: true,
    url: MR,
    number: 112,
    ...overrides,
  });
  const note = ['mr', 'note', '112', '-R', 'eltmon/mind-your-now-frontend', '-m', 'blocked'];
  const revoke = ['mr', 'revoke', '112', '-R', 'eltmon/mind-your-now-frontend'];

  it('posts the note and revokes the earlier approval, so the MR reads as rejected', async () => {
    const runGlab = vi.fn(async () => {});
    const result = await postReviewVerdict(
      { issueId: 'MIN-1161', verdict: 'request-changes', body: 'blocked', facts: glFacts({ approved: true }) },
      { runGlab },
    );

    expect(result).toEqual({ posted: true, forge: 'gitlab', url: MR, verdict: 'request-changes' });
    expect(runGlab.mock.calls).toEqual([[note], [revoke]]);
  });

  it('revokes nothing on an MR nobody approved', async () => {
    const runGlab = vi.fn(async () => {});
    await postReviewVerdict(
      { issueId: 'MIN-1161', verdict: 'request-changes', body: 'blocked', facts: glFacts({ approved: false }) },
      { runGlab },
    );

    expect(runGlab.mock.calls).toEqual([[note]]);
  });

  it('keeps the posted verdict when the revoke fails, such as on another approver\'s approval', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const runGlab = vi.fn(async (args: string[]) => {
      if (args[1] === 'revoke') throw new Error('glab: 404 Not Found');
    });
    const result = await postReviewVerdict(
      { issueId: 'MIN-1161', verdict: 'request-changes', body: 'blocked', facts: glFacts({ approved: true }) },
      { runGlab },
    );

    expect(result).toMatchObject({ posted: true, verdict: 'request-changes' });
    expect(vi.mocked(console.warn).mock.calls.map((c) => String(c[0])).join('\n'))
      .toContain(`Could not revoke the approval on ${MR}: glab: 404 Not Found`);
    vi.mocked(console.warn).mockRestore();
  });

  it('approves without revoking anything', async () => {
    const runGlab = vi.fn(async () => {});
    await postReviewVerdict(
      { issueId: 'MIN-1161', verdict: 'approve', body: 'ok', facts: glFacts({ approved: true }) },
      { runGlab },
    );

    expect(runGlab.mock.calls.map((c) => c[0][1])).toEqual(['note', 'approve']);
  });
});
