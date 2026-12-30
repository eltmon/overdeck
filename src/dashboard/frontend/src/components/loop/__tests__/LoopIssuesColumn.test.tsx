/**
 * PAN-6143 (WI-5) — the Loop page's Issues column.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { Issue } from '../../../types';
import type { LoopIssueGroup, LoopIssueRow } from '../../../lib/loop/groups';
import type { SimpleIssueDerivation } from '../../../lib/simple/derive';
import { useAddProjectDialog } from '../../project/new/addProjectDialogStore';
import { LoopIssuesColumn, type LoopIssuesColumnProps } from '../LoopIssuesColumn';

function row(id: string, group: LoopIssueGroup, issue: Partial<Issue> = {}, extra: Partial<LoopIssueRow> = {}): LoopIssueRow {
  const derivation = {
    issue: { id, identifier: id, title: `Title of ${id}`, status: 'Todo', priority: 3, labels: [], url: '', createdAt: '', updatedAt: '', ...issue } as Issue,
    pipelineState: 'generic',
    display: { title: group === 'progress' ? 'Building' : 'Not started' },
    agents: [],
    agentStuck: false,
    reviewStuck: false,
    prUrl: null,
    planned: issue.hasPlan === true,
  } as unknown as SimpleIssueDerivation;
  return { derivation, group, projectKey: 'overdeck', ...extra };
}

function groups(over: Partial<Record<LoopIssueGroup, LoopIssueRow[]>> = {}): Record<LoopIssueGroup, LoopIssueRow[]> {
  return { needs: [], progress: [], todo: [], backlog: [], ...over };
}

function renderColumn(props: Partial<LoopIssuesColumnProps> = {}) {
  const handlers = { onSelect: vi.fn(), onOpen: vi.fn(), onStart: vi.fn(), onAnswer: vi.fn(), onGotoPr: vi.fn() };
  render(<LoopIssuesColumn groups={groups()} focused selectedKey={null} starting={null} {...handlers} {...props} />);
  return handlers;
}

function backlogRows(): HTMLElement[] {
  return screen.queryAllByTestId('loop-issue-row').filter((el) => el.dataset.group === 'backlog');
}

afterEach(() => {
  useAddProjectDialog.getState().hide();
});

describe('LoopIssuesColumn', () => {
  it('marks the Needs you group, and only that one, while a project is missing (PAN-7255)', () => {
    renderColumn({ groups: groups({ progress: [row('PAN-2', 'progress')] }), gaps: { waiting: [{ key: 'a', name: 'Alpha' }], failed: [], old: [], unreadable: [] } });
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'Needs you–answer in the queue', 'In progress1an agent is on it', 'Todo0planned or marked ready', 'Backlog0most important first',
    ]);
  });

  it('renders the four groups with their counts', () => {
    renderColumn({
      groups: groups({
        needs: [row('PAN-1', 'needs', {}, { ask: 'Which database?', queueKey: 'agent:a' })],
        progress: [row('PAN-2', 'progress'), row('PAN-3', 'progress')],
        todo: [row('PAN-4', 'todo')],
        backlog: [row('PAN-5', 'backlog'), row('PAN-6', 'backlog'), row('PAN-7', 'backlog')],
      }),
    });

    const headings = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(headings).toEqual([
      'Needs you1answer in the queue',
      'In progress2an agent is on it',
      'Todo1planned or marked ready',
      'Backlog3most important first',
    ]);
    expect(within(screen.getByTestId('loop-col-0')).getByRole('heading', { level: 2 }).textContent).toContain('7');
    expect(screen.getByText('Which database?')).toBeTruthy();
    // PAN-8028: the word of the issue comes first, also beside a question.
    expect(screen.getAllByTestId('loop-issue-row').map((el) => el.textContent)).toEqual(expect.arrayContaining([
      expect.stringMatching(/·Not startedWhich database\?/), expect.stringMatching(/·Building/),
    ]));
  });

  it('calls onStart with the row when Start is clicked', () => {
    const todo = row('PAN-4', 'todo', { hasPlan: true });
    const { onStart } = renderColumn({ groups: groups({ todo: [todo] }) });

    fireEvent.click(screen.getByRole('button', { name: /Start/ }));

    expect(onStart).toHaveBeenCalledWith(todo);
  });

  it('an issue without a plan offers Plan and start… (PAN-8025)', () => {
    renderColumn({ groups: groups({ todo: [row('PAN-4', 'todo', { hasPlan: true })], backlog: [row('PAN-5', 'backlog')] }) });

    expect(screen.getAllByRole('button', { name: /start/i }).map((button) => button.textContent)).toEqual(['StartS', 'Plan and start…S']);
  });

  it('an epic has no start, with a plan or without one (PAN-8078)', () => {
    renderColumn({ groups: groups({ todo: [row('PAN-4', 'todo', { hasPlan: true, labels: ['epic'] })], backlog: [row('PAN-5', 'backlog', { title: '[EPIC] Maps' })] }) });
    expect(screen.getAllByTestId('loop-issue-row')).toHaveLength(2);
    expect(screen.queryByTestId('loop-start')).toBeNull();
  });

  it('offers Answer on a Needs-you row and PR on an in-progress row with a PR', () => {
    const progress = row('PAN-2', 'progress');
    (progress.derivation as { prUrl: string | null }).prUrl = 'https://github.com/eltmon/overdeck/pull/9';
    const { onAnswer, onGotoPr } = renderColumn({
      groups: groups({ needs: [row('PAN-1', 'needs', {}, { queueKey: 'agent:a' })], progress: [progress] }),
    });

    fireEvent.click(screen.getByRole('button', { name: /Answer/ }));
    fireEvent.click(screen.getByRole('button', { name: /PR/ }));

    expect(onAnswer).toHaveBeenCalledWith('agent:a');
    expect(onGotoPr).toHaveBeenCalledWith('PAN-2');
    expect(screen.queryByRole('button', { name: /Start/ })).toBeNull();
  });

  it('opens the issue when its title is clicked', () => {
    const { onOpen } = renderColumn({ groups: groups({ backlog: [row('PAN-5', 'backlog')] }) });
    fireEvent.click(screen.getByRole('button', { name: 'Title of PAN-5' }));
    expect(onOpen).toHaveBeenCalledWith('PAN-5');
  });

  it('shows 50 backlog rows, then Show 10 more reveals 60', () => {
    const backlog = Array.from({ length: 60 }, (_, i) => row(`PAN-${100 + i}`, 'backlog'));
    renderColumn({ groups: groups({ backlog }) });

    expect(backlogRows()).toHaveLength(50);
    fireEvent.click(screen.getByRole('button', { name: 'Show 10 more' }));
    expect(backlogRows()).toHaveLength(60);
    expect(screen.queryByRole('button', { name: /Show \d+ more/ })).toBeNull();
  });

  it('shows 10 todo rows, then 25 more each press', () => {
    const todo = Array.from({ length: 40 }, (_, i) => row(`PAN-${100 + i}`, 'todo'));
    renderColumn({ groups: groups({ todo }) });

    expect(screen.getAllByTestId('loop-issue-row')).toHaveLength(10);
    fireEvent.click(screen.getByRole('button', { name: 'Show 25 more' }));
    expect(screen.getAllByTestId('loop-issue-row')).toHaveLength(35);
    fireEvent.click(screen.getByRole('button', { name: 'Show 5 more' }));
    expect(screen.getAllByTestId('loop-issue-row')).toHaveLength(40);
  });

  it('filters the backlog by id, title or label, ignoring case', () => {
    renderColumn({
      groups: groups({
        backlog: [
          row('PAN-1', 'backlog', { title: 'Fix StoreKit receipts' }),
          row('PAN-2', 'backlog', { title: 'Other', labels: ['storekit'] }),
          row('STORE-3', 'backlog', { title: 'Third' }),
          row('PAN-4', 'backlog', { title: 'Unrelated', labels: ['bug'] }),
        ],
      }),
    });

    fireEvent.change(screen.getByLabelText('Filter the backlog'), { target: { value: 'storekit' } });
    expect(backlogRows().map((el) => el.dataset.issue)).toEqual(['PAN-1', 'PAN-2']);

    fireEvent.change(screen.getByLabelText('Filter the backlog'), { target: { value: 'store-' } });
    expect(backlogRows().map((el) => el.dataset.issue)).toEqual(['STORE-3']);
  });

  it('marks the selected row', () => {
    renderColumn({ groups: groups({ backlog: [row('PAN-1', 'backlog'), row('PAN-2', 'backlog')] }), selectedKey: 'PAN-2' });
    expect(backlogRows().map((el) => el.getAttribute('aria-selected'))).toEqual(['false', 'true']);
  });

  it('shows No issues yet with Add a project and Clone from GitHub when every group is empty', () => {
    renderColumn();

    expect(screen.getByText('No issues yet')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add a project' }));
    expect(useAddProjectDialog.getState()).toMatchObject({ open: true, mode: 'new' });
    fireEvent.click(screen.getByRole('button', { name: 'Clone from GitHub' }));
    expect(useAddProjectDialog.getState()).toMatchObject({ open: true, mode: 'clone' });
  });
});
