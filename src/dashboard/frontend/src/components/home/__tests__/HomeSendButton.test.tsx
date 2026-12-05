import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { HomeSendButton } from '../HomeSendButton';
import { homeSendRoutes, type HomeRouteId } from '../homeComposerIntents';

// PAN-6032 WI-5: the Home composer's split send button and its "When you send" menu.

function renderButton({ codexAvailable = true, disabled = false } = {}) {
  const onSend = vi.fn<(id: HomeRouteId) => void>();
  const routes = homeSendRoutes({ where: 'in overdeck', codexAvailable, platform: 'mac' });
  render(<HomeSendButton routes={routes} disabled={disabled} onSend={onSend} />);
  return { onSend };
}

const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'Other ways to send' }));

afterEach(cleanup);

describe('HomeSendButton', () => {
  it('lists four routes when Codex is offered and three otherwise', () => {
    renderButton();
    openMenu();
    expect(screen.getByRole('menu', { name: 'When you send' })).toBeInTheDocument();
    expect(screen.getAllByRole('menuitem')).toHaveLength(4);
    cleanup();

    renderButton({ codexAvailable: false });
    openMenu();
    expect(screen.getAllByRole('menuitem')).toHaveLength(3);
  });

  it('marks the arrow half as a menu button', () => {
    renderButton();
    const arrow = screen.getByRole('button', { name: 'Other ways to send' });
    expect(arrow).toHaveAttribute('aria-haspopup', 'menu');
    expect(arrow).toHaveAttribute('aria-expanded', 'false');
    openMenu();
    expect(arrow).toHaveAttribute('aria-expanded', 'true');
  });

  it('choosing "Run in a terminal" sends on the terminal route and closes the menu', () => {
    const { onSend } = renderButton();
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: /Run in a terminal/ }));
    expect(onSend).toHaveBeenCalledWith('terminal');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('the primary half starts a conversation', () => {
    const { onSend } = renderButton();
    const primary = screen.getByRole('button', { name: 'Start a conversation' });
    expect(primary).toHaveAttribute('title', 'Start a conversation (Enter)');
    fireEvent.click(primary);
    expect(onSend).toHaveBeenCalledWith('conversation');
  });

  it('disables the primary half and every row, but not the arrow half, when disabled', () => {
    renderButton({ disabled: true });
    expect(screen.getByRole('button', { name: 'Start a conversation' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Other ways to send' })).toBeEnabled();
    openMenu();
    for (const item of screen.getAllByRole('menuitem')) expect(item).toBeDisabled();
  });

  it('shows keycaps on the rows that have one', () => {
    renderButton();
    openMenu();
    expect(screen.getByRole('menuitem', { name: /Run in a terminal/ }).querySelector('kbd')).toHaveTextContent('⌘↵');
    expect(screen.getByRole('menuitem', { name: /Talk it through first/ }).querySelector('kbd')).toBeNull();
  });

  it('Escape closes the menu', () => {
    renderButton();
    openMenu();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('Escape returns focus to the arrow half (PAN-6032)', () => {
    renderButton();
    openMenu();
    screen.getAllByRole('menuitem')[0]!.focus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('button', { name: 'Other ways to send' })).toHaveFocus();
  });
});
