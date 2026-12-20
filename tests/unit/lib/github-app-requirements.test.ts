import { describe, expect, it } from 'vitest';
import {
  accessSatisfies,
  eventsFor,
  GITHUB_APP_EVENTS,
  GITHUB_APP_PERMISSIONS,
  permissionsFor,
} from '../../../src/lib/github-app-requirements.js';

const names = (rows: readonly { name: string }[]) => rows.map((row) => row.name);

describe('the GitHub App requirements list', () => {
  it('holds the permissions of the PRD table, in order', () => {
    expect(GITHUB_APP_PERMISSIONS.map(({ name, access, tier }) => [name, access, tier])).toEqual([
      ['metadata', 'read', 'required'],
      ['pull_requests', 'write', 'required'],
      ['contents', 'write', 'required'],
      ['checks', 'write', 'required'],
      ['statuses', 'write', 'required'],
      ['issues', 'write', 'required'],
      ['actions', 'read', 'required'],
      ['workflows', 'write', 'optional'],
      ['deployments', 'read', 'optional'],
    ]);
  });

  it('holds the events of the PRD table, in order', () => {
    expect(GITHUB_APP_EVENTS.map(({ name, permission, tier }) => [name, permission, tier])).toEqual([
      ['pull_request', 'pull_requests', 'required'],
      ['pull_request_review', 'pull_requests', 'required'],
      ['pull_request_review_comment', 'pull_requests', 'required'],
      ['pull_request_review_thread', 'pull_requests', 'required'],
      ['check_run', 'checks', 'required'],
      ['check_suite', 'checks', 'required'],
      ['status', 'statuses', 'required'],
      ['workflow_run', 'actions', 'required'],
      ['push', 'contents', 'required'],
      ['issues', 'issues', 'required'],
      ['issue_comment', 'issues', 'required'],
      ['deployment_status', 'deployments', 'optional'],
    ]);
  });

  it('names each row once', () => {
    expect(new Set(names(GITHUB_APP_PERMISSIONS)).size).toBe(GITHUB_APP_PERMISSIONS.length);
    expect(new Set(names(GITHUB_APP_EVENTS)).size).toBe(GITHUB_APP_EVENTS.length);
  });

  it('lists the permission of every event with at least the tier of the event', () => {
    for (const event of GITHUB_APP_EVENTS) {
      const permission = GITHUB_APP_PERMISSIONS.find(({ name }) => name === event.permission);
      expect(permission, event.name).toBeDefined();
      if (event.tier === 'required') expect(permission?.tier, event.name).toBe('required');
    }
  });

  it('gives every row a label and a one-sentence reason that fits a docs table cell', () => {
    for (const row of [...GITHUB_APP_PERMISSIONS, ...GITHUB_APP_EVENTS]) {
      expect(row.label, row.name).not.toBe('');
      expect(row.reason, row.name).toMatch(/^[A-Z][^|{}<>\n]+\.$/);
    }
  });

  it('lists every event the webhook route handles', () => {
    const handled = [
      'workflow_run', 'push', 'check_suite', 'check_run', 'pull_request', 'pull_request_review',
      'pull_request_review_comment', 'pull_request_review_thread', 'issue_comment', 'status', 'issues',
      'deployment_status',
    ];
    expect(names(GITHUB_APP_EVENTS).sort()).toEqual(handled.sort());
  });
});

describe('accessSatisfies', () => {
  it.each([
    ['admin', 'write', true],
    ['write', 'write', true],
    ['read', 'write', false],
    ['none', 'write', false],
    [undefined, 'write', false],
    ['admin', 'read', true],
    ['write', 'read', true],
    ['read', 'read', true],
    ['none', 'read', false],
    [undefined, 'read', false],
  ] as const)('granted %s, needed %s: %s', (granted, needed, expected) => {
    expect(accessSatisfies(granted, needed)).toBe(expected);
  });
});

describe('rows by feature', () => {
  it('gives merge exactly pull_requests and contents, both write', () => {
    expect(permissionsFor('merge').map(({ name, access }) => [name, access])).toEqual([
      ['pull_requests', 'write'],
      ['contents', 'write'],
    ]);
  });

  it('gives delegation only issues, with its two events', () => {
    expect(names(permissionsFor('delegation'))).toEqual(['issues']);
    expect(names(eventsFor('delegation'))).toEqual(['issues', 'issue_comment']);
  });

  it('gives the state store its eight events', () => {
    expect(names(eventsFor('state-store'))).toEqual([
      'pull_request', 'pull_request_review', 'check_run', 'check_suite', 'status', 'workflow_run', 'push', 'issues',
    ]);
  });
});
