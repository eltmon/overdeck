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
