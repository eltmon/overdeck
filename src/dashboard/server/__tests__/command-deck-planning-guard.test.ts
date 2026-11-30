/**
 * PAN-5687 F-3: the Command Deck planning routes took `:issueId` straight
 * from the URL into a workspace path, and `status-review` read git through
 * `cd "${workspacePath}" && git …` shell strings, so `$()` in the id ran a
 * command. The routes now reject ids `parseIssueId` does not accept, and the
 * git reads use argv only.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { collectWorkspaceGitContext, invalidPlanningIssueId } from '../routes/command-deck-planning-guard.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pan-5687-f3-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('invalidPlanningIssueId', () => {
  it('accepts plain issue ids', () => {
    for (const id of ['PAN-5687', 'pan-1', 'MIN-12', 'US123']) expect(invalidPlanningIssueId(id), id).toBeNull();
  });

  it('refuses ids carrying shell syntax or path segments with 400', () => {
    for (const id of ['pan-1$(touch x)', 'pan-1`id`', 'pan-1";id;"', '../../etc', 'pan-1/../x', '', 'PAN-1 ']) {
      const refused = invalidPlanningIssueId(id);
      expect(refused, id).not.toBeNull();
      expect(refused?.status, id).toBe(400);
    }
  });
});

describe('collectWorkspaceGitContext', () => {
  it('never runs $() or backticks from the workspace path', async () => {
    const marker = join(root, 'pwned');
    const workspace = join(root, `feature-pan-1$(touch ${marker})\`touch ${marker}\``);
    await mkdir(workspace, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: workspace });
    await writeFile(join(workspace, 'a.txt'), 'a\n');
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.'], { cwd: workspace });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'first commit'], { cwd: workspace });

    const context = await collectWorkspaceGitContext(workspace);

    expect(existsSync(marker)).toBe(false);
    expect(context.gitLog).toContain('first commit');
  });

  it('falls back to the old placeholder text outside a git repository', async () => {
    const context = await collectWorkspaceGitContext(root);
    expect(context.gitLog).toBe('No git log available\n');
    expect(context.filesChanged).toBe('No files changed\n');
    expect(context.gitDiff).toBe('No git diff available\n');
  });
});
