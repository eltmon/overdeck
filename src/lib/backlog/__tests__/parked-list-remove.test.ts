/** PAN-7962: Unpark removes the label and the line, forces nothing, and says why an issue stays parked. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const project = vi.hoisted(() => ({ path: null as string | null, commits: true }));
const removeLabel = vi.hoisted(() => vi.fn(async (): Promise<string | null> => null));
vi.mock('../../issue-project-path.js', () => ({
  issueProjectPath: () => project.path,
  issueProjectConfig: () => ({ name: 'Test', path: project.path, commit_project_artifacts: project.commits }),
}));
vi.mock('../label-ops.js', () => ({ removeParkedLabelOrSay: removeLabel }));

import { unparkIssue, withoutParkedIssue } from '../parked-list-remove.js';

const TEXT = '# Parked\n\n- PAN-1 (one): waits for PAN-2\n  and for PAN-3\n- PAN-2: waits\n';
const WITHOUT = '# Parked\n\n- PAN-2: waits\n';
const PERSON = { kind: 'person' } as const;
const AGENT = { kind: 'agent', name: 'conv-flywheel' } as const;
let base: string;
let root: string;
let file: string;

const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, encoding: 'utf8' }).trim();
const text = (): string => readFileSync(file, 'utf8');

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'unpark-'));
  root = join(base, 'repo');
  mkdirSync(join(root, '.pan'), { recursive: true });
  file = join(root, '.pan', 'parked.md');
  project.path = root;
  project.commits = true;
  removeLabel.mockReset().mockResolvedValue(null);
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
afterEach(() => rmSync(base, { recursive: true, force: true }));

it.each([
  ['PAN-1', '- PAN-1: a\n\n- PAN-2: b\n', '\n- PAN-2: b\n'],
  ['PAN-1', '- PAN-1, **PAN-2** and PAN-3: one decision\n', '- PAN-2, PAN-3: one decision\n'],
  ['pan-2', '- PAN-1: after PAN-2\n', '- PAN-1: after PAN-2\n'],
])('takes %s out of %j', (id, before, after) => {
  expect(withoutParkedIssue(before, id)).toBe(after);
});

it('removes the label and the line, commits and pushes, and leaves the other lines', async () => {
  expect(await unparkIssue('PAN-1', ['parked'], PERSON)).toEqual({ unparked: true, note: null });
  expect(removeLabel).toHaveBeenCalledWith('PAN-1', ['parked']);
  expect(text()).toBe(WITHOUT);
  expect(git('status', '--porcelain')).toBe('');
  expect(git('log', '-1', '--format=%s', 'origin/main')).toBe('chore(workspace): unpark PAN-1');
});

it('writes nothing to the file for an issue that only the label parks', async () => {
  expect(await unparkIssue('PAN-3', ['parked'], PERSON)).toEqual({ unparked: true, note: null });
  expect(removeLabel).toHaveBeenCalledOnce();
  expect(git('log', '--format=%s')).toBe('start');
  project.path = null;
  expect(await unparkIssue('PAN-1', ['parked'], PERSON)).toEqual({ unparked: true, note: null });
});

it('changes only the file, and says so, when the project does not commit such files', async () => {
  project.commits = false;
  writeFileSync(file, `${TEXT}- PAN-4: not committed\n`);
  const result = await unparkIssue('PAN-1', [], PERSON);
  expect(result).toEqual({ unparked: true, note: expect.stringContaining('not committed: commit_project_artifacts is false') });
  expect(text()).toBe(`${WITHOUT}- PAN-4: not committed\n`);
  expect(git('log', '--format=%s')).toBe('start');
});

it('says that the commit was not pushed', async () => {
  git('remote', 'set-url', 'origin', join(base, 'gone.git'));
  expect(await unparkIssue('PAN-1', [], PERSON)).toEqual({ unparked: true, note: expect.stringContaining('not pushed') });
  expect(git('log', '-1', '--format=%s')).toBe('chore(workspace): unpark PAN-1');
});

it('leaves a file with changes that are not committed, and the label', async () => {
  writeFileSync(file, `${TEXT}- PAN-4: new\n`);
  expect(await unparkIssue('PAN-1', ['parked'], PERSON)).toEqual({ unparked: false, reason: expect.stringMatching(/^PAN-1 stays parked: .*not committed/) });
  expect(removeLabel).not.toHaveBeenCalled();
  expect(text()).toBe(`${TEXT}- PAN-4: new\n`);
});

it('does not write over a file that changed meanwhile', async () => {
  removeLabel.mockImplementation(async () => { writeFileSync(file, `${TEXT}- PAN-4: new\n`); return null; });
  expect(await unparkIssue('PAN-1', ['parked'], PERSON)).toEqual({ unparked: false, reason: expect.stringContaining('changed at the same moment') });
  expect(text()).toBe(`${TEXT}- PAN-4: new\n`);
});

it('leaves the line when the label could not be removed', async () => {
  removeLabel.mockResolvedValue('GitHub did not answer');
  expect(await unparkIssue('PAN-1', ['parked'], PERSON)).toEqual({ unparked: false, reason: 'PAN-1 stays parked: GitHub did not answer' });
  expect(text()).toBe(TEXT);
});

it.each(['needs-design', 'Needs-Discussion'])('names the label %s, which only a person removes', async (label) => {
  const result = await unparkIssue('PAN-1', ['parked', label], PERSON);
  expect(result).toEqual({ unparked: false, reason: expect.stringContaining(`"${label.toLowerCase()}"`) });
  expect(removeLabel).not.toHaveBeenCalled();
  expect(text()).toBe(TEXT);
});

it('an agent takes off what an agent parked', async () => {
  writeFileSync(file, `${WITHOUT}- PAN-5: waits for a key [parked by agent conv-flywheel on 2026-03-04]\n`);
  git('commit', '-q', '-am', 'agent park');
  expect(await unparkIssue('PAN-5', ['parked'], AGENT)).toEqual({ unparked: true, note: null });
  expect(removeLabel).toHaveBeenCalledWith('PAN-5', ['parked']);
  expect(text()).toBe(WITHOUT);
});

it.each([
  ['an older line', 'PAN-1', []],
  ['a label alone', 'PAN-3', ['parked']],
  ['a label that only a person sets', 'PAN-3', ['needs-design']],
])('refuses an agent on %s before the label is touched', async (_name, id, labels) => {
  const result = await unparkIssue(id, labels, AGENT);
  expect(result.unparked).toBe(false);
  expect(removeLabel).not.toHaveBeenCalled();
  expect(text()).toBe(TEXT);
});

it('names why an agent is refused, and changes nothing for an issue that nothing parks', async () => {
  expect(await unparkIssue('PAN-1', [], AGENT)).toEqual({
    unparked: false, reason: 'PAN-1 stays parked: a person parked it, so only a person can take it off the list.',
  });
  expect(await unparkIssue('PAN-7', [], AGENT)).toEqual({ unparked: true, note: null });
  expect(removeLabel).not.toHaveBeenCalled();
});
