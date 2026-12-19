/**
 * PAN-6715: generateLauncherScript passes resolveCommitTrailerOptOut()'s
 * result as the trailer opt-out for both shims it can build. The resolver
 * itself (projects.yaml parsing, path canonicalization) is covered by
 * commit-trailers.test.ts; this only checks the wiring, so the resolver is
 * mocked and every assertion is on the string generateLauncherScript returns.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { resolveCommitTrailerOptOut } = vi.hoisted(() => ({ resolveCommitTrailerOptOut: vi.fn() }));
vi.mock('../projects/commit-trailers.js', () => ({ resolveCommitTrailerOptOut }));

import { generateLauncherScript, type LauncherConfig } from '../launcher-generator.js';

let tempHome: string;
let prevHome: string | undefined;

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'pan-launcher-trailer-wiring-'));
  prevHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = tempHome;
  resolveCommitTrailerOptOut.mockReset();
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = prevHome;
  rmSync(tempHome, { recursive: true, force: true });
});

const CONVERSATION_CONFIG: LauncherConfig = {
  role: 'work',
  workingDir: '/workspace/project',
  spawnMode: 'conversation',
  ghShim: { id: 'conv-6715', denyGrantLabels: false },
};

const AGENT_CONFIG: LauncherConfig = {
  role: 'work',
  workingDir: '/workspace/project',
  overdeckEnv: { agentId: 'agent-pan-6715' },
};

describe('generateLauncherScript commit-trailer wiring (PAN-6715)', () => {
  it('bakes the resolved opt-out into a conversation launcher (ac1)', () => {
    resolveCommitTrailerOptOut.mockReturnValue(['/srv/opted']);
    const script = generateLauncherScript(CONVERSATION_CONFIG);
    expect(script).toContain("for _overdeck_off_path in '/srv/opted'; do");
    expect(script).toContain('_OVERDECK_TRAILER_OFF="$_OVERDECK_TRAILER_OFF"');
  });

  it('bakes the resolved opt-out into an agent launcher (ac2)', () => {
    resolveCommitTrailerOptOut.mockReturnValue(['/srv/opted']);
    const script = generateLauncherScript(AGENT_CONFIG);
    expect(script).toContain("for _overdeck_off_path in '/srv/opted'; do");
    expect(script).toContain('_OVERDECK_TRAILER_OFF="$_OVERDECK_TRAILER_OFF"');
  });

  it("omits the commit -h probe and still writes the shim when the opt-out is 'all' (ac3)", () => {
    resolveCommitTrailerOptOut.mockReturnValue('all');
    const script = generateLauncherScript(CONVERSATION_CONFIG);
    expect(script).not.toContain('commit -h');
    expect(script).toContain('git-guard/git');
  });
});
