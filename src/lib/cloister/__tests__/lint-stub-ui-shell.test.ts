/**
 * PAN-5706: the stub-UI scanner ran `git diff … -- "${filePath}"` through a
 * shell, and the file names come from the branch under review, so a file
 * named like `$(cmd)Tab.tsx` ran a command whenever a review started. The
 * scanner now runs git with argv only, and refuses a diff base that looks
 * like an option.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { scanStubUi } from '../lint-stub-ui.js';

const GIT = ['-c', 'user.email=test@example.com', '-c', 'user.name=Test User', '-c', 'commit.gpgsign=false'];
let workspace = '';

function git(...args: string[]): void {
  const result = spawnSync('git', [...GIT, ...args], { cwd: workspace, encoding: 'utf-8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'pan-5706-'));
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'initial');
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe('scanStubUi with hostile file names (PAN-5706)', () => {
  it('scans a file whose name carries $() without running it', async () => {
    const dir = join(workspace, 'src/dashboard/frontend/src/components/Inspector');
    mkdirSync(dir, { recursive: true });
    const name = '$(touch pwned)Tab.tsx';
    writeFileSync(join(dir, name), 'export function T() {\n  return <p>Coming soon</p>;\n}\n', 'utf-8');
    git('add', '.');
    git('commit', '-q', '-m', 'hostile');

    const findings = await scanStubUi(workspace, 'HEAD~1');

    expect(existsSync(join(workspace, 'pwned'))).toBe(false);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0]?.filePath).toBe(`src/dashboard/frontend/src/components/Inspector/${name}`);
  });

  it('refuses a diff base that would be read as a git option', async () => {
    const target = join(workspace, 'should-not-exist');
    expect(await scanStubUi(workspace, `--output=${target}`)).toEqual([]);
    expect(existsSync(target)).toBe(false);
  });
});
