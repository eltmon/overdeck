/** PAN-8053: Park sets the label where Overdeck may, writes the line where it sets none, and else says why. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { GitHubIssueWrite } from '../../tracker/github-issue-write.js';

const project = vi.hoisted(() => ({ path: null as string | null, commits: true, onConfig: null as (() => void) | null }));
const write = vi.hoisted(() => vi.fn());
const resolve = vi.hoisted(() => vi.fn());
const runGh = vi.hoisted(() => vi.fn());
vi.mock('../../issue-project-path.js', () => ({
  issueProjectPath: () => project.path,
  issueProjectConfig: () => {
    project.onConfig?.();
    return { name: 'Test', path: project.path, commit_project_artifacts: project.commits };
  },
}));
vi.mock('../../tracker/github-issue-write.js', () => ({
  githubIssueWrite: write,
  githubIssueWriteRefusal: async (id: string) => {
    const answer = await write(id) as GitHubIssueWrite;
    return answer.may ? null : answer.reason;
  },
}));
vi.mock('../../tracker-utils.js', () => ({ resolveTrackerType: () => 'github', resolveGitHubIssue: resolve }));
vi.mock('../../github-quota/run-gh.js', () => ({ runGh }));

import { parkIssue } from '../parked-list-add.js';
import { unparkIssue } from '../parked-list-remove.js';
import { parkedByAgent, parkedIssuesIn } from '../parked-list.js';

const TEXT = '# Parked\n\n- PAN-2: waits\n';
const PERSON = { by: { kind: 'person' } } as const;
const AGENT = { by: { kind: 'agent', name: 'conv-flywheel' }, reason: 'the operator picks\n[one] format', labels: [] } as const;
const agentLine = (id: string): string => `- ${id}: the operator picks one format [parked by agent conv-flywheel on 2026-03-04]\n`;
let base: string;
let root: string;
let file: string;

const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, encoding: 'utf8' }).trim();
const text = (): string => readFileSync(file, 'utf8');
const onLinear = (): void => { resolve.mockReturnValue({ isGitHub: false }); };
const line = (id: string): string => `- ${id}: parked in the dashboard on 2026-03-04\n`;
const note = () => `A line in ${file} parks it, because Overdeck sets no labels on its ticket.`;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-03-04T12:00:00Z'));
  base = mkdtempSync(join(tmpdir(), 'park-'));
  root = join(base, 'repo');
  mkdirSync(join(root, '.pan'), { recursive: true });
  file = join(root, '.pan', 'parked.md');
  project.path = root;
  project.commits = true;
  project.onConfig = null;
  write.mockReset().mockResolvedValue({ may: true });
  resolve.mockReset().mockReturnValue({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', prefix: 'PAN', number: 1 });
  runGh.mockReset().mockResolvedValue({ stdout: '' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@example.com');
  writeFileSync(file, TEXT);
  git('add', '.');
  git('commit', '-q', '-m', 'start');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(base, 'origin.git')]);
  git('remote', 'add', 'origin', join(base, 'origin.git'));
  git('push', '-q', '-u', 'origin', 'main');
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(base, { recursive: true, force: true });
});

it('sets the label of a GitHub issue, and leaves the file', async () => {
  expect(await parkIssue('PAN-1', PERSON)).toEqual({ parked: true, label: true, note: null });
  expect(runGh).toHaveBeenCalledExactlyOnceWith(
    ['issue', 'edit', '1', '--repo', 'eltmon/overdeck', '--add-label', 'parked'],
    { caller: 'lifecycle', timeout: 0 },
  );
  expect(text()).toBe(TEXT);
});

it('refuses with the reason of a failed gh command, and writes no line', async () => {
  runGh.mockRejectedValue(new Error('error connecting to api.github.com\ncheck your connection'));
  expect(await parkIssue('pan-1', PERSON)).toEqual({
    parked: false,
    reason: 'PAN-1 is not parked: the label "parked" could not be added: error connecting to api.github.com',
  });
  expect(text()).toBe(TEXT);
});

it.each(['elsewhere', 'unknown'] as const)('refuses a write refused as %s, and writes no line', async (kind) => {
  write.mockResolvedValue({ may: false, kind, reason: 'why not' });
  expect(await parkIssue('PAN-1', PERSON)).toEqual({ parked: false, reason: 'PAN-1 is not parked: why not' });
  expect(runGh).not.toHaveBeenCalled();
  expect(text()).toBe(TEXT);
});

it.each([
  ['a write refused as kept', () => write.mockResolvedValue({ may: false, kind: 'kept', reason: 'kept' })],
  ['a write refused as other', () => write.mockResolvedValue({ may: false, kind: 'other', reason: 'other' })],
  ['an issue outside GitHub', onLinear],
])('writes the line for %s, commits, pushes, and Unpark takes it out again', async (_name, arrange) => {
  arrange();
  expect(await parkIssue('min-9', PERSON)).toEqual({ parked: true, label: false, note: note() });
  expect(runGh).not.toHaveBeenCalled();
  expect(text()).toBe(`${TEXT}${line('MIN-9')}`);
  expect([...parkedIssuesIn(text())]).toEqual(['PAN-2', 'MIN-9']);
  expect(git('status', '--porcelain')).toBe('');
  expect(git('log', '-1', '--format=%s', 'origin/main')).toBe('chore(workspace): park MIN-9');

  write.mockResolvedValue({ may: true });
  onLinear();
  expect(await unparkIssue('MIN-9', [], { kind: 'person' })).toEqual({ unparked: true, note: null });
  expect(text()).toBe(TEXT);
});

it('writes no second line for an issue that the file already lists', async () => {
  onLinear();
  expect(await parkIssue('PAN-2', PERSON)).toEqual({ parked: true, label: false, note: null });
  expect(text()).toBe(TEXT);
  expect(git('log', '--format=%s')).toBe('start');
});

it('starts a new line in a file that does not end with one', async () => {
  onLinear();
  writeFileSync(file, '- PAN-2: waits');
  git('commit', '-q', '-am', 'no break');
  await parkIssue('MIN-9', PERSON);
  expect(text()).toBe(`- PAN-2: waits\n${line('MIN-9')}`);
});

it('makes the folder and the file where there are none', async () => {
  onLinear();
  git('rm', '-q', '-r', '.pan');
  git('commit', '-q', '-m', 'no list');
  project.commits = true;
  expect(await parkIssue('MIN-9', PERSON)).toEqual({ parked: true, label: false, note: note() });
  expect(text()).toBe(line('MIN-9'));
  expect(git('log', '-1', '--format=%s')).toBe('chore(workspace): park MIN-9');
});

it('does not invent the folder of a project that is not on this disk', async () => {
  onLinear();
  project.path = join(base, 'gone');
  const result = await parkIssue('MIN-9', PERSON);
  expect(result).toEqual({ parked: false, reason: expect.stringMatching(/^MIN-9 is not parked: .*gone.*ENOENT/) });
  expect(existsSync(join(base, 'gone'))).toBe(false);
});

it('appends to a file with changes that are not committed, and commits nothing', async () => {
  onLinear();
  writeFileSync(file, `${TEXT}- PAN-4: new\n`);
  expect(await parkIssue('MIN-9', PERSON)).toEqual({
    parked: true, label: false, note: `${note()} It is not committed: the file has other changes that are not committed.`,
  });
  expect(text()).toBe(`${TEXT}- PAN-4: new\n${line('MIN-9')}`);
  expect(git('log', '--format=%s')).toBe('start');
});

it('writes the file, and says so, when the project does not commit such files', async () => {
  onLinear();
  project.commits = false;
  expect(await parkIssue('MIN-9', PERSON)).toEqual({
    parked: true, label: false, note: expect.stringContaining('not committed: commit_project_artifacts is false'),
  });
  expect(text()).toBe(`${TEXT}${line('MIN-9')}`);
  expect(git('log', '--format=%s')).toBe('start');
});

it('says that the commit was not pushed', async () => {
  onLinear();
  git('remote', 'set-url', 'origin', join(base, 'gone.git'));
  expect(await parkIssue('MIN-9', PERSON)).toEqual({ parked: true, label: false, note: expect.stringContaining('not pushed') });
  expect(git('log', '-1', '--format=%s')).toBe('chore(workspace): park MIN-9');
});

it('still parks, and says what git did, when git cannot read the folder', async () => {
  onLinear();
  rmSync(join(root, '.git'), { recursive: true, force: true });
  const result = await parkIssue('MIN-9', PERSON);
  expect(result).toEqual({ parked: true, label: false, note: expect.stringMatching(/not committed: .*git/i) });
  expect(text()).toBe(`${TEXT}${line('MIN-9')}`);
});

it('refuses an issue that no project on this computer has', async () => {
  onLinear();
  project.path = null;
  expect(await parkIssue('MIN-9', PERSON)).toEqual({
    parked: false,
    reason: 'MIN-9 is not parked: Overdeck cannot change labels in its tracker, and no project on this computer has this issue.',
  });
});

it.each(['MIN-9, PAN-1', 'MIN-9\n- PAN-1', 'not an id'])('refuses %j, which would park another issue or none', async (id) => {
  onLinear();
  expect(await parkIssue(id, PERSON)).toEqual({ parked: false, reason: expect.stringContaining('is not parked: ') });
  expect(text()).toBe(TEXT);
});

it('refuses with the path when the file cannot be written', async () => {
  onLinear();
  rmSync(file);
  mkdirSync(file);
  expect(await parkIssue('MIN-9', PERSON)).toEqual({ parked: false, reason: expect.stringContaining(`MIN-9 is not parked: ${file}`) });
});

it('an agent sets the label and writes its line with the reason and its mark, as one line', async () => {
  expect(await parkIssue('PAN-1', AGENT)).toEqual({ parked: true, label: true, note: null });
  expect(runGh).toHaveBeenCalledOnce();
  expect(text()).toBe(`${TEXT}${agentLine('PAN-1')}`);
  expect(parkedByAgent(text(), 'PAN-1')).toBe('conv-flywheel');
  expect(git('log', '-1', '--format=%s', 'origin/main')).toBe('chore(workspace): park PAN-1');
});

it.each([
  ['a person’s label', 'PAN-1', ['parked']],
  ['a label that only a person sets', 'PAN-1', ['needs-design']],
  ['a line without the mark', 'PAN-2', []],
])('an agent writes nothing over %s', async (_name, id, labels) => {
  const result = await parkIssue(id, { ...AGENT, labels });
  expect(result).toEqual({ parked: true, label: labels.includes('parked'), note: expect.stringContaining('A person parked it already') });
  expect(runGh).not.toHaveBeenCalled();
  expect(text()).toBe(TEXT);
});

it('a person’s park takes the mark away, so the hold is theirs', async () => {
  await parkIssue('PAN-1', AGENT);
  expect(await parkIssue('PAN-1', PERSON)).toEqual({ parked: true, label: true, note: null });
  expect(parkedByAgent(text(), 'PAN-1')).toBeNull();
  expect(text()).toBe(`${TEXT}- PAN-1: the operator picks one format\n`);
  expect(git('status', '--porcelain')).toBe('');
});

it('keeps a line that somebody adds while a person takes over an agent’s hold', async () => {
  await parkIssue('PAN-1', AGENT);
  // The project is asked about between the read of the list and its write.
  project.onConfig = () => {
    project.onConfig = null;
    writeFileSync(file, `${text()}- PAN-9: added meanwhile\n`);
  };

  await parkIssue('PAN-1', PERSON);

  expect(parkedByAgent(text(), 'PAN-1')).toBeNull();
  expect([...parkedIssuesIn(text())]).toContain('PAN-9');
});

it('says that the issue counts as a person’s when the agent’s line cannot be written', async () => {
  rmSync(file);
  mkdirSync(file);
  expect(await parkIssue('PAN-1', AGENT)).toEqual({ parked: true, label: true, note: expect.stringContaining('counts as parked by a person') });
});
