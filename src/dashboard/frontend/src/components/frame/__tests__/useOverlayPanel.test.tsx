import { useRef, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useOverlayPanel } from '../useOverlayPanel';

/** Unmounts the panel when inactive — the close pattern the dock and the feed use. */
function ClosingPanel({ level, autoFocusChild, onCloseExtra }: {
  level: number; autoFocusChild?: boolean; onCloseExtra?: () => void;
}) {
  const [active, setActive] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);
  useOverlayPanel({ panelRef, active, level, onClose: () => { setActive(false); onCloseExtra?.(); } });
  return (
    <div>
      <button data-testid={`opener-${level}`} onClick={() => setActive(true)}>open {level}</button>
      {active && (
        <div ref={panelRef} tabIndex={-1} data-testid={`panel-${level}`}>
          {autoFocusChild && <input data-testid={`child-${level}`} autoFocus />}
        </div>
      )}
    </div>
  );
}

/** Stays mounted when inactive — the pattern a panel that merely turns inline uses. */
function StayingPanel({ level, active, onClose }: { level: number; active: boolean; onClose: () => void }) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  useOverlayPanel({ panelRef, active, level, onClose });
  return <div ref={panelRef} tabIndex={-1} data-testid={`panel-${level}`} />;
}

afterEach(() => vi.restoreAllMocks());

describe('useOverlayPanel', () => {
  it('moves the focus into the panel and returns it to the opener on close', () => {
    render(<ClosingPanel level={0} />);
    const opener = screen.getByTestId('opener-0');
    opener.focus();
    fireEvent.click(opener);
    expect(document.activeElement).toBe(screen.getByTestId('panel-0'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.activeElement).toBe(opener);
  });

  it('a child with autoFocus keeps the focus', () => {
    render(<ClosingPanel level={0} autoFocusChild />);
    fireEvent.click(screen.getByTestId('opener-0'));
    expect(document.activeElement).toBe(screen.getByTestId('child-0'));
  });

  it('an open menu in the document stops Escape from closing the panel', () => {
    const onCloseExtra = vi.fn();
    render(<ClosingPanel level={0} onCloseExtra={onCloseExtra} />);
    fireEvent.click(screen.getByTestId('opener-0'));
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    document.body.appendChild(menu);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCloseExtra).not.toHaveBeenCalled();
    expect(screen.getByTestId('panel-0')).toBeInTheDocument();
    menu.remove();
  });

  it('a keydown already marked defaultPrevented does not close the panel', () => {
    const onCloseExtra = vi.fn();
    const preventer = (event: KeyboardEvent) => event.preventDefault();
    window.addEventListener('keydown', preventer);
    render(<ClosingPanel level={0} onCloseExtra={onCloseExtra} />);
    fireEvent.click(screen.getByTestId('opener-0'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCloseExtra).not.toHaveBeenCalled();
    window.removeEventListener('keydown', preventer);
  });

  it.each([
    ['level 0, then level 1', 0, 1],
    ['level 1, then level 0', 1, 0],
  ])('with %s open, Escape closes only the level 1 panel', (_label, firstLevel, secondLevel) => {
    render(
      <>
        <ClosingPanel level={0} />
        <ClosingPanel level={1} />
      </>,
    );
    fireEvent.click(screen.getByTestId(`opener-${firstLevel}`));
    fireEvent.click(screen.getByTestId(`opener-${secondLevel}`));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('panel-1')).toBeNull();
    expect(screen.getByTestId('panel-0')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('panel-0')).toBeNull();
  });

  it('active turning false while the panel stays mounted leaves the focus inside it', () => {
    function Wrapper() {
      const [active, setActive] = useState(false);
      return (
        <div>
          <button data-testid="opener" onClick={() => setActive(true)}>open</button>
          <button data-testid="go-inline" onClick={() => setActive(false)}>go inline</button>
          <StayingPanel level={0} active={active} onClose={() => setActive(false)} />
        </div>
      );
    }
    render(<Wrapper />);
    fireEvent.click(screen.getByTestId('opener'));
    expect(document.activeElement).toBe(screen.getByTestId('panel-0'));
    fireEvent.click(screen.getByTestId('go-inline'));
    expect(document.activeElement).toBe(screen.getByTestId('panel-0'));
  });

  it('focus moved elsewhere before the close stays there', () => {
    render(
      <div>
        <input data-testid="elsewhere" />
        <ClosingPanel level={0} />
      </div>,
    );
    fireEvent.click(screen.getByTestId('opener-0'));
    expect(document.activeElement).toBe(screen.getByTestId('panel-0'));
    screen.getByTestId('elsewhere').focus();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.activeElement).toBe(screen.getByTestId('elsewhere'));
  });
});
