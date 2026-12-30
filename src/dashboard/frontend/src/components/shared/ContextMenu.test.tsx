import { useRef, useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuRoot,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
  MenuItemButton,
  MenuSurface,
  PopoverSurface,
  type AnchorSide,
} from './ContextMenu';

function MenuHarness() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  return (
    <>
      <button ref={triggerRef} onClick={() => setOpen(true)}>Open actions</button>
      {open ? (
        <MenuSurface aria-label="Actions" onClose={() => setOpen(false)} returnFocusRef={triggerRef}>
          <MenuItemButton>First action</MenuItemButton>
          <MenuItemButton disabled>Unavailable action</MenuItemButton>
          <MenuItemButton destructive>Archive</MenuItemButton>
        </MenuSurface>
      ) : null}
    </>
  );
}

function PopoverHarness() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  return (
    <>
      <button ref={triggerRef} onClick={() => setOpen(true)}>Restart sessions</button>
      {open ? (
        <PopoverSurface aria-label="Restart options" onClose={() => setOpen(false)} returnFocusRef={triggerRef}>
          <label><input type="checkbox" /> Conversations</label>
          <button onClick={() => setOpen(false)}>Cancel</button>
        </PopoverSurface>
      ) : null}
    </>
  );
}

describe('shared popup primitives', () => {
  it('uses the canonical menu frame and supports arrow navigation, Escape, and focus return', () => {
    render(<MenuHarness />);
    const trigger = screen.getByRole('button', { name: 'Open actions' });
    fireEvent.click(trigger);

    const menu = screen.getByRole('menu', { name: 'Actions' });
    expect(menu).toHaveClass('bg-popover', 'shadow-floating', 'border-border');
    expect(screen.getByRole('menuitem', { name: 'First action' })).toHaveFocus();

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(screen.getByRole('menuitem', { name: 'Archive' })).toHaveFocus();

    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: 'Actions' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('gives popovers the same frame and restores focus after keyboard dismissal', () => {
    render(<PopoverHarness />);
    const trigger = screen.getByRole('button', { name: 'Restart sessions' });
    fireEvent.click(trigger);

    const popover = screen.getByRole('dialog', { name: 'Restart options' });
    expect(popover).toHaveClass('bg-popover', 'shadow-floating', 'border-border');
    expect(screen.getByRole('checkbox', { name: 'Conversations' })).toHaveFocus();

    fireEvent.keyDown(popover, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Restart options' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('does not steal focus from a successor dialog the menu action opened', () => {
    render(<MenuToDialogHarness />);
    const trigger = screen.getByRole('button', { name: 'Open actions' });
    fireEvent.click(trigger);

    fireEvent.click(screen.getByRole('menuitem', { name: 'Fork' }));
    const dialogField = screen.getByRole('textbox', { name: 'Fork name' });
    // Native autofocus lands on the dialog field in the commit phase; the
    // closing menu's focus restoration must not drag focus back to the trigger.
    expect(dialogField).toHaveFocus();
    expect(screen.queryByRole('menu', { name: 'Actions' })).not.toBeInTheDocument();
  });

  it('restores focus when Escape strands it inside the closing menu', () => {
    render(<MenuHarness />);
    const trigger = screen.getByRole('button', { name: 'Open actions' });
    fireEvent.click(trigger);
    const menu = screen.getByRole('menu', { name: 'Actions' });
    expect(screen.getByRole('menuitem', { name: 'First action' })).toHaveFocus();

    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(trigger).toHaveFocus();
  });

  it('keeps Radix context-menu items visibly disabled via data-disabled styling', async () => {
    render(
      <ContextMenuRoot>
        <ContextMenuTrigger className="trigger">row area</ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem disabled>Disabled action</ContextMenuItem>
          <ContextMenuItem>Enabled action</ContextMenuItem>
          <ContextMenuSub>
            <ContextMenuSubTrigger disabled>Disabled submenu</ContextMenuSubTrigger>
            <ContextMenuSubContent />
          </ContextMenuSub>
        </ContextMenuContent>
      </ContextMenuRoot>,
    );

    fireEvent.contextMenu(screen.getByText('row area'));
    const disabledItem = await screen.findByRole('menuitem', { name: 'Disabled action' });
    expect(disabledItem).toHaveAttribute('data-disabled');
    expect(disabledItem.className).toContain('data-[disabled]:pointer-events-none');
    expect(disabledItem.className).toContain('data-[disabled]:opacity-40');
    const disabledSub = screen.getByRole('menuitem', { name: 'Disabled submenu' });
    expect(disabledSub).toHaveAttribute('data-disabled');
    expect(disabledSub.className).toContain('data-[disabled]:opacity-40');
  });

  it('Escape closes only the innermost nested menu', () => {
    render(<NestedMenuHarness />);
    fireEvent.click(screen.getByRole('button', { name: 'Open actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move' }));

    const inner = screen.getByRole('menu', { name: 'Move targets' });
    expect(screen.getByRole('menuitem', { name: 'Project A' })).toHaveFocus();

    fireEvent.keyDown(inner, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: 'Move targets' })).not.toBeInTheDocument();
    // The parent menu stays open, and focus returns to the item that opened the submenu.
    expect(screen.getByRole('menu', { name: 'Actions' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Move' })).toHaveFocus();

    fireEvent.keyDown(screen.getByRole('menu', { name: 'Actions' }), { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: 'Actions' })).not.toBeInTheDocument();
  });

  it('gives destructive and active items their own text color instead of text-foreground (PAN-5292)', () => {
    render(
      <MenuSurface aria-label="Colors">
        <MenuItemButton>Plain</MenuItemButton>
        <MenuItemButton destructive>Stop all agents…</MenuItemButton>
        <MenuItemButton active>Current</MenuItemButton>
      </MenuSurface>,
    );
    expect(screen.getByRole('menuitem', { name: 'Plain' })).toHaveClass('text-foreground');
    const destructive = screen.getByRole('menuitem', { name: 'Stop all agents…' });
    expect(destructive).toHaveClass('text-destructive');
    expect(destructive).not.toHaveClass('text-foreground');
    const active = screen.getByRole('menuitem', { name: 'Current' });
    expect(active).toHaveClass('text-primary');
    expect(active).not.toHaveClass('text-foreground');
  });
});

function MenuToDialogHarness() {
  const [menuOpen, setMenuOpen] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  return (
    <>
      <button ref={triggerRef} onClick={() => setMenuOpen(true)}>Open actions</button>
      {menuOpen ? (
        <MenuSurface aria-label="Actions" onClose={() => setMenuOpen(false)} returnFocusRef={triggerRef}>
          <MenuItemButton onClick={() => { setDialogOpen(true); setMenuOpen(false); }}>Fork</MenuItemButton>
        </MenuSurface>
      ) : null}
      {dialogOpen ? (
        <div role="dialog" aria-label="Fork dialog">
          {/* Native autofocus, mirroring ForkModal's input */}
          <input aria-label="Fork name" autoFocus />
        </div>
      ) : null}
    </>
  );
}

function AnchoredMenuHarness({ anchorSide }: { anchorSide?: AnchorSide }) {
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <button ref={anchorRef} data-testid="anchor">Anchor</button>
      <MenuSurface aria-label="Anchored" anchorRef={anchorRef} anchorSide={anchorSide}>
        <MenuItemButton>Item</MenuItemButton>
      </MenuSurface>
    </>
  );
}

const ANCHOR_RECT = { left: 10, right: 110, top: 20, bottom: 40, width: 100, height: 20, x: 10, y: 20, toJSON: () => ({}) } as DOMRect;

describe('anchored positioning (PAN-6600)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('positions a MenuSurface from the anchor rect for bottom-start (the default)', () => {
    render(<AnchoredMenuHarness />);
    const anchor = screen.getByTestId('anchor');
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(ANCHOR_RECT);
    const menu = screen.getByRole('menu', { name: 'Anchored' });
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(menu.style.left).toBe('10px');
    expect(menu.style.top).toBe('44px');
  });

  it('positions a MenuSurface from the anchor rect for bottom-end, against the surface width', () => {
    render(<AnchoredMenuHarness anchorSide="bottom-end" />);
    const anchor = screen.getByTestId('anchor');
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(ANCHOR_RECT);
    const menu = screen.getByRole('menu', { name: 'Anchored' });
    Object.defineProperty(menu, 'offsetWidth', { value: 60, configurable: true });
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(menu.style.left).toBe('50px');
    expect(menu.style.top).toBe('44px');
  });

  it('positions a MenuSurface from the anchor rect for right, beside the anchor', () => {
    render(<AnchoredMenuHarness anchorSide="right" />);
    const anchor = screen.getByTestId('anchor');
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(ANCHOR_RECT);
    const menu = screen.getByRole('menu', { name: 'Anchored' });
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(menu.style.left).toBe('114px');
    expect(menu.style.top).toBe('20px');
  });

  it('leaves a surface without anchorRef at its current placement', () => {
    render(
      <MenuSurface aria-label="Unanchored" className="absolute left-0 top-full">
        <MenuItemButton>Item</MenuItemButton>
      </MenuSurface>,
    );
    const menu = screen.getByRole('menu', { name: 'Unanchored' });
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(menu.style.left).toBe('');
    expect(menu.style.top).toBe('');
    expect(menu).toHaveClass('absolute', 'left-0', 'top-full');
  });
});

function NestedMenuHarness() {
  const [open, setOpen] = useState(false);
  const [subOpen, setSubOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  return (
    <>
      <button ref={triggerRef} onClick={() => setOpen(true)}>Open actions</button>
      {open ? (
        <MenuSurface aria-label="Actions" onClose={() => setOpen(false)} returnFocusRef={triggerRef}>
          <MenuItemButton onClick={() => setSubOpen(true)}>Move</MenuItemButton>
          {subOpen ? (
            <MenuSurface aria-label="Move targets" onClose={() => setSubOpen(false)}>
              <MenuItemButton>Project A</MenuItemButton>
            </MenuSurface>
          ) : null}
        </MenuSurface>
      ) : null}
    </>
  );
}

describe('a menu in a drawer (PAN-8032)', () => {
  afterEach(() => vi.restoreAllMocks());

  const place = (overflowX: 'hidden' | 'visible') => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: HTMLElement) {
      return this.getAttribute('role') === 'dialog' ? new DOMRect(48, 0, 342, 800) : new DOMRect(-165, 60, 320, 400);
    });
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(390);
    render(
      <div role="dialog" aria-label="Drawer" style={{ overflowX }}>
        <MenuSurface aria-label="In the drawer"><MenuItemButton>One</MenuItemButton></MenuSurface>
      </div>,
    );
    return screen.getByRole('menu', { name: 'In the drawer' }).style.translate;
  };

  it('stays inside the drawer that would cut it off', () => {
    expect(place('hidden')).toBe('221px 0px');
  });

  it('has the whole window in a dialog that cuts nothing off', () => {
    expect(place('visible')).toBe('173px 0px');
  });
});
