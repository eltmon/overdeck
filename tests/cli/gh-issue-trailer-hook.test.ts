import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { rewriteGhIssueCreateCommand } from '../../sync-sources/hooks/gh-issue-trailer-hook.ts';

describe('gh issue trailer hook', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function makeHome(agentId = 'agent-pan-1487'): { home: string; env: Record<string, string | undefined> } {
    const home = mkdtempSync(join(tmpdir(), 'pan-gh-issue-hook-home-'));
    tempDirs.push(home);
    const stateDir = join(home, 'agents', agentId);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'state.json'), JSON.stringify({ issueId: 'PAN-1487' }), { encoding: 'utf-8', flag: 'w' });
    return {
      home,
      env: {
        OVERDECK_HOME: home,
        OVERDECK_AGENT_ID: agentId,
        OVERDECK_FLYWHEEL_RUN_ID: 'RUN-777',
        OVERDECK_FLYWHEEL_AGENT_ROLE: 'flywheel',
      },
    };
  }

  it('appends trailers to gh issue create --body commands', () => {
    const { env } = makeHome();

    const command = rewriteGhIssueCreateCommand("gh issue create --title 'Bug' --body 'body text'", env)!;

    expect(command).toContain('Flywheel-Run-Id: RUN-777');
    expect(command).toContain('Flywheel-Filed-By: agent');
    expect(command).toContain('Flywheel-Discovered-In: PAN-1487');
    expect(command).toContain("--body '");
  });

  it('copies --body-file content to a temp file with trailers appended', () => {
    const { env } = makeHome();
    const bodyDir = mkdtempSync(join(tmpdir(), 'pan-gh-issue-body-src-'));
    tempDirs.push(bodyDir);
    const bodyPath = join(bodyDir, 'body.md');
    writeFileSync(bodyPath, 'file body', 'utf-8');

    const command = rewriteGhIssueCreateCommand(`gh issue create --title Bug --body-file ${bodyPath}`, env)!;
    const tempBodyPath = command.match(/--body-file '([^']+)'/)?.[1];

    expect(tempBodyPath).toBeDefined();
    expect(tempBodyPath).not.toBe(bodyPath);
    expect(existsSync(tempBodyPath!)).toBe(true);
    expect(readFileSync(tempBodyPath!, 'utf-8')).toContain('file body\n\n---\nFlywheel-Run-Id: RUN-777');
  });

  it('appends trailers to stdin-based --body-file - pipelines', () => {
    const { env } = makeHome();

    const command = rewriteGhIssueCreateCommand("printf 'pipe body' | gh issue create --title Bug --body-file -", env)!;

    expect(command).toContain("{ printf 'pipe body'; printf %s '");
    expect(command).toContain('Flywheel-Run-Id: RUN-777');
    expect(command).toContain('| gh issue create --title Bug --body-file -');
  });

  it('leaves existing Flywheel-Run-Id bodies unchanged', () => {
    const { env } = makeHome();

    expect(rewriteGhIssueCreateCommand("gh issue create --title Bug --body 'body\nFlywheel-Run-Id: RUN-1'", env)).toBeNull();
  });

  it('leaves another command as it is', () => {
    expect(rewriteGhIssueCreateCommand('git status', makeHome().env)).toBeNull();
  });

  it('uses operator filed-by for non-flywheel roles and omits unresolved issue ids', () => {
    const command = rewriteGhIssueCreateCommand("gh issue create --title Bug --body body", {
      OVERDECK_FLYWHEEL_RUN_ID: 'RUN-777',
      OVERDECK_FLYWHEEL_AGENT_ROLE: 'work',
      OVERDECK_AGENT_ID: 'agent-pan-1487',
      OVERDECK_HOME: join(tmpdir(), 'missing-overdeck-home'),
    })!;

    expect(command).toContain('Flywheel-Filed-By: operator');
    expect(command).not.toContain('Flywheel-Discovered-In:');
  });
});
