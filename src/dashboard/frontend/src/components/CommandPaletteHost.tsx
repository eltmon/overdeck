/**
 * PAN-7374: the command palette's window, input and query.
 *
 * This part is eager, so the search input takes the keys in the same update as
 * Ctrl+K. The results (`CommandPalette`) stay lazy and render into it; without
 * an input the typed text went to the Home composer, where Enter starts a
 * conversation. Import only types from `./CommandPalette`: a value import would
 * make that chunk eager.
 */
import { Suspense, useEffect, useState, type ReactNode, type Ref } from 'react';
import { Command } from 'cmdk';
import { Loader2, Zap } from 'lucide-react';

import { CommandPalette } from '../App/LazyHosts';
import { adoptEarlySearchText } from '../lib/earlySearch';
import type { CommandPaletteProps } from './CommandPalette';

interface CommandPaletteFrameProps {
  query: string;
  onQueryChange: (query: string) => void;
  searching: boolean;
  onClose: () => void;
  inputRef?: Ref<HTMLInputElement>;
  children: ReactNode;
}

export function CommandPaletteFrame({ query, onQueryChange, searching, onClose, inputRef, children }: CommandPaletteFrameProps) {
  // Keyboard: Escape to close
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh] px-4"
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      onClick={onClose}
    >
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" />

      {/* Palette */}
      <div
        className="relative w-full max-w-xl bg-card border border-border rounded-xl shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <Command label="Search Overdeck" shouldFilter={false} className="[&_[cmdk-input-wrapper]]:border-b [&_[cmdk-input-wrapper]]:border-border">
          {/* Search input */}
          <div className="flex items-center gap-3 px-4 py-3 border-b border-border">
            <Zap className="w-4 h-4 text-primary shrink-0" />
            <Command.Input
              ref={inputRef}
              value={query}
              onValueChange={onQueryChange}
              placeholder="Search commands, issues, conversations, memory…"
              className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground outline-none"
              autoFocus
            />
            {searching && (
              <span className="text-[10px] text-muted-foreground flex items-center gap-1 shrink-0">
                <Loader2 className="w-3 h-3 animate-spin" />
                searching…
              </span>
            )}
            <kbd className="text-[10px] text-muted-foreground bg-card px-1.5 py-0.5 rounded border border-border">ESC</kbd>
          </div>

          {children}
        </Command>
      </div>
    </div>
  );
}

type CommandPaletteHostProps = Omit<CommandPaletteProps, 'isOpen' | 'query' | 'onQueryChange' | 'onSearchingChange'>;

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
      <Suspense fallback={<p role="status" className="py-6 text-center text-sm text-muted-foreground">Loading search…</p>}>
        <CommandPalette {...props} isOpen query={query} onQueryChange={setQuery} onSearchingChange={setSearching} />
      </Suspense>
    </CommandPaletteFrame>
  );
}
