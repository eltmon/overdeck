/**
 * The page behind `pan-7942-phone-themes.spec.ts`: the real `/m` app and the real screens of the phone
 * app's shell, with the three theme sheets in the order `apps/mobile/src/main.tsx` loads them. The path
 * picks the screen: `/m…` or `/shell/<name>`. Nothing here styles a component.
 */
import '../../src/index.css';
import '../../src/themes/blueprint.css';
import '../../src/themes/studio.css';

import type { DirectoryMachine } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ComponentProps, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

import { MachinesScreen } from '../../../../../apps/mobile/src/shell/MachinesScreen';
import { PairScreen } from '../../../../../apps/mobile/src/shell/PairScreen';
import { RemovedScreen } from '../../../../../apps/mobile/src/shell/RemovedScreen';
import { SettingsScreen } from '../../../../../apps/mobile/src/shell/SettingsScreen';
import { SignInScreen } from '../../../../../apps/mobile/src/shell/SignInScreen';
import type { PairedMachine } from '../../../../../apps/mobile/src/shell/types';
import { DialogProvider } from '../../src/components/DialogProvider';
import { MobileSheet, SheetItem } from '../../src/components/mobile/browser/MobileSheet';
import MobileApp from '../../src/components/mobile/MobileApp';
import { MobilePairScreen } from '../../src/components/mobile/MobilePairScreen';
import { PhoneAppearance, PhoneStatus } from '../../src/components/mobile/PhoneAppearance';

const none = () => {};
const never = () => new Promise<never>(none);

function machine(id: string, label: string, online: boolean, serverVersion: string): DirectoryMachine {
  return { environmentId: id, label, publicKeyHex: '0'.repeat(64), fingerprint: '0000-1111-2222-3333-4444', online, lastSeenAt: '2026-12-29T12:00:00.000Z', serverVersion, endpoints: [] };
}

const MACHINES = [machine('a', 'studio-workstation-with-a-long-name', true, '9.9.9'), machine('b', 'laptop', false, '9.9.9'), machine('c', 'old-server', true, '0.0.1')];
const PAIRED = [{ environmentId: 'a', label: 'studio-workstation-with-a-long-name' }, { environmentId: 'b', label: 'laptop' }] as unknown as PairedMachine[];
const DIRECTORY = { state: 'online', machines: MACHINES, refusal: null, onStateChange: () => none } as unknown as ComponentProps<typeof MachinesScreen>['client'];

const SHELL: Record<string, () => ReactNode> = {
  machines: () => <MachinesScreen client={DIRECTORY} paired={PAIRED} onPair={none} onSettings={none} onSignInAgain={none} navigate={none} />,
  pair: () => <PairScreen initialLink="not a pairing link" labelFor={() => 'laptop'} pair={never} onPaired={none} onCancel={none} />,
  'sign-in': () => <SignInScreen onSignIn={never} error="overdeck.ai did not answer. Try again." />,
  removed: () => <RemovedScreen label="laptop" onPairAgain={none} onForget={none} />,
  settings: () => (
    <SettingsScreen
      account={{ label: 'octocat', deviceId: 'device-0001' } as ComponentProps<typeof SettingsScreen>['account']}
      machines={PAIRED}
      liveActivity={{ available: true, allowed: true, enabled: true, onChange: none }}
      onForget={none}
      onSignOut={never}
      onBack={none}
      notifications={{
        enabled: true, permission: 'granted', platform: 'ios', onChange: none, prefs: { v: 1, pause: null, muted: ['finished'] },
        onPause: none, onResume: none, onToggleCategory: none, unsynced: [{ label: 'laptop', status: 'pending' }],
      }}
      appearance="system"
      onAppearanceChange={none}
      onDeleteAccount={none}
    />
  ),
  'web-pair': () => <MobilePairScreen />,
  statuses: () => (
    <>
      <PhoneStatus status="running">Live</PhoneStatus>
      <PhoneStatus status="waiting">Waiting for you</PhoneStatus>
      <PhoneStatus status="failed">Failed</PhoneStatus>
      <PhoneStatus status="completed">Done</PhoneStatus>
      <MobileSheet title="Page actions" onClose={none}>
        <SheetItem label="Desktop site" detail="Ask for the wide layout" checked onClick={none} />
        <SheetItem label="Copy the address" onClick={none} />
        <PhoneStatus status="running">Live</PhoneStatus>
        <PhoneStatus status="waiting">Waiting for you</PhoneStatus>
        <PhoneStatus status="failed">Failed</PhoneStatus>
        <PhoneStatus status="completed">Done</PhoneStatus>
      </MobileSheet>
    </>
  ),
};

const name = location.pathname.startsWith('/shell/') ? location.pathname.slice('/shell/'.length) : null;
// The app reads some queries that the desktop's boot fills; here they stay empty.
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: () => null } } });
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queryClient}>
    <DialogProvider>{name === null ? <MobileApp /> : <PhoneAppearance name="mobile-shell">{SHELL[name]!()}</PhoneAppearance>}</DialogProvider>
  </QueryClientProvider>,
);
