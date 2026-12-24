import { fireEvent, getDefaultNormalizer, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RESOURCE_ACTION_CATALOG, RESOURCE_ACTION_IDS, type ResourceActionPreview } from '@overdeck/contracts';

import { RESOURCE_ACTIONS } from '../../lib/issueActions';
import { ResourceActionDialog } from './ResourceActionDialog';

/** PAN-5845 WI-6: the resource action confirmation dialog and its registry entries. */

function preview(overrides: Partial<ResourceActionPreview> = {}): ResourceActionPreview {
  return {
    title: 'Release all 2 finished sessions',
    confirmLabel: 'Release 2 sessions',
    items: [
      { action: 'finished-release-all', targetId: 'w1:p1', paneId: 'w1:p1', label: 'PAN-1 review session · finished · claude-opus-5  (pane w1:p1)', refusal: null, ramBytes: 500_000_000, diskBytes: null, lastActivity: null },
      { action: 'finished-release-all', targetId: 'w1:p2', paneId: 'w1:p2', label: 'PAN-2 work session · finished · claude-opus-5  (pane w1:p2)', refusal: null, ramBytes: 300_000_000, diskBytes: null, lastActivity: null },
    ],
    whatHappens: ['Frees 800 MB RAM', 'Transcripts are kept'],
    ramBytesFreed: 800_000_000,
    unmeasuredCount: 0,
    diskBytesFreed: 0,
    confirmToken: 'tok-1',
    expiresAt: '2026-12-03T12:05:00.000Z',
    ...overrides,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ResourceActionDialog', () => {
  it('renders the preview title, every target, the What happens lines, and focuses Cancel', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(preview()));
    render(<ResourceActionDialog items={[{ action: 'finished-release-all' }]} onClose={vi.fn()} />);

    expect(screen.getByText('Checking what this will do…')).toBeTruthy();
    await screen.findByText('Release all 2 finished sessions');
    expect(fetchMock).toHaveBeenCalledWith('/api/resources/actions/preview', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ items: [{ action: 'finished-release-all' }] }),
    }));
    expect(screen.getByText('2 targets')).toBeTruthy();
    // Labels keep the two spaces before "(pane …)"; match them as written.
    const exact = { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) };
    expect(screen.getByText('PAN-1 review session · finished · claude-opus-5  (pane w1:p1)', exact)).toBeTruthy();
    expect(screen.getByText('PAN-2 work session · finished · claude-opus-5  (pane w1:p2)', exact)).toBeTruthy();
    expect(screen.getByText('Frees 800 MB RAM')).toBeTruthy();
    expect(screen.getByText('Transcripts are kept')).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Cancel'));
  });

  it('shows the refusal and only a Close button when nothing can run', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(preview({
      title: 'Stop the work agent of PAN-1',
      confirmLabel: 'Stop agent',
      items: [{ action: 'agent-stop', targetId: 'w1:p1', paneId: 'w1:p1', label: 'PAN-1 work agent · idle · m  (pane w1:p1)', refusal: 'Refused: a merge run is in progress for PAN-1 (#5834)', ramBytes: null, diskBytes: null, lastActivity: null }],
      confirmToken: null,
      expiresAt: null,
    })));
    render(<ResourceActionDialog items={[{ action: 'agent-stop', target: 'w1:p1' }]} onClose={vi.fn()} />);

    await screen.findByText('Refused: a merge run is in progress for PAN-1 (#5834)');
    expect(screen.getAllByRole('button', { name: 'Close' }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Stop agent' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  it('executes the token once, then calls onDone and onClose', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(preview()))
      .mockResolvedValueOnce(json({ ok: true, items: [] }));
    const onDone = vi.fn();
    const onClose = vi.fn();
    render(<ResourceActionDialog items={[{ action: 'finished-release-all' }]} onClose={onClose} onDone={onDone} />);

    const confirm = await screen.findByRole('button', { name: 'Release 2 sessions' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onDone).toHaveBeenCalledTimes(1);
    const executeCalls = fetchMock.mock.calls.filter(([url]) => url === '/api/resources/actions/execute');
    expect(executeCalls).toHaveLength(1);
    expect(executeCalls[0]?.[1]).toMatchObject({ method: 'POST', body: JSON.stringify({ confirmToken: 'tok-1' }) });
  });

  it('stays open and lists a failed item with its error', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(preview()))
      .mockResolvedValueOnce(json({
        ok: false,
        items: [
          { action: 'finished-release-all', targetId: 'w1:p1', paneId: 'w1:p1', label: 'PAN-1 review session', outcome: 'done' },
          { action: 'finished-release-all', targetId: 'w1:p2', paneId: 'w1:p2', label: 'PAN-2 work session', outcome: 'failed', error: 'pane would not close' },
        ],
      }));
    const onDone = vi.fn();
    const onClose = vi.fn();
    render(<ResourceActionDialog items={[{ action: 'finished-release-all' }]} onClose={onClose} onDone={onDone} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Release 2 sessions' }));

    await screen.findByText('PAN-2 work session: failed: pane would not close');
    expect(screen.queryByText(/PAN-1 review session: done/)).toBeNull();
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('renders a non-pane target by its target id, without a pane id (PAN-5846)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(preview({
      title: 'Prune anonymous Docker volumes',
      confirmLabel: 'Prune volumes',
      items: [{ action: 'agent-stop', targetId: 'docker:volumes:anonymous', paneId: null, label: '12 anonymous volumes', refusal: null, ramBytes: null, diskBytes: 43_000_000_000, lastActivity: null }],
      ramBytesFreed: 0,
      diskBytesFreed: 43_000_000_000,
    })));
    render(<ResourceActionDialog items={[{ action: 'agent-stop', target: 'docker:volumes:anonymous' }]} onClose={vi.fn()} />);

    const label = await screen.findByText('12 anonymous volumes');
    const row = label.closest('li');
    expect(row?.getAttribute('data-target-id')).toBe('docker:volumes:anonymous');
    expect(row?.hasAttribute('data-pane-id')).toBe(false);
  });

  it('shows an expired-token error with a Close button', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(preview()))
      .mockResolvedValueOnce(json({ error: 'Invalid or expired confirmation token.' }, 422));
    render(<ResourceActionDialog items={[{ action: 'finished-release-all' }]} onClose={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Release 2 sessions' }));

    await screen.findByText('Invalid or expired confirmation token.');
    expect(screen.queryByRole('button', { name: 'Release 2 sessions' })).toBeNull();
  });
});

describe('RESOURCE_ACTIONS (FR-11)', () => {
  it('the catalog holds the three agent ids the seven reclaim ids and the kept volume, each verb one word after resources (PAN-5846)', () => {
    expect([...RESOURCE_ACTION_IDS]).toEqual([
      'agent-stop', 'agent-release', 'finished-release-all',
      'reclaim-docker-volumes', 'reclaim-docker-images', 'reclaim-docker-build-cache',
      'reclaim-venv', 'remove-kept-volume', 'reclaim-cache-npm', 'reclaim-cache-bun', 'reclaim-cache-uv',
    ]);
    for (const id of RESOURCE_ACTION_IDS) expect(RESOURCE_ACTION_CATALOG[id].panVerb).toMatch(/^resources [a-z-]+$/);
  });

  it('has exactly one entry per catalog id, each with the catalog pan verb', () => {
    expect(RESOURCE_ACTIONS.map((entry) => entry.key).sort()).toEqual([...RESOURCE_ACTION_IDS].sort());
    for (const entry of RESOURCE_ACTIONS) {
      expect(entry.panVerb).toBe(RESOURCE_ACTION_CATALOG[entry.key].panVerb);
      expect(entry.endpoint).toBe('/api/resources/actions/preview');
    }
  });
});
