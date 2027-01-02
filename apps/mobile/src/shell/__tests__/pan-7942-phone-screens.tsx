/**
 * The page behind `src/dashboard/frontend/tests/pan-7942-phone-themes.spec.ts`: the real `/m` app and the real screens of the phone
 * app's shell, with the three theme sheets in the order `apps/mobile/src/main.tsx` loads them. The path
 * picks the screen: `/m…` or `/shell/<name>`. Nothing here styles a component.
 */
import '../../../../../src/dashboard/frontend/src/index.css';
import '../../../../../src/dashboard/frontend/src/themes/blueprint.css';
import '../../../../../src/dashboard/frontend/src/themes/studio.css';

import type { DirectoryMachine } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ComponentProps, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

import { launchArtHtml } from '../launchArt';
import { MachinesScreen } from '../MachinesScreen';
import { PairScreen } from '../PairScreen';
import { PhoneLaunch } from '../PhoneLaunch';
import { choosePhoneTheme, usePhoneTheme } from '../phoneTheme';
import { PhoneThemePicker } from '../PhoneThemePicker';
import { RemovedScreen } from '../RemovedScreen';
import { SettingsScreen } from '../SettingsScreen';
import { SignInScreen } from '../SignInScreen';
import { barSurface } from '../systemBars';
import type { PairedMachine } from '../types';
import { DialogProvider } from '../../../../../src/dashboard/frontend/src/components/DialogProvider';
import { MobileBrowserBar } from '../../../../../src/dashboard/frontend/src/components/mobile/browser/MobileBrowserBar';
import { MobileSheet, SheetItem } from '../../../../../src/dashboard/frontend/src/components/mobile/browser/MobileSheet';
import MobileApp from '../../../../../src/dashboard/frontend/src/components/mobile/MobileApp';
import { MobilePairScreen } from '../../../../../src/dashboard/frontend/src/components/mobile/MobilePairScreen';
import { PhoneAppearance, PhoneStatus } from '../../../../../src/dashboard/frontend/src/components/mobile/PhoneAppearance';
import { PhoneBackHeader, PhoneListState, PhoneRow, PhoneSheet } from '../../../../../src/dashboard/frontend/src/components/mobile/PhonePrimitives';
import { ProjectTeamDialogHost } from '../../../../../src/dashboard/frontend/src/components/project/team/projectTeamDialog';
import { SkillsPanelHost } from '../../../../../src/dashboard/frontend/src/components/skills/SkillsPanel';

const none = () => {};
const never = () => new Promise<never>(none);

function machine(id: string, label: string, online: boolean, serverVersion: string): DirectoryMachine {
  return { environmentId: id, label, publicKeyHex: '0'.repeat(64), fingerprint: '0000-1111-2222-3333-4444', online, lastSeenAt: '2026-12-29T12:00:00.000Z', serverVersion, endpoints: [] };
}

const MACHINES = [machine('a', 'studio-workstation-with-a-long-name', true, '9.9.9'), machine('b', 'laptop', false, '9.9.9'), machine('c', 'old-server', true, '0.0.1')];
const PAIRED = [{ environmentId: 'a', label: 'studio-workstation-with-a-long-name' }, { environmentId: 'b', label: 'laptop' }] as unknown as PairedMachine[];
const DIRECTORY = { state: 'online', machines: MACHINES, refusal: null, onStateChange: () => none } as unknown as ComponentProps<typeof MachinesScreen>['client'];

/** Settings below a sheet that has a draft and the theme picker, so the previews are measured on a raised surface too (PAN-7975). */
function ThemeSheet() {
  return (
    <>
      {SHELL.settings!()}
      <PhoneSheet title="A sheet with a draft" onClose={none}>
        <input aria-label="Draft" className="min-h-touch w-full rounded-sm border border-border bg-background px-3 text-sm text-foreground" />
        <PhoneThemePicker value={usePhoneTheme().manual} onChange={choosePhoneTheme} />
      </PhoneSheet>
    </>
  );
}

const SHELL: Record<string, () => ReactNode> = {
  'theme-sheet': () => <ThemeSheet />,
  machines: () => <MachinesScreen client={DIRECTORY} paired={PAIRED} onPair={none} onSettings={none} onSignInAgain={none} navigate={none} />,
  pair: () => <PairScreen initialLink="not a pairing link" labelFor={() => 'laptop'} pair={never} onPaired={none} onCancel={none} />,
  'sign-in': () => <SignInScreen onSignIn={never} error="overdeck.ai did not answer. Try again." />,
  launch: () => (
    <PhoneLaunch
      stage=""
      failure="studio-workstation-with-a-long-name did not prove the identity in the pairing code. Pair again from its Settings."
      retrying={false}
      onRetry={none}
      onMachines={none}
    />
  ),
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
  // The address field of a browser tab needs a live stream on `/m`, so the bar stands alone here (PAN-8568).
  'browser-bar': () => (
    <MobileBrowserBar url="https://example.com/a/page" controlling loading={false} canGoBack={false} canGoForward={false} onBack={none} onForward={none} onReload={none} onStop={none} onGo={none} />
  ),
  primitives: () => (
    <div className="phone-scroll-column flex min-h-0 flex-1 flex-col overflow-y-auto">
      <PhoneBackHeader title="A page with a title that is longer than one line" onBack={none} />
      <PhoneRow title="A row with a title that is much longer than one line of a phone" meta="details of the row" age="3h ago" onOpen={none} />
      <PhoneListState phase="empty" loading="" empty={{ title: 'Nothing here.', detail: 'Things show up here.' }} error={{ title: '' }} retry="" retrying={false} onRetry={none} />
      <PhoneListState phase="error" loading="" error={{ title: 'Couldn’t load the rows.', detail: 'The machine did not answer.' }} retry="Load the rows again" retrying={false} onRetry={none} />
      <PhoneSheet title="A sheet with a form" onClose={none}>
        <input aria-label="Name" placeholder="A name" className="min-h-touch w-full rounded-sm border border-border bg-background px-3 text-sm text-foreground" />
        <SheetItem label="Save" onClick={none} />
      </PhoneSheet>
    </div>
  ),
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

// The spec asks what the shell would tell the system bars (PAN-7975).
Object.assign(window, { barSurface });

// As vite.config.ts puts it into the app's index.html.
const launchStyle = document.createElement('style');
launchStyle.textContent = launchArtHtml().style;
document.head.append(launchStyle);

const name = location.pathname.startsWith('/shell/') ? location.pathname.slice('/shell/'.length) : null;
// The app reads some queries that the desktop's boot fills; here they stay empty.
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: () => null } } });
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queryClient}>
    <DialogProvider>{name === null ? <MobileApp /> : <PhoneAppearance name="mobile-shell">{SHELL[name]!()}</PhoneAppearance>}<SkillsPanelHost /><ProjectTeamDialogHost /></DialogProvider>
  </QueryClientProvider>,
);
