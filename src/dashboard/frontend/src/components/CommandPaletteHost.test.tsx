/**
 * PAN-7374: the palette shows its input before its lazy body has loaded, and
 * keeps what is typed until the body arrives.
 */
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { lazy, type ComponentType } from 'react';
import { Command } from 'cmdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CommandPaletteProps } from './CommandPalette';
import { CommandPaletteHost } from './CommandPaletteHost';

/** The lazy body the host renders; each test decides when it loads. */
const lazyBody = vi.hoisted(() => ({ component: null as unknown }));
vi.mock('../App/LazyHosts', () => ({
  get CommandPalette() { return lazyBody.component; },
}));

const selectRow = vi.fn();
let loadBody: () => Promise<void>;

function StubBody({ query }: CommandPaletteProps) {
  return (
    <Command.List>
      <Command.Item value="row" onSelect={selectRow}>match for &quot;{query}&quot;</Command.Item>
    </Command.List>
  );
}

beforeEach(() => {
  selectRow.mockReset();
  let resolve!: (loaded: { default: ComponentType<CommandPaletteProps> }) => void;
  const module = new Promise<{ default: ComponentType<CommandPaletteProps> }>((done) => { resolve = done; });
  lazyBody.component = lazy(() => module);
  loadBody = () => act(async () => {
    resolve({ default: StubBody });
    await module;
  });
});

function renderHost() {
  const onClose = vi.fn();
  render(<CommandPaletteHost onClose={onClose} onNavigate={vi.fn()} />);
  return { onClose, input: screen.getByPlaceholderText('Search commands, issues, conversations, memory…') };
}

describe('CommandPaletteHost', () => {
  it('focuses the input before the body has loaded', () => {
    const { input } = renderHost();

    expect(input).toHaveFocus();
    expect(screen.getByRole('dialog', { name: 'Command palette' })).toContainElement(input);
    expect(screen.getByRole('status')).toHaveTextContent('Loading search…');
  });

  it('keeps the text typed while the body loads', async () => {
    const user = userEvent.setup();
    const { input } = renderHost();

    await user.keyboard('PAN-9131');
    await loadBody();

    expect(input).toHaveValue('PAN-9131');
    expect(input).toHaveFocus();
    expect(await screen.findByRole('option', { name: 'match for "PAN-9131"' })).toHaveAttribute('data-selected', 'true');
  });

  it('Enter while the body loads selects nothing', async () => {
    const user = userEvent.setup();
    const { onClose } = renderHost();

    await user.keyboard('PAN-9131{Enter}');
    await loadBody();
    await screen.findByRole('option');

    expect(selectRow).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    await user.keyboard('{Enter}');
    expect(selectRow).toHaveBeenCalledTimes(1);
  });

  it('takes over the text of the early box', async () => {
    document.body.insertAdjacentHTML('beforeend', '<div id="pan-early-search"><input value="PAN-9"></div>');
    const user = userEvent.setup();

    const { input } = renderHost();

    expect(input).toHaveValue('PAN-9');
    expect(input).toHaveFocus();
    expect(document.getElementById('pan-early-search')).toBeNull();

    await user.keyboard('131');
    expect(input).toHaveValue('PAN-9131');
  });

  it('keeps Enter on Clear and restores the opener after Escape', async () => {
    const user = userEvent.setup();
    render(<button>Open search</button>);
    const opener = screen.getByRole('button', { name: 'Open search' });
    opener.focus();
    const onClose = vi.fn();
    const host = render(<CommandPaletteHost onClose={onClose} onNavigate={vi.fn()} />);
    await loadBody();
    const input = screen.getByRole('combobox', { name: 'Search Overdeck' });
    await user.type(input, 'notes');
    await user.tab();
    expect(screen.getByRole('button', { name: 'Clear' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
    expect(selectRow).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
    host.unmount();
    expect(opener).toHaveFocus();
  });

  it('Escape closes while the body loads', async () => {
    const user = userEvent.setup();
    const { onClose } = renderHost();

    await user.keyboard('{Escape}');

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
