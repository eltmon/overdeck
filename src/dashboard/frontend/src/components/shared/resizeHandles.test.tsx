/** PAN-8431: each drag handle that renders alone is a Tab stop and saves one step of the keyboard. */
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { presetLayout } from '../../lib/paneLayout';
import type { WorkspacePane } from '../../lib/panesStore';
import { AgentSection } from '../CommandDeck/ActivityView/AgentSection';
import { DiffPanelShell } from '../DiffPanelShell';
import { PaneLayoutView } from '../Stage/PaneLayoutView';
import { TerminalDrawer } from '../terminal/TerminalDrawer';
import { useTerminalStateStore } from '../terminal/terminalStateStore';

vi.mock('../XTerminal', () => ({ XTerminal: () => <div /> }));
vi.mock('../chat/ConversationPanel', () => ({ ConversationPanel: () => <div /> }));

const DIFF_WIDTH_KEY = 'overdeck.ui.diffPanelWidth';

/** The handle by its name; it must be a Tab stop. */
function handle(name: string) {
  const separator = screen.getByRole('separator', { name });
  expect(separator.tabIndex).toBe(0);
  return separator;
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe('drag handles with the keyboard (PAN-8431)', () => {
  it.each([
    ['row', 'vertical', 'ArrowRight', 'ArrowLeft'],
    ['col', 'horizontal', 'ArrowDown', 'ArrowUp'],
  ] as const)('split panes, %s', (dir, orientation, grow, shrink) => {
    const onRatioChange = vi.fn();
    const layout = presetLayout(['left', 'right'], 2);
    const panes = new Map(['left', 'right'].map((paneId) => [paneId, { paneId, label: paneId } as unknown as WorkspacePane]));
    render(
      <PaneLayoutView
        node={layout.kind === 'split' ? { ...layout, dir } : layout}
        path={[]}
        panesById={panes}
        renderPaneContent={() => null}
        focusedPaneId="left"
        showHeaders
        draggingPaneId={null}
        onFocus={vi.fn()}
        onCloseLeaf={vi.fn()}
        onRatioChange={onRatioChange}
        onDropTab={vi.fn()}
      />,
    );
    const separator = handle('Resize panes');
    expect(separator).toHaveAttribute('aria-orientation', orientation);
    for (const key of [grow, shrink, 'Home', 'End']) fireEvent.keyDown(separator, { key });
    expect(onRatioChange.mock.calls).toEqual([[[], 0.55], [[], 0.45], [[], 0.15], [[], 0.85]]);
  });

  it('the diff panel', () => {
    render(<DiffPanelShell mode="inline" header={null}>diff</DiffPanelShell>);
    fireEvent.keyDown(handle('Resize diff'), { key: 'ArrowLeft' });
    expect(localStorage.getItem(DIFF_WIDTH_KEY)).toBe('576');
    fireEvent.keyDown(handle('Resize diff'), { key: 'ArrowRight' });
    expect(localStorage.getItem(DIFF_WIDTH_KEY)).toBe('560');
    expect(handle('Resize diff')).toHaveAttribute('aria-valuenow', '560');
  });

  it('the terminal drawer', () => {
    vi.stubGlobal('innerHeight', 1000);
    useTerminalStateStore.setState({ terminalStateByThreadId: {} });
    useTerminalStateStore.getState().newTerminal('proj-a', 'term-1');
    useTerminalStateStore.getState().setTerminalHeight('proj-a', 300);
    const refit = vi.fn();
    window.addEventListener('resize', refit);
    render(<TerminalDrawer threadId="proj-a" />);
    refit.mockClear();
    fireEvent.keyDown(handle('Resize terminal drawer'), { key: 'ArrowUp' });
    window.removeEventListener('resize', refit);
    expect(screen.getByTestId('terminal-drawer').style.height).toBe('316px');
    expect(refit).toHaveBeenCalledOnce();
    fireEvent.keyDown(handle('Resize terminal drawer'), { key: 'End' });
    expect(screen.getByTestId('terminal-drawer').style.height).toBe('750px');
  });

  it('a transcript, which has no limit at first', () => {
    render(
      <AgentSection
        section={{ type: 'work', sessionId: 's', model: '', startedAt: '', duration: null, status: 'completed', transcript: 'Done' }}
        isUnread={false}
        onClick={vi.fn()}
        defaultExpanded
      />,
    );
    const separator = handle('Resize transcript');
    const content = separator.previousElementSibling as HTMLElement;
    expect(content.style.maxHeight).toBe('');
    expect(separator).toHaveAttribute('aria-valuenow', '2000');
    Object.defineProperty(content, 'offsetHeight', { value: 500 });
    fireEvent.keyDown(separator, { key: 'ArrowUp' });
    expect(content.style.maxHeight).toBe('484px');
    fireEvent.keyDown(separator, { key: 'Home' });
    expect(content.style.maxHeight).toBe('80px');
  });
});
