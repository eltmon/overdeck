/**
 * PAN-6605 WI-6: a Rally ticket is read from Rally with only RALLY_API_KEY in ~/.overdeck.env: there is
 * no `[trackers.rally]` section and Linear is the primary tracker. `fetch` is the stub, so a request to
 * any other host shows. HOME and OVERDECK_HOME are temp directories, set before the modules load.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => {
  const path = `${process.env['TMPDIR'] ?? '/tmp'}/pan-6605-rally-${process.pid}-${Date.now()}`;
  process.env['HOME'] = path;
  process.env['OVERDECK_HOME'] = `${path}/.overdeck`;
  for (const name of ['RALLY_API_KEY', 'RALLY_SERVER', 'RALLY_WORKSPACE', 'GITHUB_REPOS']) delete process.env[name];
  return path;
});

mkdirSync(join(home, '.overdeck'), { recursive: true });
writeFileSync(join(home, '.overdeck.env'), 'LINEAR_API_KEY=lin_key\nRALLY_API_KEY="_rally"\nRALLY_WORKSPACE=/workspace/1\n');
writeFileSync(join(home, '.overdeck', 'config.toml'), '[trackers]\nprimary = "linear"\n\n[trackers.linear]\ntype = "linear"\n');
writeFileSync(join(home, '.overdeck', 'projects.yaml'), `projects:
  shop:
    name: Shop
    path: ${home}/shop
    tracker: rally
    rally_project: /project/7
    issue_prefixes: [F, US, DE, TA, TC]
    auto_merge_default: auto
`);

const { readIssueFromTracker } = await import('../overdeck/derived-issue-state.js');
const { isAutoMergeEligible, issueHoldsForUat } = await import('../cloister/auto-merge-eligibility.js');
const { getTrackerContext } = await import('../cloister/work-agent-prompt.js');
const { fetchIssueForAutoStart } = await import('../../cli/commands/start.js');

const story = {
  FormattedID: 'US100', Name: 'Add a basket', Description: 'Shoppers keep items.', ScheduleState: 'In-Progress',
  Tags: { _tagsNameArray: [{ Name: 'hold-for-uat' }] }, _type: 'HierarchicalRequirement',
};
const fetchStub = vi.fn();
const hosts = () => [...new Set(fetchStub.mock.calls.map(([url]) => new URL(String(url)).host))];
const answer = (rows: unknown[]) => new Response(JSON.stringify({ QueryResult: { Results: rows, TotalResultCount: rows.length, Errors: [], Warnings: [] } }));

beforeEach(() => {
  fetchStub.mockReset();
  // Rally matches the number only, so a query for US100 can also answer DE100.
  fetchStub.mockImplementation(async () => answer([{ ...story, FormattedID: 'DE100', Name: 'Other' }, story]));
  vi.stubGlobal('fetch', fetchStub);
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

describe('a Rally ticket with RALLY_API_KEY only in ~/.overdeck.env (PAN-6605)', () => {
  it('gives its state, title and labels', async () => {
    await expect(readIssueFromTracker('US100')).resolves.toEqual({
      open: true, labels: ['hold-for-uat'], title: 'Add a basket', status: 'In-Progress',
    });
    const [url, init] = fetchStub.mock.calls[0]!;
    expect(new URL(String(url)).searchParams.get('workspace')).toBe('/workspace/1');
    expect(init.headers).toMatchObject({ ZSESSIONID: '_rally' });
    expect(hosts()).toEqual(['rally1.rallydev.com']);
  });

  it('is unknown, and Linear is not asked, when Rally does not answer', async () => {
    fetchStub.mockImplementation(async () => new Response('down', { status: 503 }));

    await expect(readIssueFromTracker('US100')).resolves.toBeNull();
    expect(hosts()).toEqual(['rally1.rallydev.com']);
  });

  it('gives its labels to the automatic merge, and hold-for-uat blocks it', async () => {
    await expect(issueHoldsForUat('US100', { auto_merge_default: 'auto' }, false, { strict: true })).resolves.toBe(true);
    const deps = { readiness: async () => ({ ready: true as const }), isGlobalUatRequired: () => false, isTrainOn: () => false, droppedFromBatch: () => false };
    await expect(isAutoMergeEligible('US100', deps)).resolves.toEqual({ eligible: false, reason: 'held for UAT (auto-merge toggled off)' });

    fetchStub.mockImplementation(async () => answer([{ ...story, Tags: { _tagsNameArray: [] } }]));
    await expect(isAutoMergeEligible('US100', deps)).resolves.toEqual({ eligible: true });
    expect(hosts()).toEqual(['rally1.rallydev.com']);
  });

  it('gives its title, description and link to pan start', async () => {
    await expect(fetchIssueForAutoStart('US100')).resolves.toEqual({
      issueId: 'US100', title: 'Add a basket', body: 'Shoppers keep items.',
      url: expect.stringMatching(/^https:\/\/rally1\.rallydev\.com\/#\/detail\/hierarchicalrequirement\//),
    });
    expect(hosts()).toEqual(['rally1.rallydev.com']);
  });

  it('gives its state and its own comments to the work agent prompt', async () => {
    const rows = [{ ...story, FormattedID: 'DE100', Discussion: { _ref: '/other' } }, { ...story, Discussion: { _ref: '/mine' } }];
    fetchStub.mockImplementation(async (url: unknown) => {
      const target = new URL(String(url));
      if (!target.pathname.endsWith('/conversationpost')) return answer(rows);
      const mine = target.searchParams.get('query')?.includes('/mine');
      return answer([{ ObjectID: 1, Text: mine ? 'Use the new cart.' : 'Wrong ticket.', User: { _refObjectName: 'Sam' }, CreationDate: '2026-12-01T00:00:00Z' }]);
    });

    await expect(getTrackerContext('US100', join(home, 'shop'))).resolves.toContain('Use the new cart.');
    await expect(getTrackerContext('US100', join(home, 'shop'))).resolves.toContain('**Current state:** In-Progress');
    expect(hosts()).toEqual(['rally1.rallydev.com']);
  });
});
