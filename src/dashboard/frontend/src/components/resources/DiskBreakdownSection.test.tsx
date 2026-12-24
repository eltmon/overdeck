import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { DiskBreakdownEntry, DiskBreakdownSnapshot } from '@overdeck/contracts';

import type { ReclaimCandidate, ResourceStack } from '../../types';
import { DiskBreakdownSection } from './DiskBreakdownSection';

/** PAN-5846 WI-6: the Disk breakdown and reclaim section. */

const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const GB = 1e9;

function entry(overrides: Partial<DiskBreakdownEntry> & Pick<DiskBreakdownEntry, 'id' | 'kind'>): DiskBreakdownEntry {
  return {
    label: overrides.id,
    path: null,
    bytes: 1 * GB,
    newestChange: null,
    measuredAt: '2026-12-03T11:42:00.000Z',
    stale: false,
    protected: false,
    protectedReason: null,
    actionId: null,
    issueId: null,
    closedIssue: false,
    reclaimBytes: null,
    count: null,
    nodeModulesBytes: null,
    venvBytes: null,
    ...overrides,
  };
}

function breakdown(entries: DiskBreakdownEntry[], overrides: Partial<DiskBreakdownSnapshot> = {}): DiskBreakdownSnapshot {
  const measuredBytes = entries.filter((item) => item.kind !== 'venv').reduce((sum, item) => sum + item.bytes, 0);
  return {
    filesystem: { path: '/home/u/.overdeck', mount: '/', totalBytes: 832 * GB, usedBytes: measuredBytes, freeBytes: 20 * GB, usedPercent: 97, measuredAt: '2026-12-03T12:00:00.000Z' },
    entries,
    measuredBytes,
    reclaimableBytes: entries.reduce((sum, item) => sum + (item.actionId ? item.reclaimBytes ?? 0 : 0), 0),
    collectors: {
      filesystem: { ok: true, error: null, lastReadAt: '2026-12-03T12:00:00.000Z' },
      docker: { ok: true, error: null, lastReadAt: '2026-12-03T12:00:00.000Z' },
    },
    updatedAt: '2026-12-03T12:00:00.000Z',
    ...overrides,
  };
}

const claude = entry({
  id: 'protected:claude-projects', kind: 'protected', label: 'Claude Code conversations', path: '/home/u/.claude/projects', bytes: 200 * GB,
  protected: true, protectedReason: 'Conversation history. Overdeck never deletes it.',
});
const volumes = entry({
  id: 'docker:volumes-anonymous', kind: 'docker', label: 'Docker anonymous volumes', bytes: 43 * GB,
  actionId: 'reclaim-docker-volumes', reclaimBytes: 43 * GB, count: 12,
});
const venv = entry({
  id: 'venv:/w/feature-pan-1/.venv', kind: 'venv', label: 'PAN-1 .venv', path: '/w/feature-pan-1/.venv', bytes: 1.2 * GB,
  issueId: 'PAN-1', closedIssue: true, actionId: 'reclaim-venv', reclaimBytes: 1.1 * GB,
});

function rowOf(rowId: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(`[data-row-id="${rowId}"]`);
  if (!row) throw new Error(`no row ${rowId}`);
  return row;
}

describe('DiskBreakdownSection (PAN-5846)', () => {
  it('shows Measuring disk… before the first breakdown', () => {
    render(<DiskBreakdownSection breakdown={null} now={NOW} />);
    expect(screen.getByRole('heading', { name: 'Disk breakdown and reclaim' })).toBeTruthy();
    expect(screen.getByText('Measuring disk…')).toBeTruthy();
    expect(screen.queryByText(/Reclaimable now/)).toBeNull();
  });

  it('renders a protected largest entry with its reason and no action button', () => {
    render(<DiskBreakdownSection breakdown={breakdown([claude, volumes])} now={NOW} />);
    const row = rowOf('disk:protected:claude-projects');
    expect(document.querySelector('li[data-row-id]')).toBe(row);
    const lock = within(row).getByText('Protected');
    expect(lock.closest('[data-protected]')?.getAttribute('title')).toBe('Conversation history. Overdeck never deletes it.');
    expect(row.querySelector('button[data-action]')).toBeNull();
    expect(within(row).getByText('~/.claude/projects')).toBeTruthy();
  });

  it('sends the reclaim item through onAction: a .venv by its entry id, a Docker prune with no target', () => {
    const onAction = vi.fn();
    render(<DiskBreakdownSection breakdown={breakdown([claude, volumes, venv])} onAction={onAction} now={NOW} />);

    fireEvent.click(within(rowOf('disk:venv:/w/feature-pan-1/.venv')).getByRole('button', { name: 'Delete .venv' }));
    expect(onAction).toHaveBeenLastCalledWith([{ action: 'reclaim-venv', target: 'venv:/w/feature-pan-1/.venv' }]);

    fireEvent.click(screen.getByRole('button', { name: 'Prune anonymous volumes' }));
    expect(onAction).toHaveBeenLastCalledWith([{ action: 'reclaim-docker-volumes' }]);
    expect(within(rowOf('disk:venv:/w/feature-pan-1/.venv')).getByText('closed issue')).toBeTruthy();
  });

  it('shows the reclaimable summary against used bytes, and without them before df reads', () => {
    const { rerender } = render(<DiskBreakdownSection breakdown={breakdown([claude, volumes])} now={NOW} />);
    expect(screen.getByText('Reclaimable now: 43.0 GB of 243.0 GB used')).toBeTruthy();
    expect(screen.getByText('2 entries cover 243.0 GB')).toBeTruthy();

    rerender(<DiskBreakdownSection breakdown={breakdown([claude, volumes], { filesystem: null })} now={NOW} />);
    expect(screen.getByText('Reclaimable now: 43.0 GB')).toBeTruthy();
  });

  it('lists the volumes kept after a clean-up on their own, the next date first, and offers to remove one now (PAN-7308)', () => {
    const onAction = vi.fn();
    const kept = (name: string, keptUntil: string | null) => entry({
      id: `docker:volume-kept:${name}`, kind: 'docker', label: `Postgres data · ${name}`, bytes: 90e6, issueId: 'ABC-1', actionId: 'remove-kept-volume', reclaimBytes: 90e6, keptUntil,
    });
    render(<DiskBreakdownSection breakdown={breakdown([claude, kept('never', null), kept('late', '2026-12-31T12:00:00Z'), kept('soon', '2026-12-28T12:00:00Z')])} onAction={onAction} now={NOW} />);
    const list = screen.getByRole('heading', { name: 'Kept after a clean-up' }).parentElement!;
    expect(within(list).getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      expect.stringMatching(/^ABC-1 · Postgres data · soon90 MB.*until .*28/), expect.stringMatching(/^ABC-1 · Postgres data · late/), expect.stringMatching(/never.*until you remove it/),
    ]);
    expect(document.querySelectorAll('[data-row-id="disk:docker:volume-kept:soon"]')).toHaveLength(1);
    fireEvent.click(within(list).getAllByRole('button', { name: 'Remove now' })[0]!);
    expect(onAction).toHaveBeenLastCalledWith([{ action: 'remove-kept-volume', target: 'docker:volume-kept:soon' }]);
  });

  it('folds open-issue worktrees into one row whose toggle reveals them', () => {
    const open = [1, 2, 3].map((n) => entry({
      id: `workspace:/w/feature-pan-${n + 10}`, kind: 'workspace', label: `PAN-${n + 10} workspace`, path: `/w/feature-pan-${n + 10}`,
      issueId: `PAN-${n + 10}`, nodeModulesBytes: 500e6,
    }));
    render(<DiskBreakdownSection breakdown={breakdown([claude, ...open])} now={NOW} />);

    const toggle = screen.getByRole('button', { name: /Workspaces of open issues \(3\)/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('PAN-11 workspace')).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    for (const n of [11, 12, 13]) expect(screen.getByText(`PAN-${n} workspace`)).toBeTruthy();
    expect(screen.getByText('/w/feature-pan-11 · node_modules 500 MB')).toBeTruthy();
    expect(within(rowOf('disk:open-workspaces')).getByText('open issues')).toBeTruthy();
  });

  it('draws Everything else on the mount only when the unmeasured gap is over 2% of used', () => {
    const measured = breakdown([claude, volumes]);
    const used = (gapFraction: number) => ({ ...measured.filesystem!, usedBytes: Math.round(measured.measuredBytes / (1 - gapFraction)) });

    const { rerender } = render(<DiskBreakdownSection breakdown={{ ...measured, filesystem: used(0.1) }} now={NOW} />);
    expect(screen.getByText('Everything else on /')).toBeTruthy();
    expect(within(rowOf('disk:everything-else')).getByText('not measured')).toBeTruthy();

    rerender(<DiskBreakdownSection breakdown={{ ...measured, filesystem: used(0.01) }} now={NOW} />);
    expect(screen.queryByText('Everything else on /')).toBeNull();
  });

  it('tags a stale Docker row with its last read time and shows no prune on it', () => {
    const stale = { ...volumes, stale: true, actionId: null, reclaimBytes: null };
    render(<DiskBreakdownSection breakdown={breakdown([stale])} now={NOW} />);
    const row = rowOf('disk:docker:volumes-anonymous');
    expect(within(row).getByText('last read 11:42')).toBeTruthy();
    expect(within(row).getByText('no reclaim action')).toBeTruthy();
  });

  it('shows the largest 26 of 30 rows until Show all 30', () => {
    const many = Array.from({ length: 30 }, (_, index) => entry({ id: `cache:c${index}`, kind: 'cache', label: `cache ${index}`, bytes: (100 - index) * 1e6 }));
    render(<DiskBreakdownSection breakdown={breakdown(many)} now={NOW} />);
    expect(document.querySelectorAll('li[data-row-id^="disk:cache:"]')).toHaveLength(26);

    fireEvent.click(screen.getByRole('button', { name: 'Show all 30' }));
    expect(document.querySelectorAll('li[data-row-id^="disk:cache:"]')).toHaveLength(30);
    expect(screen.getByRole('button', { name: 'Show the largest 26' })).toBeTruthy();
  });

  it('lists closed-issue stacks with Tear down for the matching stack only', () => {
    const onTeardown = vi.fn();
    const candidates: ReclaimCandidate[] = [
      { kind: 'stack', label: 'PAN-7 stack', why: 'closed', ramBytes: 300e6, diskBytes: 2 * GB, action: 'POST /api/resources/stacks/PAN-7/teardown-estimate', issueId: 'PAN-7' },
      { kind: 'stack', label: 'PAN-8 stack', why: 'closed', ramBytes: 0, diskBytes: GB, action: 'POST /x', issueId: 'PAN-8' },
    ];
    const stack = { id: 'stack-7', issueId: 'PAN-7', composeProject: 'overdeck-feature-pan-7' } as ResourceStack;
    render(<DiskBreakdownSection breakdown={breakdown([claude])} stackCandidates={candidates} stacks={[stack]} onTeardown={onTeardown} now={NOW} />);

    expect(screen.getByText('Closed-issue Docker stacks')).toBeTruthy();
    expect(within(rowOf('disk-stack:PAN-8')).queryByRole('button', { name: 'Tear down' })).toBeNull();
    fireEvent.click(within(rowOf('disk-stack:PAN-7')).getByRole('button', { name: 'Tear down' }));
    expect(onTeardown).toHaveBeenCalledWith(stack);
  });
});
