/**
 * HelpMenu — the left menu's last entry (PAN-7480): keyboard shortcuts, the
 * version (opens the updater; its tooltip says whether this is a source
 * checkout, replacing the DEV/PROD badge), Rebuild in a source checkout only,
 * and the age of the data. The rebuild belongs to the entry, not to the popup,
 * so closing the popup loses neither the run nor its result: the entry has a
 * blue dot while it builds and a red one when it failed.
 */

import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowUpCircle, CircleHelp, Hammer, Keyboard, Loader2 } from 'lucide-react';
import { fetchBackendHealth } from '../../App/api';
import { FreshnessIndicator } from '../FreshnessIndicator';
import { MenuItemButton, MenuOverlay, MenuSeparator, MenuSurface } from '../shared/ContextMenu';
import { MenuButton } from './MenuButton';

export interface HelpMenuProps {
  /** The menu shows names beside its icons. */
  open: boolean;
  onOpenUpdater: () => void;
  onOpenShortcuts: () => void;
}

const ICON = 'h-3.5 w-3.5 shrink-0 text-muted-foreground';

export function HelpMenu({ open, onOpenUpdater, onOpenShortcuts }: HelpMenuProps) {
  const [shown, setShown] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // BackendHealthPoller keeps this query fresh; the menu only reads it.
  const { data: versionData } = useQuery({ queryKey: ['backend-health'], queryFn: fetchBackendHealth, staleTime: Infinity });
  const isDev = versionData?.isDev ?? false;
  const rebuild = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/dev/rebuild', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Build failed');
      return data;
    },
  });
  const rebuildWords = rebuild.isPending
    ? 'Building…'
    : rebuild.isSuccess
      ? 'Build complete · rebuild again'
      : rebuild.isError
        ? `Build failed: ${rebuild.error.message || 'unknown error'} · try again`
        : 'Rebuild Overdeck';
  const close = () => setShown(false);

  return (
    <>
      <MenuButton
        ref={buttonRef}
        testId="left-menu-help"
        label="Help"
        icon={CircleHelp}
        open={open}
        aria-haspopup="menu"
        aria-expanded={shown}
        onClick={() => setShown((value) => !value)}
        state={rebuild.isPending ? 'rebuilding' : rebuild.isError ? 'rebuild failed' : null}
        dot={rebuild.isPending ? 'bg-activity' : rebuild.isError ? 'bg-destructive' : null}
      />
      {shown && createPortal(
        <>
          <MenuOverlay onClick={close} />
          <MenuSurface
            aria-label="Help"
            data-testid="left-menu-help-menu"
            onClose={close}
            returnFocusRef={buttonRef}
            anchorRef={buttonRef}
            anchorSide="right"
            className="fixed z-[1000] w-[240px]"
          >
            <MenuItemButton data-testid="left-column-shortcuts" onClick={() => { close(); onOpenShortcuts(); }}>
              <Keyboard aria-hidden className={ICON} />
              Keyboard shortcuts
              <span aria-hidden className="keycap ml-auto text-[11px] text-muted-foreground">?</span>
            </MenuItemButton>
            {versionData?.version && (
              <MenuItemButton
                data-testid="left-column-version"
                onClick={() => { close(); onOpenUpdater(); }}
                title={isDev ? 'Running from a source checkout · click to check for updates' : 'Click to check for updates'}
                aria-label={`Overdeck version ${versionData.version}. Click to check for updates.`}
              >
                <ArrowUpCircle aria-hidden className={ICON} />
                Version
                <span className="ml-auto font-mono-ui text-[11px] text-muted-foreground">{`v${versionData.version}`}</span>
              </MenuItemButton>
            )}
            {isDev && (
              <MenuItemButton
                data-testid="sidebar-rebuild"
                aria-disabled={rebuild.isPending || undefined}
                onClick={() => { if (!rebuild.isPending) rebuild.mutate(); }}
                title="Rebuild Overdeck (npm run build)"
              >
                {rebuild.isPending
                  ? <Loader2 aria-hidden className={`${ICON} animate-spin`} />
                  : <Hammer aria-hidden className={ICON} />}
                <span role="status" className={rebuild.isError ? 'min-w-0 break-words text-destructive' : undefined}>{rebuildWords}</span>
              </MenuItemButton>
            )}
            <MenuSeparator />
            <p className="px-3 py-1"><FreshnessIndicator /></p>
          </MenuSurface>
        </>,
        document.body,
      )}
    </>
  );
}
