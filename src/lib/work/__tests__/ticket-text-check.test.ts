/** PAN-8090: commits with text of a private ticket stay on this computer. Real git with a bare origin; only `gh` is a stand-in. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn() }));
vi.mock('../../github-quota/run-gh.js', async (original) => ({ ...(await original<object>()), runGh: mocks.runGh }));

import { privateTicketRepo, TICKET, ticketJson, type PrivateTicketRepo } from '../../../../tests/helpers/private-ticket-repo.js';
import { ticketTextRefusal } from '../ticket-text-check.js';
import { pushIssueBranches } from '../branch-push.js';

let number = 200;
let repo: PrivateTicketRepo;
const check = () => ticketTextRefusal(repo.id, repo.workspace, undefined);
/** `pan task push`. */
const push = async () => (await pushIssueBranches(repo.id, [{ repoKey: 'app', dir: repo.workspace, sourceRepoPath: repo.source, sourceBranch: repo.branch, targetBranch: 'main' }]))[0]!;

beforeEach(() => {
  repo = privateTicketRepo(`ABC-${++number}`);
  mocks.runGh.mockReset().mockResolvedValue({ stdout: ticketJson() });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  repo.remove();
});

describe('pan task push of a private ticket', () => {
  it.each<[string, string, string]>([
    ['the title', `fix: ${TICKET.title}`, 'its message has the title'],
    ['a link', 'fix: store\n\nSee https://github.com/o/hidden-tickets/issues/1', 'its message has the name of the repository'],
    ['a closing word', 'fix: store\n\nCloses #1', 'its message has a word that closes'],
    ['words of the body', 'fix: store\n\nopens the marmalade drawer on a rainy Tuesday', 'its message has 8 words'],
  ])('publishes nothing and says what to do: %s', async (_name, message, found) => {
    const before = repo.commit('feat: a clean one');
    const bad = repo.commit(message);
    repo.commit('feat: another clean one');
    const outcome = await push();
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain(`commit ${bad.slice(0, 12)}: ${found}`);
    expect(outcome.message).toContain(`git reset --soft ${before}\n`);
    expect(outcome.message).not.toMatch(/hidden|quokka|marmalade/i);
    expect(repo.published()).toBeNull();

    // The way out works.
    repo.git(repo.workspace, 'reset', '--soft', before);
    repo.git(repo.workspace, 'commit', '-q', '-m', 'fix: keep the last line');
    expect(await push()).toMatchObject({ ok: true });
    expect(repo.published()).toBe(repo.git(repo.workspace, 'rev-parse', 'HEAD'));
  });

  it.each<[string, Record<string, string>, string]>([
    ['a plan file', { '.pan/specs/plan.json': '{}', 'src/a.ts': 'one\n' }, 'a file under .pan/'],
    ['a status file', { '.overdeck/continue.json': '{}', 'src/a.ts': 'one\n' }, 'a file under .pan/ or .overdeck/'],
    ['a line with the repository', { 'src/a.ts': 'one\n// https://github.com/o/hidden-tickets\n' }, 'a line it adds has the name'],
    ['a comment with the title', { 'src/a.ts': `// ${TICKET.title}\n` }, 'a line it adds has the title'],
    ['a file named after the title', { 'docs/quokka-ledger-loses-the-seventh-entry.md': 'text\n' }, 'the name of a file has the title'],
    ['curated memory with the title', { '.overdeck/memory/fact.md': `${TICKET.title}\n`, 'src/a.ts': 'one\n' }, 'a line it adds has the title'],
  ])('publishes nothing for %s', async (_name, files, found) => {
    repo.commit('feat: store', files);
    const outcome = await push();
    expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining(found) });
    expect(repo.published()).toBeNull();
  });

  it('publishes curated memory', async () => {
    repo.commit('feat: store', { '.overdeck/memory/fact.md': 'The store keeps ten lines.\n', 'src/a.ts': 'one\n' });
    expect(await push()).toMatchObject({ ok: true });
    expect(repo.published()).not.toBeNull();
  });

  it('checks only what no branch of origin has, and not what a commit removes', async () => {
    repo.commit('fix: store', { 'src/a.ts': `// ${TICKET.title}\n`, '.pan/specs/old.json': '{}' });
    repo.git(repo.workspace, 'push', '-q', 'origin', 'HEAD:refs/heads/elsewhere');
    repo.git(repo.workspace, 'rm', '-q', '.pan/specs/old.json');
    repo.commit('fix: remove the comment', { 'src/a.ts': 'one\n' });
    expect(await push()).toMatchObject({ ok: true });
  });

  it('names five commits and the number of the others', async () => {
    for (let index = 0; index < 7; index += 1) repo.commit(`fix: part ${index}\n\nCloses #1`);
    const message = await check();
    expect(message!.match(/\n {2}commit /g)).toHaveLength(5);
    expect(message).toContain('and 2 more');
  });

  it('says pan ask when a merge lies above the commit, and lets a merge of main pass', async () => {
    repo.commit('fix: store\n\nCloses #1');
    repo.mainMovesOn();
    repo.git(repo.workspace, 'fetch', '-q', 'origin');
    repo.git(repo.workspace, 'merge', '-q', '--no-edit', 'origin/main');
    const message = await check();
    expect(message).toContain(`pan ask ${repo.id}`);
    expect(message).not.toContain('git reset');

    const clean = privateTicketRepo('ABC-299');
    try {
      clean.commit('feat: store');
      clean.mainMovesOn();
      clean.git(clean.workspace, 'fetch', '-q', 'origin');
      clean.git(clean.workspace, 'merge', '-q', '--no-edit', 'origin/main');
      await expect(ticketTextRefusal('ABC-299', clean.workspace, undefined)).resolves.toBeNull();
    } finally {
      clean.remove();
      repo.register();
    }
  });

  it('publishes nothing when the ticket cannot be read', async () => {
    repo.commit('feat: store');
    mocks.runGh.mockRejectedValue(new Error('offline'));
    const outcome = await push();
    expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining('could not be read') });
    expect(repo.published()).toBeNull();
  });

  it('publishes nothing when git cannot say what the commits hold', async () => {
    await expect(ticketTextRefusal(repo.id, repo.workspace, undefined, 'no-such-commit')).resolves.toContain('could not be checked');
  });

  it('reads no ticket when nothing waits', async () => {
    await expect(check()).resolves.toBeNull();
    expect(mocks.runGh).not.toHaveBeenCalled();
  });
});

describe('pan task push of other tickets', () => {
  it.each([{ issues_repo: undefined }, { issues_repo: 'o/code' }])('publishes as before and reads no ticket: %j', async (extra) => {
    repo.register(extra);
    const head = repo.commit(`fix: ${TICKET.title}\n\nCloses #1`, { '.pan/specs/plan.json': '{}', 'src/a.ts': 'one\n' });
    expect(await push()).toMatchObject({ ok: true, branch: repo.branch });
    expect(repo.published()).toBe(head);
    expect(mocks.runGh).not.toHaveBeenCalled();
  });

  it('asks nothing for a project that never pushes', async () => {
    repo.register({ push_policy: 'never' });
    repo.commit('fix: store\n\nCloses #1');
    await expect(check()).resolves.toBeNull();
    expect(mocks.runGh).not.toHaveBeenCalled();
  });
});
