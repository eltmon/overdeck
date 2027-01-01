/**
 * The command palette as `CommandPaletteHost` puts it together — window, query
 * state and the real body — without the lazy load, for tests that render it
 * synchronously (PAN-7374).
 */
import { useState } from 'react';

import { CommandPalette as CommandPaletteBody, type CommandPaletteProps } from '../components/CommandPalette';
import { CommandPaletteFrame } from '../components/CommandPaletteHost';

type Props = Omit<CommandPaletteProps, 'query' | 'onQueryChange' | 'onSearchingChange' | 'selectRow'>;

export function CommandPalette(props: Props) {
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  if (!props.isOpen) return null;
  return (
    <CommandPaletteFrame query={query} onQueryChange={setQuery} searching={searching} onClose={props.onClose}>
      {selectRow => <CommandPaletteBody {...props} selectRow={selectRow} query={query} onQueryChange={setQuery} onSearchingChange={setSearching} />}
    </CommandPaletteFrame>
  );
}
