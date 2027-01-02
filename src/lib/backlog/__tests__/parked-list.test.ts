/** PAN-7962: the label and `.pan/parked.md` give one answer to "is this issue parked?". */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrderBook } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => ({ path: null as string | null }));
vi.mock('../../issue-project-path.js', () => ({ issueProjectPath: () => home.path }));
vi.mock('../../../dashboard/server/services/issue-service-singleton.js', () => ({
  startSharedIssueService: async () => {},
  getSharedIssueService: () => ({ getIssues: () => [{ identifier: 'PAN-1', title: 'One', state: 'open', labels: [] }] }),
}));

import { decideAutonomousPlanDispatch } from '../../cloister/autonomous-plan-dispatch.js';
import { decideAutonomousWorkDispatch, gatherAutonomousWorkDispatchInput } from '../../cloister/autonomous-work-dispatch.js';
import { orderIssueStateOf } from '../../orders/merge-landing.js';
import { computeBookProgress, ensureOrderIssueStore } from '../../orders/resolver.js';
import { startableOrderItems } from '../../orders/startable.js';
import { deriveIssueState, type IssueStateFacts } from '../../overdeck/derived-issue-state.js';
import { buildClassifyLookups } from '../lookups.js';
import { isListedAsParked, parkedByAgent, parkedIssuesIn, parkedListOf, withoutAgentMark } from '../parked-list.js';
import { classifyIssue } from '../pickup.js';

let root: string;
const list = (text: string): void => writeFileSync(join(root, '.pan', 'parked.md'), text);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'parked-list-'));
  mkdirSync(join(root, '.pan'));
  home.path = root;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('parkedIssuesIn', () => {
  it.each([
    ['- PAN-1 (live check): parked until somebody can approve', ['PAN-1']],
    ['- **PAN-1** (Slack app): waits', ['PAN-1']],
    ['* pan-1: waits', ['PAN-1']],
    ['1. PAN-1 waits', ['PAN-1']],
    ['- US100: waits', ['US100']],
    ['- PAN-1, PAN-2 and PAN-3: one decision for all', ['PAN-1', 'PAN-2', 'PAN-3']],
    ['- PAN-1, PAN-2, and PAN-3: one decision for all', ['PAN-1', 'PAN-2', 'PAN-3']],
    // The real line that parked two more issues.
    ['- PAN-7675 (Slack app for everybody): parked 2026-12-29. Before that: one new installation (AC-3, after PAN-7875 and PAN-7876 are landed).', ['PAN-7675']],
    ['- PAN-1: waits for\n  PAN-2 and for PAN-3\n  - PAN-4 comes first', ['PAN-1']],
    ['- PAN-1, after PAN-2', ['PAN-1']],
    ['- ~~PAN-1~~ goes on', []],
    ['# Parked\n\nSee PAN-1.\n', []],
    ['', []],
  ])('%j parks %j', (text, expected) => {
    expect([...parkedIssuesIn(text)]).toEqual(expected);
  });
});

describe('the list of a project', () => {
  it('is read again after a change, and parks nothing without a file or a project', () => {
    expect(isListedAsParked('PAN-1')).toBe(false);
    list('- PAN-1: waits\n');
    expect(isListedAsParked('pan-1')).toBe(true);
    list('- PAN-22: waits\n');
    expect([...parkedListOf(root)]).toEqual(['PAN-22']);
    rmSync(join(root, '.pan', 'parked.md'));
    expect(isListedAsParked('PAN-22')).toBe(false);
    home.path = null;
    expect(isListedAsParked('PAN-22')).toBe(false);
  });
});

describe('one answer for every reader', () => {
  const facts = (labels: string[], parkedListed: boolean) => ({
    issueId: 'PAN-1', issueOpen: true, labels, parkedListed, specExists: true, panes: [], prMerged: false, pr: null,
  }) as unknown as IssueStateFacts;

  it.each([
    ['nothing', [], '', false],
    ['the label', ['parked'], '', true],
    ['an older label', ['needs-design'], '', true],
    ['the file', [], '- PAN-1: waits\n', true],
    ['both', ['parked'], '- PAN-1: waits\n', true],
    ['a reason of another issue', [], '- PAN-2: waits for PAN-1\n', false],
  ])('parked by %s', async (_name, labels, text, expected) => {
    list(text);
    const parkedListed = isListedAsParked('PAN-1');
    const lookups = await buildClassifyLookups(root, { labels: () => labels });
    const node = { issue: 'PAN-1', gate: 'auto' } as unknown as Parameters<typeof classifyIssue>[0];
    const work = await gatherAutonomousWorkDispatchInput('PAN-1', { getIssues: () => [{ identifier: 'PAN-1', labels }], findPlannedState: async () => null });
    const planning = { labels, parkedListed, autoPickupBacklog: true, autonomousModel: 'm', workhorses: {} } as never;
    expect({
      pickup: classifyIssue(node, lookups).parked,
      orderBook: orderIssueStateOf({ issue: 'PAN-1', open: true, labels, parkedListed, title: 'x' }).parked,
      issuePage: deriveIssueState(facts(labels, parkedListed)).state === 'parked',
      work: (decideAutonomousWorkDispatch(work) as { code?: string }).code === 'parked',
      planning: (decideAutonomousPlanDispatch(planning) as { code?: string }).code === 'parked',
    }).toEqual({ pickup: expected, orderBook: expected, issuePage: expected, work: expected, planning: expected });
  });

  it('a book item leaves the startable list when the file parks it, and comes back after it', async () => {
    await ensureOrderIssueStore();
    const at = '2026-12-29T09:00:00.000Z';
    const book = {
      id: 'book', name: 'Book', status: 'ready', settings: { laneAConcurrency: 2, posture: 'open' }, createdAt: at, updatedAt: at,
      items: [{ issue: 'PAN-1', lane: 'A', order: 1, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator' }],
    } as unknown as OrderBook;
    const startable = (): string[] => startableOrderItems({
      book, phase: 'active', states: new Map(), prerequisiteTerminal: new Map(),
      progress: computeBookProgress(book),
    });
    expect(startable()).toEqual(['PAN-1']);
    list('- PAN-1: waits\n');
    expect(startable()).toEqual([]);
    list('');
    expect(startable()).toEqual(['PAN-1']);
  });
});

describe('parkedByAgent (PAN-8472)', () => {
  const mine = '- PAN-1: waits [parked by agent conv-flywheel on 2026-03-04]';

  it.each<[string, string, string | null]>([
    ['a line with the mark', mine, 'conv-flywheel'],
    ['a line with the mark and a carriage return', `${mine}\r`, 'conv-flywheel'],
    ['a line without the mark', '- PAN-1: waits', null],
    ['one of two lines without the mark', `${mine}\n- PAN-1: my own reason`, null],
    ['a mark that does not end the line', `${mine} and more`, null],
    ['no line', '# Parked', null],
  ])('%s', (_name, text, expected) => {
    expect(parkedByAgent(text, 'pan-1')).toBe(expected);
  });

  it('a person takes the mark off their issue and off no other', () => {
    const other = '- PAN-2: waits [parked by agent conv-flywheel on 2026-03-04]';
    expect(withoutAgentMark(`${mine}\n${other}`, 'PAN-1')).toBe(`- PAN-1: waits\n${other}`);
  });
});
