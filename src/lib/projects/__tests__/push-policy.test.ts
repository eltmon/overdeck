/**
 * Push policy (PAN-7128): absent/null/'agent' resolve to agent; any other
 * value, an unreadable projects.yaml and an unreadable membership record
 * resolve to operator; one operator member makes a spanning issue operator.
 */
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectsConfig } from '../../projects.js';
import type { IssueMembers } from '../../workspace-manager/issue-members.js';
import {
  issuePushPolicy,
  operatorPushRefusal,
  parsePushPolicy,
  resolveOperatorPushRepos,
} from '../push-policy.js';

const configWith = (pushPolicy: unknown, extra: ProjectsConfig['projects'] = {}): ProjectsConfig => ({
  projects: {
    acme: { name: 'acme', path: '/tmp/pan-7128-acme', issue_prefix: 'ACME', push_policy: pushPolicy },
    ...extra,
  },
});

const noMembers = () => null;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('issuePushPolicy', () => {
  it.each([undefined, null, 'agent'])('returns agent and no refusal for push_policy %s (ac1)', (value) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = { load: () => configWith(value), readMembers: noMembers };
    expect(issuePushPolicy('ACME-1', deps)).toBe('agent');
    expect(operatorPushRefusal('ACME-1', deps)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('returns operator and the refusal sentence for push_policy operator, without a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = { load: () => configWith('operator'), readMembers: noMembers };
    expect(issuePushPolicy('ACME-1', deps)).toBe('operator');
    expect(operatorPushRefusal('ACME-1', deps)).toBe(
      'push_policy is operator for ACME-1: only the operator pushes its branch or opens its pull request. '
        + 'Commit locally, close items with `pan task done`, and finish with `pan done ACME-1`.',
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('takes never as operator without a warning, and its sentence asks nobody to push (PAN-8021)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = { load: () => configWith('never'), readMembers: noMembers };
    expect(parsePushPolicy('never')).toBe('operator');
    expect(issuePushPolicy('ACME-1', deps)).toBe('operator');
    expect(operatorPushRefusal('ACME-1', deps)).toBe(
      'push_policy is never for ACME-1: this project stays on this computer, so nothing pushes its branch or opens a pull request. '
        + 'Commit locally, close items with `pan task done`, and finish with `pan done ACME-1`.',
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('returns operator for an unknown value and warns once (ac2)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = { load: () => configWith('Operator'), readMembers: noMembers };
    expect(issuePushPolicy('ACME-1', deps)).toBe('operator');
    expect(issuePushPolicy('ACME-1', deps)).toBe('operator');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("'Operator'");
  });

  it('returns operator when projects.yaml cannot be read (ac3)', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const load = () => {
      throw new Error('Failed to parse projects.yaml');
    };
    expect(issuePushPolicy('ACME-1', { load, readMembers: noMembers })).toBe('operator');
  });

  it('returns operator when only a member project of a spanning issue says operator (ac4)', () => {
    const config = configWith(undefined, {
      api: { name: 'api', path: '/tmp/pan-7128-api', push_policy: 'operator' },
    });
    const members: IssueMembers = {
      version: 1,
      issue: 'ACME-1',
      home: 'acme',
      members: [{ key: 'acme' }, { key: 'api' }],
    } as IssueMembers;
    expect(issuePushPolicy('ACME-1', { load: () => config, readMembers: () => members })).toBe('operator');
    expect(issuePushPolicy('ACME-1', { load: () => config, readMembers: noMembers })).toBe('agent');
  });

  it("uses the home project's policy when the membership record cannot be read", () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const readMembers = () => {
      throw new Error('the record is not valid JSON');
    };
    expect(issuePushPolicy('ACME-1', { load: () => configWith(undefined), readMembers })).toBe('agent');
    expect(issuePushPolicy('ACME-1', { load: () => configWith('operator'), readMembers })).toBe('operator');
  });

  it('returns agent when projects.yaml does not exist, since no project is registered', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const load = () => {
      throw Object.assign(new Error("ENOENT: no such file or directory, stat 'projects.yaml'"), { code: 'ENOENT' });
    };
    expect(issuePushPolicy('ACME-1', { load, readMembers: noMembers })).toBe('agent');
    expect(warn).not.toHaveBeenCalled();
  });

  it('returns agent for a missing or empty issue id, which names no project', () => {
    const deps = { load: () => configWith('operator'), readMembers: noMembers };
    expect(issuePushPolicy(undefined as unknown as string, deps)).toBe('agent');
    expect(issuePushPolicy('', deps)).toBe('agent');
  });

  it('returns agent for an issue that resolves to no project', () => {
    expect(issuePushPolicy('ZZZ-9', { load: () => configWith('operator'), readMembers: noMembers })).toBe('agent');
  });
});

describe('parsePushPolicy', () => {
  it('maps non-string values to operator', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parsePushPolicy(true, 'pan-7128-bool')).toBe('operator');
    expect(parsePushPolicy(0, 'pan-7128-zero')).toBe('operator');
  });
});

describe('resolveOperatorPushRepos', () => {
  it('lists operator project roots and their polyrepo repos, sorted', () => {
    const root = '/tmp/pan-7128-poly';
    const config: ProjectsConfig = {
      projects: {
        poly: { name: 'poly', path: root, push_policy: 'operator', workspace: { repos: [{ name: 'fe', path: 'fe' }] } },
        plain: { name: 'plain', path: '/tmp/pan-7128-plain' },
      },
    };
    expect(resolveOperatorPushRepos(() => config)).toEqual([root, join(root, 'fe')]);
  });

  it("returns 'all' when projects.yaml cannot be read (ac3)", () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const load = () => {
      throw new Error('Failed to parse projects.yaml');
    };
    expect(resolveOperatorPushRepos(load)).toBe('all');
  });
});
