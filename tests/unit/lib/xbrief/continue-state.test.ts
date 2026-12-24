/**
 * PAN-3917 W1: item status and claims live in
 * `<planHome>/.pan/continues/<ISSUE>.xbrief.json`, and `markItemsDone` refuses
 * a completion git cannot corroborate.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ItemNotVerifiable,
  claimItem,
  continueStatePath,
  markItemsDone,
  readContinueState,
  readItemStatuses,
  readItemStatusesAsync,
  setItemStatus,
} from '../../../../src/lib/xbrief/continue-state.js';

const ISSUE = 'PAN-3917';
const ITEM = 'w1-plan-home';
const BRANCH = 'feature/pan-3917';

let root: string;
let planHome: string;
let remote: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/** A commit in the shape WORKER-RULES mandates: `Item:` in its own paragraph. */
function commitWithItemTrailer(cwd: string, itemId: string, file: string): void {
  writeFileSync(join(cwd, file), `${file}\n`, 'utf8');
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-m', `feat(cli): ${file}\n\nItem: ${itemId}\n\nCo-Authored-By: Claude <noreply@anthropic.com>`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'continue-state-'));
  planHome = join(root, 'repo');
  remote = join(root, 'remote.git');
  mkdirSync(planHome, { recursive: true });
  git(root, 'init', '--bare', '-q', remote);
  git(planHome, 'init', '-q', '-b', 'main');
  git(planHome, 'config', 'user.email', 'test@overdeck.local');
  git(planHome, 'config', 'user.name', 'Overdeck Test');
  git(planHome, 'config', 'commit.gpgsign', 'false');
  git(planHome, 'remote', 'add', 'origin', remote);
  writeFileSync(join(planHome, 'README.md'), 'seed\n', 'utf8');
  git(planHome, 'add', '-A');
  git(planHome, 'commit', '-q', '-m', 'chore: seed');
  git(planHome, 'push', '-q', '-u', 'origin', 'main');
  git(planHome, 'switch', '-q', '-c', BRANCH);
  git(planHome, 'push', '-q', '-u', 'origin', BRANCH);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('continue file location', () => {
  it('writes under <planHome>/.pan/continues and nowhere else', () => {
    setItemStatus(planHome, ISSUE, ITEM, 'in_progress');
    const path = continueStatePath(planHome, ISSUE);
    expect(path).toBe(join(planHome, '.pan', 'continues', 'PAN-3917.xbrief.json'));
    expect(existsSync(path)).toBe(true);
    expect(readItemStatuses(planHome, ISSUE)).toEqual({ [ITEM]: 'in_progress' });
  });

  it('reads an absent file as no statuses rather than throwing', async () => {
    expect(readItemStatuses(planHome, 'PAN-0')).toEqual({});
    await expect(readItemStatusesAsync(planHome, 'PAN-0')).resolves.toEqual({});
  });
});

describe('claimItem', () => {
  it('round-trips the claim through the continue file', () => {
    const claim = claimItem(planHome, ISSUE, ITEM, 'agent-7');
    expect(claim.claimedBy).toBe('agent-7');
    expect(claim.status).toBe('in_progress');
    expect(Date.parse(claim.claimedAt!)).not.toBeNaN();

    const reread = readContinueState(planHome, ISSUE)!;
    expect(reread.issueId).toBe(ISSUE);
    expect(reread.items?.[ITEM]).toEqual(claim);
  });

  it('keeps an existing status when re-claiming', () => {
    setItemStatus(planHome, ISSUE, ITEM, 'blocked');
    expect(claimItem(planHome, ISSUE, ITEM, 'agent-9').status).toBe('blocked');
  });
});

describe('markItemsDone', () => {
  const options = { requirePushed: true };

  it('refuses when no commit carries the Item trailer, and writes nothing', async () => {
    commitWithItemTrailer(planHome, 'w2-other-item', 'other.ts');
    git(planHome, 'push', '-q', 'origin', BRANCH);

    await expect(markItemsDone(planHome, ISSUE, [ITEM], options)).rejects.toBeInstanceOf(ItemNotVerifiable);
    expect(existsSync(continueStatePath(planHome, ISSUE))).toBe(false);
  });

  it('does not match a trailer by prefix', async () => {
    commitWithItemTrailer(planHome, `${ITEM}-extra`, 'extra.ts');
    git(planHome, 'push', '-q', 'origin', BRANCH);

    await expect(markItemsDone(planHome, ISSUE, [ITEM], options)).rejects.toThrow(/Item: w1-plan-home/);
  });

  it('refuses while the branch is ahead of its upstream', async () => {
    commitWithItemTrailer(planHome, ITEM, 'work.ts');

    await expect(markItemsDone(planHome, ISSUE, [ITEM], options)).rejects.toThrow(/ahead of its upstream/);
    expect(existsSync(continueStatePath(planHome, ISSUE))).toBe(false);
  });

  it('PAN-6114: asks for no push while only bookkeeping commits are unpushed', async () => {
    commitWithItemTrailer(planHome, ITEM, 'work.ts');
    git(planHome, 'push', '-q', 'origin', BRANCH);
    mkdirSync(join(planHome, '.pan', 'continues'), { recursive: true });
    commitWithItemTrailer(planHome, 'claim', '.pan/continues/PAN-3917.xbrief.json');
    rmSync(join(planHome, '.pan'), { recursive: true });

    expect((await markItemsDone(planHome, ISSUE, [ITEM], options))[ITEM]!.status).toBe('completed');
  });

  it('refuses when the branch has no upstream at all', async () => {
    git(planHome, 'checkout', '-q', '-b', 'cut/w1');
    commitWithItemTrailer(planHome, ITEM, 'work.ts');

    await expect(markItemsDone(planHome, ISSUE, [ITEM], options)).rejects.toThrow(/no upstream/);
  });

  it('PAN-6131: with no upstream configured, checks origin/<branch> (what pan task push updates)', async () => {
    git(planHome, 'checkout', '-q', '-b', 'feature/pan-1');
    commitWithItemTrailer(planHome, ITEM, 'work.ts');
    git(planHome, 'push', '-q', 'origin', 'refs/heads/feature/pan-1:refs/heads/feature/pan-1');
    expect(() => git(planHome, 'rev-parse', '--abbrev-ref', '@{upstream}')).toThrow();

    expect((await markItemsDone(planHome, ISSUE, [ITEM], options))[ITEM]!.status).toBe('completed');

    commitWithItemTrailer(planHome, 'w2-next', 'next.ts');
    await expect(markItemsDone(planHome, ISSUE, ['w2-next'], options)).rejects.toThrow(/ahead of its upstream — push with `pan task push/);
  });

  it('records the item when the trailer is present and the branch is pushed', async () => {
    commitWithItemTrailer(planHome, ITEM, 'work.ts');
    git(planHome, 'push', '-q', 'origin', BRANCH);

    const done = (await markItemsDone(planHome, ISSUE, [ITEM], options))[ITEM];
    expect(done.status).toBe('completed');
    expect(Date.parse(done.doneAt!)).not.toBeNaN();
    expect(readItemStatuses(planHome, ISSUE)).toEqual({ [ITEM]: 'completed' });
  });

  it('preserves an existing claim on the item it completes', async () => {
    claimItem(planHome, ISSUE, ITEM, 'agent-7');
    commitWithItemTrailer(planHome, ITEM, 'work.ts');
    git(planHome, 'push', '-q', 'origin', BRANCH);

    const done = (await markItemsDone(planHome, ISSUE, [ITEM], options))[ITEM];
    expect(done.claimedBy).toBe('agent-7');
  });

  it('skips the push check when requirePushed is false', async () => {
    commitWithItemTrailer(planHome, ITEM, 'work.ts');

    const done = (await markItemsDone(planHome, ISSUE, [ITEM], { requirePushed: false }))[ITEM];
    expect(done.status).toBe('completed');
  });

  it('records an item and its AC sub-items from one commit in one write', async () => {
    writeFileSync(join(planHome, 'work.ts'), 'work.ts\n', 'utf8');
    git(planHome, 'add', '-A');
    git(
      planHome,
      'commit',
      '-m',
      `feat(cli): work.ts\n\nItem: ${ITEM}\n\nItem: ${ITEM}.ac1\n\nItem: ${ITEM}.ac2\n\nCo-Authored-By: Claude <noreply@anthropic.com>`,
    );
    git(planHome, 'push', '-q', 'origin', BRANCH);

    const ids = [ITEM, `${ITEM}.ac1`, `${ITEM}.ac2`];
    const done = await markItemsDone(planHome, ISSUE, ids, options);

    const statuses = readItemStatuses(planHome, ISSUE);
    for (const id of ids) expect(statuses[id]).toBe('completed');
    const doneAts = ids.map((id) => done[id].doneAt);
    expect(doneAts[1]).toBe(doneAts[0]);
    expect(doneAts[2]).toBe(doneAts[0]);
  });

  it('writes nothing and names every id without a trailer', async () => {
    writeFileSync(join(planHome, 'work.ts'), 'work.ts\n', 'utf8');
    git(planHome, 'add', '-A');
    git(
      planHome,
      'commit',
      '-m',
      `feat(cli): work.ts\n\nItem: ${ITEM}\n\nItem: ${ITEM}.ac1\n\nCo-Authored-By: Claude <noreply@anthropic.com>`,
    );
    git(planHome, 'push', '-q', 'origin', BRANCH);

    const ids = [ITEM, `${ITEM}.ac1`, `${ITEM}.ac2`, `${ITEM}.ac3`];
    const error: ItemNotVerifiable = await markItemsDone(planHome, ISSUE, ids, options).then(
      () => {
        throw new Error('expected rejection');
      },
      (caught: unknown) => caught as ItemNotVerifiable,
    );

    expect(error).toBeInstanceOf(ItemNotVerifiable);
    expect(error.failures.map((failure) => failure.itemIds)).toEqual([[`${ITEM}.ac2`], [`${ITEM}.ac3`]]);
    expect(existsSync(continueStatePath(planHome, ISSUE))).toBe(false);
  });

  it('reports an unpushed repository once, naming every id it corroborates', async () => {
    writeFileSync(join(planHome, 'work.ts'), 'work.ts\n', 'utf8');
    git(planHome, 'add', '-A');
    git(
      planHome,
      'commit',
      '-m',
      `feat(cli): work.ts\n\nItem: ${ITEM}\n\nItem: ${ITEM}.ac1\n\nItem: ${ITEM}.ac2\n\nCo-Authored-By: Claude <noreply@anthropic.com>`,
    );

    const ids = [ITEM, `${ITEM}.ac1`, `${ITEM}.ac2`];
    const error: ItemNotVerifiable = await markItemsDone(planHome, ISSUE, ids, options).then(
      () => {
        throw new Error('expected rejection');
      },
      (caught: unknown) => caught as ItemNotVerifiable,
    );

    expect(error.failures).toHaveLength(1);
    expect(error.failures[0]!.itemIds).toEqual(ids);
    expect(error.failures[0]!.reason).toMatch(/ahead of its upstream/);
  });

  it('processes a repeated id once', async () => {
    commitWithItemTrailer(planHome, ITEM, 'work.ts');
    git(planHome, 'push', '-q', 'origin', BRANCH);

    const done = await markItemsDone(planHome, ISSUE, [ITEM, ITEM], options);
    expect(Object.keys(done)).toEqual([ITEM]);
  });
});

describe("markItemsDone counts only the branch's own commits (PAN-6987)", () => {
  const options = { requirePushed: true };

  /** Another issue's commit for `ids` lands on the target branch and is merged into this issue's branch. */
  function landForeignItems(ids: string[], target = 'main'): void {
    git(planHome, 'switch', '-q', target);
    for (const id of ids) commitWithItemTrailer(planHome, id, `foreign-${id}.ts`);
    git(planHome, 'push', '-q', 'origin', target);
    git(planHome, 'switch', '-q', BRANCH);
    git(planHome, 'merge', '-q', '--no-edit', `origin/${target}`);
    git(planHome, 'push', '-q', 'origin', BRANCH);
  }

  it('refuses ids whose trailers exist only on the target branch, and writes nothing', async () => {
    landForeignItems(['docs', 'docs.ac1']);

    const error: ItemNotVerifiable = await markItemsDone(planHome, ISSUE, ['docs', 'docs.ac1'], options).then(
      () => {
        throw new Error('expected rejection');
      },
      (caught: unknown) => caught as ItemNotVerifiable,
    );

    expect(error).toBeInstanceOf(ItemNotVerifiable);
    expect(error.failures.map((failure) => failure.kind)).toEqual(['missing-trailer', 'missing-trailer']);
    expect(error.failures.flatMap((failure) => failure.itemIds)).toEqual(['docs', 'docs.ac1']);
    expect(existsSync(continueStatePath(planHome, ISSUE))).toBe(false);
  });

  it("accepts the branch's own commit for the same id after the target branch was merged in", async () => {
    commitWithItemTrailer(planHome, 'docs', 'docs.ts');
    git(planHome, 'push', '-q', 'origin', BRANCH);
    landForeignItems(['docs']);

    const done = (await markItemsDone(planHome, ISSUE, ['docs'], options))['docs'];
    expect(done.status).toBe('completed');
  });

  it('excludes the configured target branch when it is not main', async () => {
    git(planHome, 'switch', '-q', 'main');
    git(planHome, 'switch', '-q', '-c', 'master');
    git(planHome, 'push', '-q', '-u', 'origin', 'master');
    git(planHome, 'switch', '-q', BRANCH);
    landForeignItems(['docs'], 'master');
    const targetBranchByRoot = new Map([[planHome, 'master']]);

    await expect(markItemsDone(planHome, ISSUE, ['docs'], { ...options, targetBranchByRoot }))
      .rejects.toBeInstanceOf(ItemNotVerifiable);

    commitWithItemTrailer(planHome, 'docs', 'docs-own.ts');
    git(planHome, 'push', '-q', 'origin', BRANCH);
    const done = (await markItemsDone(planHome, ISSUE, ['docs'], { ...options, targetBranchByRoot }))['docs'];
    expect(done.status).toBe('completed');
  });
});

describe('markItemsDone refuses when the target branch ref is missing (PAN-6987)', () => {
  const options = { requirePushed: true };

  it('names the missing target branch ref instead of searching the whole history', async () => {
    commitWithItemTrailer(planHome, 'docs', 'docs.ts');
    git(planHome, 'push', '-q', 'origin', BRANCH);

    const targetBranchByRoot = new Map([[planHome, 'develop']]);
    const error: ItemNotVerifiable = await markItemsDone(
      planHome, ISSUE, ['docs', 'docs.ac1'], { ...options, targetBranchByRoot },
    ).then(
      () => {
        throw new Error('expected rejection');
      },
      (caught: unknown) => caught as ItemNotVerifiable,
    );

    expect(error.failures).toHaveLength(1);
    expect(error.failures[0]!.kind).toBe('no-base');
    expect(error.failures[0]!.itemIds).toEqual(['docs', 'docs.ac1']);
    expect(error.failures[0]!.reason).toContain(`no origin/develop in ${planHome}`);
    expect(error.failures[0]!.reason).toContain('pan sync-main');
    expect(existsSync(continueStatePath(planHome, ISSUE))).toBe(false);
  });
});

describe('markItemsDone across a polyrepo workspace', () => {
  let apiRepo: string;

  /** A second repository of the same workspace, with its own remote. */
  function initRepo(dir: string): void {
    const bare = `${dir}.git`;
    mkdirSync(dir, { recursive: true });
    git(root, 'init', '--bare', '-q', bare);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'test@overdeck.local');
    git(dir, 'config', 'user.name', 'Overdeck Test');
    git(dir, 'config', 'commit.gpgsign', 'false');
    git(dir, 'remote', 'add', 'origin', bare);
    writeFileSync(join(dir, 'README.md'), 'seed\n', 'utf8');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'chore: seed');
    git(dir, 'push', '-q', '-u', 'origin', 'main');
    git(dir, 'switch', '-q', '-c', BRANCH);
    git(dir, 'push', '-q', '-u', 'origin', BRANCH);
  }

  beforeEach(() => {
    apiRepo = join(root, 'api');
    initRepo(apiRepo);
  });

  const options = (roots: string[]) => ({
    requirePushed: true,
    repoRoots: roots,
  });

  it('accepts a commit in a sibling repository and writes the continue file in the plan home', async () => {
    commitWithItemTrailer(apiRepo, ITEM, 'handler.ts');
    git(apiRepo, 'push', '-q', 'origin', BRANCH);

    const done = (await markItemsDone(planHome, ISSUE, [ITEM], options([planHome, apiRepo])))[ITEM];

    expect(done.status).toBe('completed');
    expect(continueStatePath(planHome, ISSUE)).toBe(join(planHome, '.pan', 'continues', 'PAN-3917.xbrief.json'));
    expect(existsSync(continueStatePath(planHome, ISSUE))).toBe(true);
  });

  it('requires the repository that carries the commit to be pushed, not the plan home', async () => {
    commitWithItemTrailer(apiRepo, ITEM, 'handler.ts');

    await expect(markItemsDone(planHome, ISSUE, [ITEM], options([planHome, apiRepo])))
      .rejects.toThrow(/ahead of its upstream/);
    expect(existsSync(continueStatePath(planHome, ISSUE))).toBe(false);
  });

  it('names every repository it searched when no commit carries the trailer', async () => {
    await expect(markItemsDone(planHome, ISSUE, [ITEM], options([planHome, apiRepo])))
      .rejects.toThrow(new RegExp(apiRepo));
  });
});
