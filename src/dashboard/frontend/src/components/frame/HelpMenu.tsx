/**
 * HelpMenu — the left menu's last entry (PAN-7480): Appearance and what the status
 * colors mean (PAN-7928), keyboard shortcuts, the version (opens the updater; its tooltip says whether this is a source
 * checkout, replacing the DEV/PROD badge), the changelog (PAN-7787), Rebuild in a source checkout only,
 * the way back to the simple Home for everybody (PAN-8326), the trial of the first day (PAN-8467), and the age of the data. The rebuild belongs to the entry, not to the popup,
 * so closing the popup loses neither the run nor its result: the entry has a
 * blue dot while it builds and a red one when it failed.
 */

import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation } from '@tanstack/react-query';
import { ArrowUpCircle, CircleHelp, FlaskConical, Hammer, House, Info, Keyboard, Loader2, Palette, ScrollText, Trash2 } from 'lucide-react';
import { settingsPlaceLabel } from '@overdeck/contracts';
import { changelogUrl, useOverdeckVersion } from '../../lib/overdeckVersion';
import { HOME_VIEW_FAILED, useGoToSimpleView } from '../../lib/homeView';
import { trialEntries, useTrial, useTrialActions } from '../../lib/trial';
import { trialStartWords } from '../trial/trialStartWords';
import { openExternalUrl } from '../mobile/phoneCapabilities';
import { FreshnessIndicator } from '../FreshnessIndicator';
import { MenuItemButton, MenuOverlay, MenuSeparator, MenuSurface } from '../shared/ContextMenu';
import { Modal } from '../shared/Modal';
import { StatusColorTable } from '../shared/StatusColorTable';
import { MenuButton } from './MenuButton';

export interface HelpMenuProps {
  /** The menu shows names beside its icons. */
  open: boolean;
  onOpenAppearance: () => void;
  onOpenUpdater: () => void;
  onOpenShortcuts: () => void;
  onOpenHome: () => void;
}

const ICON = 'h-3.5 w-3.5 shrink-0 text-muted-foreground';

export function HelpMenu({ open, onOpenAppearance, onOpenUpdater, onOpenShortcuts, onOpenHome }: HelpMenuProps) {
  const [shown, setShown] = useState(false);
  const [colorsShown, setColorsShown] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // BackendHealthPoller keeps the answer fresh; the menu only reads it.
  const { version, isDev, newerVersion } = useOverdeckVersion();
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
  const simpleView = useGoToSimpleView(onOpenHome);
  const trial = trialEntries(useTrial(shown));
  const openTrial = useTrialActions(trialStartWords);
  const close = () => {
    setShown(false);
    simpleView.reset();
  };
  const backToSimple = () => {
    // The menu stays open after a failure and says it, from `isError`.
    if (!simpleView.isPending) simpleView.go().then(close, () => {});
  };
  // The entry that opened the dialog is gone by now, so Modal has nothing to give the focus back to.
  const closeColors = () => {
    setColorsShown(false);
    buttonRef.current?.focus();
  };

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
            <MenuItemButton data-testid="left-menu-appearance" onClick={() => { close(); onOpenAppearance(); }}>
              <Palette aria-hidden className={ICON} />
              {settingsPlaceLabel('appearance')}
            </MenuItemButton>
            <MenuItemButton data-testid="left-menu-colors" onClick={() => { close(); setColorsShown(true); }}>
              <Info aria-hidden className={ICON} />
              What the colors mean
            </MenuItemButton>
            <MenuItemButton data-testid="left-column-shortcuts" onClick={() => { close(); onOpenShortcuts(); }}>
              <Keyboard aria-hidden className={ICON} />
              Keyboard shortcuts
              <span aria-hidden className="keycap ml-auto text-[11px] text-muted-foreground">?</span>
            </MenuItemButton>
            <MenuItemButton data-testid="left-menu-simple-view" aria-disabled={simpleView.isPending || undefined} onClick={backToSimple}>
              <House aria-hidden className={ICON} />
              Back to the simple view
            </MenuItemButton>
            {simpleView.isError && <p role="alert" className="px-3 pb-1.5 text-xs text-destructive">{HOME_VIEW_FAILED}</p>}
            {trial.map(({ id, label, busy }) => (
              <MenuItemButton
                key={id}
                data-testid={`left-menu-${id}`}
                aria-disabled={busy || undefined}
                onClick={() => { if (!busy) { close(); openTrial(id); } }}
              >
                {id === 'trial-delete' ? <Trash2 aria-hidden className={ICON} /> : <FlaskConical aria-hidden className={ICON} />}
                {label}
              </MenuItemButton>
            ))}
            {version && (
              <>
                <MenuItemButton
                  data-testid="left-column-version"
                  onClick={() => { close(); onOpenUpdater(); }}
                  title={isDev ? 'Running from a source checkout · click to check for updates' : 'Click to check for updates'}
                  aria-label={newerVersion
                    ? `Version ${newerVersion} is available, open the updater`
                    : `Overdeck version ${version}. Click to check for updates.`}
                >
                  <ArrowUpCircle aria-hidden className={ICON} />
                  Version
                  <span className={`ml-auto font-mono-ui text-[11px] ${newerVersion ? 'text-foreground' : 'text-muted-foreground'}`}>
                    {newerVersion ? `v${newerVersion} available` : `v${version}`}
                  </span>
                </MenuItemButton>
                <MenuItemButton
                  data-testid="left-column-changelog"
                  onClick={() => { close(); openExternalUrl(null, changelogUrl(version)); }}
                  aria-label={`Changelog of version ${version}`}
                >
                  <ScrollText aria-hidden className={ICON} />
                  Changelog
                </MenuItemButton>
              </>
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
      {colorsShown && (
        <Modal title="What the colors mean" onClose={closeColors}>
          <StatusColorTable label="What the colors mean" />
        </Modal>
      )}
    </>
  );
}
