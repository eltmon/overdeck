/**
 * PAN-7374: the command palette's window, input and query.
 *
 * This part is eager, so the search input takes the keys in the same update as
 * Ctrl+K. The results (`CommandPalette`) stay lazy and render into it; without
 * an input the typed text went to the Home composer, where Enter starts a
 * conversation. Import only types from `./CommandPalette`: a value import would
 * make that chunk eager.
 */
import { Suspense, useState, type ReactNode, type Ref } from 'react';
import { Command } from 'cmdk';
import { Loader2, Search, X } from 'lucide-react';

import { Modal } from './shared/Modal';
import styles from './CommandPalette.module.css';
import { CommandPalette } from '../App/LazyHosts';
import { adoptEarlySearchText } from '../lib/earlySearch';
import type { CommandPaletteProps } from './CommandPalette';

interface CommandPaletteFrameProps {
  query: string;
  onQueryChange: (query: string) => void;
  searching: boolean;
  onClose: () => void;
  inputRef?: Ref<HTMLInputElement>;
  children: (selectRow: (id: string) => void) => ReactNode;
}

export function CommandPaletteFrame({ query, onQueryChange, searching, onClose, inputRef, children }: CommandPaletteFrameProps) {
  const [selected, selectRow] = useState('');
  return (
    <Modal title="Search" ariaLabel="Search" headless size="wide" onClose={onClose}>
      <Command label="Search Overdeck" value={selected} onValueChange={selectRow} shouldFilter={false} className={styles.palette}>
        <div className={styles.header} onKeyDown={event => {
          if (event.target instanceof HTMLButtonElement && event.key === 'Enter') event.stopPropagation();
        }}>
          <div className={`${styles.field} field-frame`}>
            <Search size={16} />
            <Command.Input
              ref={inputRef}
              value={query}
              onValueChange={onQueryChange}
              placeholder="Search Overdeck"
              autoFocus
            />
            {searching && <Loader2 size={14} aria-label="Searching" className="animate-spin" />}
            {query && <button type="button" onClick={event => {
              event.currentTarget.parentElement?.querySelector('input')?.focus();
              onQueryChange('');
            }}>Clear</button>}
          </div>
          <button type="button" aria-label="Close search" onClick={onClose}><X size={16} /></button>
        </div>
        {children(selectRow)}
      </Command>
    </Modal>
  );
}

type CommandPaletteHostProps = Omit<CommandPaletteProps, 'isOpen' | 'query' | 'onQueryChange' | 'onSearchingChange' | 'selectRow'>;

export function CommandPaletteHost(props: CommandPaletteHostProps) {
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  // The early box (Ctrl+K before the app started) holds the focus and the text
  // until this input has the focus. A ref callback runs after autoFocus in the
  // same commit, so no key falls between reading the text and taking over. A
  // later call finds no box and changes nothing.
  const adoptEarlyText = (input: HTMLInputElement | null) => {
    if (!input) return;
    const text = adoptEarlySearchText();
    if (text) setQuery(text);
  };
  return (
    <CommandPaletteFrame query={query} onQueryChange={setQuery} searching={searching} onClose={props.onClose} inputRef={adoptEarlyText}>
      {selectRow => <Suspense fallback={<p role="status" className="py-6 text-center text-sm text-muted-foreground">Loading search…</p>}>
        <CommandPalette {...props} selectRow={selectRow} isOpen query={query} onQueryChange={setQuery} onSearchingChange={setSearching} />
      </Suspense>}
    </CommandPaletteFrame>
  );
}
