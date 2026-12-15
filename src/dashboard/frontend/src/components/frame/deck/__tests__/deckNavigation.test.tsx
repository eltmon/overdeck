import { describe, expect, it, vi } from 'vitest';
import { render, renderHook, screen, fireEvent } from '@testing-library/react';
import {
  TestDeckNavigationProvider,
  useDeckNavigation,
  type DeckNavigationCall,
} from '../deckNavigation';

describe('useDeckNavigation', () => {
  it('throws outside a provider, naming DeckNavigationProvider', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => renderHook(() => useDeckNavigation())).toThrow(/DeckNavigationProvider/);
    consoleError.mockRestore();
  });

  it('TestDeckNavigationProvider records calls and forwards them', () => {
    const calls: DeckNavigationCall[] = [];
    const openInDeck = vi.fn();
    function Probe() {
      const nav = useDeckNavigation();
      return (
        <>
          <button onClick={() => nav.openInDeck({ projectKey: 'alpha', issueId: 'PAN-1' })}>issue</button>
          <button onClick={() => nav.selectProject('beta', { updateUrl: false })}>project</button>
        </>
      );
    }
    render(
      <TestDeckNavigationProvider calls={calls} navigation={{ openInDeck }}>
        <Probe />
      </TestDeckNavigationProvider>,
    );
    fireEvent.click(screen.getByText('issue'));
    fireEvent.click(screen.getByText('project'));
    expect(calls).toEqual([
      { method: 'openInDeck', target: { projectKey: 'alpha', issueId: 'PAN-1' } },
      { method: 'selectProject', projectName: 'beta', opts: { updateUrl: false } },
    ]);
    expect(openInDeck).toHaveBeenCalledWith({ projectKey: 'alpha', issueId: 'PAN-1' });
  });
});
