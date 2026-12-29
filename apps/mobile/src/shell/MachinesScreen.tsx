/** The account's machines from the overdeck.ai directory (PAN-4837 FR-5, FR-10, FR-11). */
import type { DirectoryWebClient } from '@overdeck/anywhere-channel/web';
import type { DirectoryMachine } from '@overdeck/contracts';
import { useState } from 'react';

import {
  LogoWatermark,
  MOBILE_ROW_META_CLASS,
  MOBILE_ROW_TITLE_CLASS,
  MobileEmptyState,
  MobileScreenHeader,
  OverdeckLockup,
  PlusIcon,
  SettingsIcon,
} from '../../../../src/dashboard/frontend/src/components/mobile/brand';
import { PHONE_HOME_PATH } from '../../../../src/dashboard/frontend/src/components/mobile/mobileNavigation';
import { PhoneConfirmSheet, PhoneRetryButton } from '../../../../src/dashboard/frontend/src/components/mobile/PhonePrimitives';

import { MIN_PAN_VERSION } from './config';
import { connectionText } from './connection';
import { useDirectoryMachines, useDirectoryState } from './directory';
import { setCurrentMachineId } from './store';
import type { PairedMachine } from './types';
import { compareVersions } from './version';

/** The directory's close-4001 refusal (`directory-web.ts`). */
export const UNAUTHORIZED_REFUSAL = 'overdeck.ai rejected this sign-in; sign in again';

interface MachinesScreenProps {
  client: DirectoryWebClient;
  paired: readonly PairedMachine[];
  onPair(machine: DirectoryMachine | null): void;
  onSettings(): void;
  /**
   * "Sign in again": the full sign-out (revoke this device on overdeck.ai, reset the keys so the phone gets a
   * new client id, clear storage). Only clearing the stored account would sign in again as the same client.
   */
  onSignInAgain(): Promise<void> | void;
  /** Default `location.assign`: switching machines reloads the page (C-7). */
  navigate?: (path: string) => void;
}

const HEADER_ICON_BUTTON = 'flex min-h-touch min-w-touch items-center justify-center text-muted-foreground active:text-foreground';

export function isOutdated(machine: DirectoryMachine): boolean {
  return compareVersions(machine.serverVersion, MIN_PAN_VERSION) < 0;
}

export function MachinesScreen({ client, paired, onPair, onSettings, onSignInAgain, navigate = (path) => location.assign(path) }: MachinesScreenProps) {
  const state = useDirectoryState(client);
  const machines = useDirectoryMachines(client);
  const [asking, setAsking] = useState(false);
  const pairedIds = new Set(paired.map((m) => m.environmentId));
  const rows = [...machines].sort((a, b) => {
    const pairedOrder = Number(pairedIds.has(b.environmentId)) - Number(pairedIds.has(a.environmentId));
    return pairedOrder !== 0 ? pairedOrder : a.label.localeCompare(b.label);
  });

  const open = (machine: DirectoryMachine) => {
    if (!pairedIds.has(machine.environmentId)) {
      onPair(machine);
      return;
    }
    setCurrentMachineId(machine.environmentId);
    navigate(PHONE_HOME_PATH);
  };

  // A refusal stops the client's own retries, and `start` alone does nothing after one.
  const connectAgain = () => {
    client.stop();
    void client.start();
  };

  return (
    <section data-component="machines-screen" className="flex min-h-0 flex-1 flex-col">
      <MobileScreenHeader
        leading={<OverdeckLockup className="h-6" />}
        trailing={
          <>
            <button type="button" onClick={() => onPair(null)} className={HEADER_ICON_BUTTON}>
              <PlusIcon className="h-5 w-5" aria-hidden />
              <span className="sr-only">Pair a machine</span>
            </button>
            <button type="button" onClick={onSettings} className={`${HEADER_ICON_BUTTON} -mr-2`}>
              <SettingsIcon className="h-5 w-5" aria-hidden />
              <span className="sr-only">Settings</span>
            </button>
          </>
        }
      />
      {state === 'connecting' ? <p className="px-4 pt-3 text-sm text-muted-foreground">Connecting to overdeck.ai…</p> : null}
      {state === 'refused' ? (
        <div className="flex flex-col gap-2 px-4 pt-3">
          <p role="alert" className="text-sm text-phone-danger">{client.refusal}</p>
          {client.refusal === UNAUTHORIZED_REFUSAL ? (
            <button
              type="button"
              onClick={() => setAsking(true)}
              className="min-h-touch w-full rounded-sm border border-border px-3 text-sm font-medium text-foreground"
            >
              Sign in again
            </button>
          ) : (
            <PhoneRetryButton label="Connect again" busy={false} onRetry={connectAgain} />
          )}
        </div>
      ) : null}
      {state === 'off' ? (
        <div className="flex flex-col gap-2 px-4 pt-3">
          <p className="text-sm text-muted-foreground">{connectionText.directoryOffline()}</p>
          <PhoneRetryButton label="Connect again" busy={false} onRetry={connectAgain} />
        </div>
      ) : null}
      {asking ? (
        <PhoneConfirmSheet
          title="Sign in again?"
          consequence="This phone deletes its keys and forgets all paired machines first. After you sign in, you pair each machine again."
          action="Sign in again"
          onConfirm={() => void onSignInAgain()}
          onClose={() => setAsking(false)}
        />
      ) : null}
      {/* PAN-5208 D-14: the faint watermark sits behind the scroller and never takes taps. */}
      <div className="relative min-h-0 flex-1">
        <LogoWatermark />
        <div className="relative h-full overflow-y-auto pb-[env(safe-area-inset-bottom)]">
          <h2 className="px-4 pb-1 pt-4 text-sm font-medium text-foreground">Machines</h2>
          {state === 'online' && rows.length === 0 ? (
            <MobileEmptyState title="No machines yet." detail="Pair a machine to see it here." />
          ) : null}
          <ul>
            {rows.map((machine) => {
              const isPaired = pairedIds.has(machine.environmentId);
              // Advisory only: a development build ahead of the last release reports the old version.
              // Pairing checks the machine's capabilities, and a paired machine has already passed.
              const outdated = !isPaired && isOutdated(machine);
              const disabled = isPaired && !machine.online;
              return (
                <li key={machine.environmentId} className="border-b border-border">
                  <button
                    type="button"
                    data-environment-id={machine.environmentId}
                    disabled={disabled}
                    onClick={() => open(machine)}
                    className="phone-row flex min-h-14 w-full flex-col items-start gap-1 px-4 py-3 text-left active:bg-muted disabled:opacity-60"
                  >
                    <span className="flex w-full flex-wrap items-center gap-x-2">
                      <span
                        aria-label={machine.online ? 'online' : 'offline'}
                        className={`phone-dot ${machine.online ? 'bg-success' : 'bg-muted-foreground'}`}
                      />
                      <span className={`${MOBILE_ROW_TITLE_CLASS} flex-[1_1_6rem]`}>{machine.label}</span>
                      {isPaired ? (
                        <span className="ml-auto shrink-0 rounded-sm border border-border px-1.5 py-0.5 text-[length:var(--phone-text-badge)] font-medium text-muted-foreground">
                          Paired
                        </span>
                      ) : null}
                    </span>
                    <span className={`${MOBILE_ROW_META_CLASS} font-mono`}>{machine.fingerprint}</span>
                    {outdated ? <span className={MOBILE_ROW_META_CLASS}>{connectionText.outdated(machine.label)}</span> : null}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </section>
  );
}
