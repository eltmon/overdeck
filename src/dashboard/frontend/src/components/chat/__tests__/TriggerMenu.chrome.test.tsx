/**
 * PAN-6034 WI-10: TriggerMenu's optional header, footer and row tag.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

import { TriggerMenu } from '../TriggerMenu';
import type { SlashCommand } from '../slashCommandTypes';

vi.mock('../../CommandDeck/styles/command-deck.module.css', () => ({
  default: {
    slashMenu: 'slashMenu',
    slashMenuItem: 'slashMenuItem',
    slashMenuItemSelected: 'slashMenuItemSelected',
    slashMenuLabel: 'slashMenuLabel',
    slashMenuDescription: 'slashMenuDescription',
    slashMenuMatch: 'slashMenuMatch',
    slashMenuHint: 'slashMenuHint',
  },
}));

const noop = () => {};
const ITEMS: SlashCommand[] = [
  { id: 'mention-bug-fix', label: '$bug-fix', description: 'Fix a bug', insert: '$bug-fix ', category: 'Skills', tag: 'yours' },
  { id: 'mention-docx', label: '$docx', description: 'Write docx', insert: '$docx ', category: 'Skills' },
];

describe('TriggerMenu chrome (PAN-6034)', () => {
  it('renders the header and footer inside the menu when given', () => {
    render(
      <TriggerMenu items={ITEMS} filter="" selectedIndex={0} onSelect={noop} onClose={noop} anchorRect={null} ariaLabel="Skills"
        header={<div>Skills in overdeck</div>} footer={<div>Skill settings</div>} />,
    );
    const menu = screen.getByRole('listbox', { name: 'Skills' });
    expect(menu).toHaveTextContent('Skills in overdeck');
    expect(menu).toHaveTextContent('Skill settings');
  });

  it('renders no header or footer without them, and a tag as plain text', () => {
    render(<TriggerMenu items={ITEMS} filter="" selectedIndex={0} onSelect={noop} onClose={noop} anchorRect={null} ariaLabel="Skills" />);
    expect(screen.queryByText('Skill settings')).not.toBeInTheDocument();
    const tag = screen.getByText('yours');
    expect(tag.tagName).toBe('SPAN');
    expect(tag).toHaveClass('text-muted-foreground');
    expect(screen.getAllByText('yours')).toHaveLength(1);
  });
});

// PAN-6034 NFR-2: the menu stays inside the viewport.
describe('TriggerMenu position (PAN-6034)', () => {
  const anchor = (left: number, top = 600) => ({ left, top, bottom: top + 20 }) as DOMRect;
  const setWidth = (width: number) => Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });

  it('moves a menu left so it ends inside the viewport', () => {
    setWidth(1000);
    render(<TriggerMenu items={ITEMS} filter="" selectedIndex={0} onSelect={noop} onClose={noop} anchorRect={anchor(900)} ariaLabel="Skills" />);
    expect(screen.getByRole('listbox', { name: 'Skills' })).toHaveStyle({ left: '632px' });
  });

  it('opens below the anchor when there is more room there, as on Home', () => {
    setWidth(390);
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    render(<TriggerMenu items={ITEMS} filter="" selectedIndex={0} onSelect={noop} onClose={noop} anchorRect={anchor(40, 150)} ariaLabel="Skills" />);
    const menu = screen.getByRole('listbox', { name: 'Skills' });
    expect(menu).toHaveStyle({ top: '174px' });
    expect(menu.style.bottom).toBe('');
    setWidth(1024);
  });

  it('spans the viewport at 640 px and below', () => {
    setWidth(390);
    render(<TriggerMenu items={ITEMS} filter="" selectedIndex={0} onSelect={noop} onClose={noop} anchorRect={anchor(200)} ariaLabel="Skills" />);
    expect(screen.getByRole('listbox', { name: 'Skills' })).toHaveStyle({ left: '8px', right: '8px' });
    setWidth(1024);
  });
});
