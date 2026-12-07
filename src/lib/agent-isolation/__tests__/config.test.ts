import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { stripProjectSecurity } from '../../config-yaml/load.js';
import { AGENT_ISOLATION_DEFAULT_ENABLED } from '../../config-yaml/schema-agent-isolation.js';
import type { AgentTokenRole } from '../../mcp/agent-token.js';
import { allowWriteEntryProblem, isAgentIsolationActive, isIsolatedAgentCredential, isIsolatedTokenRole, readAgentIsolationConfig } from '../config.js';

describe('isIsolatedTokenRole (PAN-5754 D-1)', () => {
  const isolated: AgentTokenRole[] = ['work', 'worker', 'plan', 'strike', 'sequencer', 'knowledge', 'review', 'test', 'ship'];

  it.each(isolated)('isolates token role %s', (role) => {
    expect(isIsolatedTokenRole(role)).toBe(true);
  });

  it.each(['conversation', 'flywheel'] as AgentTokenRole[])('does not isolate token role %s', (role) => {
    expect(isIsolatedTokenRole(role)).toBe(false);
  });
});

describe('isIsolatedAgentCredential (PAN-6304 WI-1)', () => {
  it('is true for a token credential with an isolated role, and with no role at all', () => {
    expect(isIsolatedAgentCredential({ kind: 'token', agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' })).toBe(true);
    expect(isIsolatedAgentCredential({ kind: 'token', agentId: 'agent-pan-1', agentKind: 'agent' })).toBe(true);
  });

  it('is false for an unisolated role, a non-token kind, an empty agentId, and a non-isolable agentKind', () => {
    expect(isIsolatedAgentCredential({ kind: 'token', agentId: 'conv-1', agentKind: 'conversation', role: 'conversation' })).toBe(false);
    expect(isIsolatedAgentCredential({ kind: 'token', agentId: 'conv-1', agentKind: 'conversation', role: 'flywheel' })).toBe(false);
    expect(isIsolatedAgentCredential({ kind: 'device', agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' })).toBe(false);
    expect(isIsolatedAgentCredential({ kind: 'token', agentId: '', agentKind: 'agent', role: 'work' })).toBe(false);
    expect(isIsolatedAgentCredential({ kind: 'token', agentId: 'c-1', agentKind: 'connector', role: 'work' })).toBe(false);
  });
});

describe('readAgentIsolationConfig (PAN-5754 D-2, FR-14)', () => {
  it('defaults to enabled with no docker and no extra writes', () => {
    expect(readAgentIsolationConfig({})).toEqual({ enabled: true, allowDocker: false, allowWrite: [] });
    expect(readAgentIsolationConfig(null)).toEqual({ enabled: true, allowDocker: false, allowWrite: [] });
  });

  it('resolves an absent block to AGENT_ISOLATION_DEFAULT_ENABLED (PAN-6196 D-2)', () => {
    expect(AGENT_ISOLATION_DEFAULT_ENABLED).toBe(true);
    expect(readAgentIsolationConfig({}).enabled).toBe(AGENT_ISOLATION_DEFAULT_ENABLED);
  });

  it('reads enabled and allow_docker', () => {
    expect(readAgentIsolationConfig({ agents: { isolation: { enabled: false, allow_docker: true } } })).toEqual({
      enabled: false,
      allowDocker: true,
      allowWrite: [],
    });
  });

  it('expands ~ and drops a relative allow_write path with exactly one warning', () => {
    const warn = vi.fn();
    const result = readAgentIsolationConfig({ agents: { isolation: { allow_write: ['~/x', 'rel/y'] } } }, warn);
    expect(result.allowWrite).toEqual([join(homedir(), 'x')]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('rel/y');
  });

  it("drops an allow_write entry that would let agents change Overdeck's own files", () => {
    const original = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = '/home/op/.overdeck';
    try {
      const warn = vi.fn();
      const entries = ['/', '/home', '/home/op', '/home/op/.overdeck', '/home/op/.overdeck/bin', '/home/op/.overdeck/bin/isolation',
        '/home/op/.overdeck/isolation/agent/a', '/home/op/.overdeck/tmp/scratch', '/home/op/.local/share/pnpm'];
      const result = readAgentIsolationConfig({ agents: { isolation: { allow_write: entries } } }, warn);
      expect(result.allowWrite).toEqual(['/home/op/.overdeck/tmp/scratch', '/home/op/.local/share/pnpm']);
      expect(warn).toHaveBeenCalledTimes(7);
      expect(warn.mock.calls[0]![0]).toContain("it would let isolated agents change Overdeck's own files");
    } finally {
      if (original === undefined) delete process.env.OVERDECK_HOME;
      else process.env.OVERDECK_HOME = original;
    }
  });

  it('keeps an absolute allow_write path', () => {
    const warn = vi.fn();
    expect(readAgentIsolationConfig({ agents: { isolation: { allow_write: ['/srv/data'] } } }, warn).allowWrite).toEqual(['/srv/data']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('throws on a non-boolean enabled value', () => {
    // @ts-expect-error — exercising runtime validation of bad input
    expect(() => readAgentIsolationConfig({ agents: { isolation: { enabled: 'no' } } })).toThrow(
      /agents\.isolation\.enabled must be true or false/,
    );
  });

  it('throws when allow_write is not a list of strings', () => {
    // @ts-expect-error — exercising runtime validation of bad input
    expect(() => readAgentIsolationConfig({ agents: { isolation: { allow_write: '/srv' } } })).toThrow(
      /allow_write must be a list/,
    );
  });
});

describe('allowWriteEntryProblem (PAN-6196 D-2)', () => {
  const overdeckHome = '/home/op/.overdeck';

  it('returns null for an absolute path and for a ~/-expanded path outside the home', () => {
    expect(allowWriteEntryProblem('/srv/data', overdeckHome)).toBeNull();
    expect(allowWriteEntryProblem('~/data', overdeckHome)).toBeNull();
  });

  it('returns the relative-path message for a relative entry', () => {
    expect(allowWriteEntryProblem('data', overdeckHome)).toContain("ignoring relative path 'data'");
  });

  it.each(['/home/op/.overdeck', '/', '/home/op/.overdeck/bin/x', '/home/op/.overdeck/isolation'])(
    'returns the Overdeck-home message for %s',
    (entry) => {
      expect(allowWriteEntryProblem(entry, overdeckHome)).toContain("it would let isolated agents change Overdeck's own files");
    },
  );
});

describe('isAgentIsolationActive', () => {
  it('is false for an isolated role when the switch is off', () => {
    expect(isAgentIsolationActive('work', { agents: { isolation: { enabled: false } } })).toBe(false);
  });

  it('is true for an isolated role by default and false for a conversation', () => {
    expect(isAgentIsolationActive('work', {})).toBe(true);
    expect(isAgentIsolationActive('conversation', {})).toBe(false);
  });
});

describe('stripProjectSecurity drops agents.isolation (PAN-5754 D-2)', () => {
  it('removes agents.isolation and keeps agents.rtk', () => {
    const stripped = stripProjectSecurity({ agents: { isolation: { enabled: false }, rtk: { enabled: true } } });
    expect(stripped?.agents).toEqual({ rtk: { enabled: true } });
    expect(stripped?.agents && 'isolation' in stripped.agents).toBe(false);
  });

  it('leaves a config without agents.isolation untouched', () => {
    const config = { agents: { caveman: { enabled: true } } };
    expect(stripProjectSecurity(config)).toEqual(config);
  });
});
