import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { StrictMode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PhoneConfirmSheet, phoneListPhase, PhoneListState, PhoneRow, PhoneSheet } from '../PhonePrimitives';

// PAN-7942: the shared parts of the phone screens. The look, 320 px and the browser's own Back are in
// tests/pan-7942-phone-themes.spec.ts.

/** The browser's Back: the entry of the sheet is left, then `popstate` fires. */
function back() {
  window.history.replaceState(null, '');
  window.dispatchEvent(new PopStateEvent('popstate'));
}

const tick = () => act(() => vi.advanceTimersByTimeAsync(0));

beforeEach(() => {
  vi.useFakeTimers();
  window.history.replaceState(null, '', '/m');
});
afterEach(async () => {
  await tick();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function Harness({ onClosed = () => {} }: { onClosed?: () => void }) {
  const [open, setOpen] = useState<'first' | 'second' | null>(null);
  return (
    <>
      <button type="button" onClick={() => setOpen('first')}>Open</button>
      {open === 'first' && (
        <PhoneSheet title="First" onClose={() => { onClosed(); setOpen(null); }}>
          <button type="button" onClick={() => setOpen('second')}>Next sheet</button>
        </PhoneSheet>
      )}
      {open === 'second' && <PhoneSheet title="Second" onClose={() => setOpen(null)}>text</PhoneSheet>}
    </>
  );
}

async function openHarness(onClosed?: () => void) {
  render(<StrictMode><Harness onClosed={onClosed} /></StrictMode>);
  const opener = screen.getByRole('button', { name: 'Open' });
  opener.focus();
  fireEvent.click(opener);
  await tick();
  return opener;
}

describe('PhoneSheet', () => {
  it('ac1: Back closes the sheet once and gives the focus back to its opener', async () => {
    const push = vi.spyOn(window.history, 'pushState');
    const leave = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    const onClosed = vi.fn();
    const opener = await openHarness(onClosed);
    expect(push).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog', { name: 'First' })).toContainElement(document.activeElement as HTMLElement);

    act(back);
    act(() => { window.dispatchEvent(new PopStateEvent('popstate')); });
    await tick();
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(opener);
    // Back already left the sheet's entry: leaving once more would leave the page.
    expect(leave).not.toHaveBeenCalled();
  });

  it('takes its history entry away when Close ends it', async () => {
    const leave = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    const opener = await openHarness();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await tick();
    expect(leave).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);
  });

  it('uses one history entry for a sheet that opens the next one', async () => {
    const push = vi.spyOn(window.history, 'pushState');
    const leave = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    await openHarness();
    fireEvent.click(screen.getByRole('button', { name: 'Next sheet' }));
    await tick();
    expect(screen.getByRole('dialog', { name: 'Second' })).toBeInTheDocument();
    expect(push).toHaveBeenCalledTimes(1);
    expect(leave).not.toHaveBeenCalled();
    act(back);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('stays when it must be answered: no Close, no Escape, no history entry', async () => {
    const push = vi.spyOn(window.history, 'pushState');
    const onClose = vi.fn();
    render(<PhoneSheet title="Allow?" closable={false} onClose={onClose}><button type="button">Allow</button></PhoneSheet>);
    await tick();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();
  });

  it('adds no history entry on a desktop page', async () => {
    window.history.replaceState(null, '', '/issues');
    const push = vi.spyOn(window.history, 'pushState');
    await openHarness();
    expect(push).not.toHaveBeenCalled();
  });
});

describe('PhoneConfirmSheet', () => {
  it('does nothing until its named action is pressed', () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(<PhoneConfirmSheet title="Forget desk?" consequence="You pair it again." action="Forget this machine" onConfirm={onConfirm} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Forget this machine' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe('PhoneRow', () => {
  it('ac1: shows the whole title before its details', () => {
    render(<PhoneRow title="A long title" meta="details" age="2h" onOpen={() => {}} />);
    const row = screen.getByRole('button');
    expect(row.textContent).toBe('A long titledetails2h');
    expect(screen.getByText('A long title')).not.toHaveClass('truncate');
  });
});

function List({ read }: { read: () => Promise<string[]> }) {
  const query = useQuery({ queryKey: ['list'], queryFn: read, retry: false, staleTime: 0 });
  const rows = query.data ?? [];
  const phase = phoneListPhase(query, rows.length);
  if (phase === 'ready') return <ul>{rows.map((row) => <li key={row}>{row}</li>)}</ul>;
  return (
    <PhoneListState phase={phase} loading="Loading rows…" empty={{ title: 'No rows.' }} error={{ title: 'Couldn’t load the rows.' }}
      retry="Load the rows again" retrying={query.isFetching} onRetry={() => void query.refetch()} />
  );
}

describe('PhoneListState', () => {
  const show = (read: () => Promise<string[]>, client = new QueryClient()) =>
    render(<QueryClientProvider client={client}><List read={read} /></QueryClientProvider>);

  it('ac1: a read that runs never says the list is empty, also with an old empty answer', async () => {
    const client = new QueryClient();
    client.setQueryData(['list'], []);
    let answer!: (rows: string[]) => void;
    show(() => new Promise((resolve) => { answer = resolve; }), client);
    await tick();
    expect(screen.getByRole('status')).toHaveTextContent('Loading rows…');
    expect(screen.queryByText('No rows.')).not.toBeInTheDocument();
    answer([]);
    await tick();
    expect(screen.getByText('No rows.')).toBeInTheDocument();
  });

  it('ac1: an error names its action, and a retry keeps the button and the focus', async () => {
    let fail!: (error: Error) => void;
    let answer!: (rows: string[]) => void;
    const read = vi.fn(() => new Promise<string[]>((resolve, reject) => { answer = resolve; fail = reject; }));
    show(read);
    await tick();
    fail(new Error('no'));
    await tick();
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t load the rows.');
    const retry = screen.getByRole('button', { name: 'Load the rows again' });
    retry.focus();
    fireEvent.click(retry);
    await tick();
    expect(document.activeElement).toBe(retry);
    expect(retry).toHaveTextContent('Trying again…');
    fireEvent.click(retry);
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('No rows.')).not.toBeInTheDocument();
    answer(['one']);
    await tick();
    expect(screen.getByText('one')).toBeInTheDocument();
  });

  it('an empty answer that is still fresh is shown at once', () => {
    expect(phoneListPhase({ dataUpdatedAt: 5, errorUpdatedAt: 0, isError: false, isFetching: false, isFetchedAfterMount: false }, 0)).toBe('empty');
  });
});
