/**
 * Renders a Settings → Anywhere dialog opened from outside Settings (PAN-4869):
 * the command palette calls `openAnywhereDialog`, and this host — mounted once
 * in main.tsx — renders the same dialog component the Settings page renders,
 * over whatever page the operator is on. The Tailscale dialog is gated here:
 * only a root session (a browser on this machine) may open it (D7). Link a
 * machine gets the agent request id a machine-link card opened it with
 * (PAN-4942 D-11).
 *
 * PAN-5801: loading `/settings?connect-bot=<platform>` opens Connect a bot with
 * that bot selected (an unknown id selects Hermes) and removes the parameter
 * from the address bar. PAN-7895: the add-people address (`addPeopleLink.ts`) is
 * read the same way; its picker is on the Settings page that the hash opens.
 */
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useAnywhereDialogStore, openAnywhereDialog } from './anywhereDialogStore';
import { ANYWHERE_STATUS_QUERY_KEY, loadAnywhereStatus } from './anywhereApi';
import { LinkMachineDialog } from './LinkMachineDialog';
import { AddFlyMachineDialog } from './AddFlyMachineDialog';
import { AddSshMachineDialog } from './AddSshMachineDialog';
import { SetUpPhoneDialog } from './SetUpPhoneDialog';
import { PairDeviceDialog } from './PairDeviceDialog';
import { ConnectBotDialog } from './ConnectBotDialog';
import { readAddPeopleLink, stripAddPeopleLink, useAddPeopleStore } from './addPeopleLink';
import { isBotPlatform, type BotPlatform } from './botSnippets';

const TailscaleSetupDialog = lazy(() => import('./TailscaleSetupDialog').then((m) => ({ default: m.TailscaleSetupDialog })));

/** PAN-5801: the `connect-bot` request in this page load's URL, or null. A pure read. */
function readConnectBotLink(): { platform: BotPlatform | undefined } | null {
  if (window.location.pathname !== '/settings') return null;
  const params = new URLSearchParams(window.location.search);
  if (!params.has('connect-bot')) return null;
  const requested = params.get('connect-bot') ?? '';
  return { platform: isBotPlatform(requested) ? requested : undefined };
}

/** Removes `connect-bot` from the address bar, keeping other parameters, the hash and history state. */
function stripConnectBotParam(): void {
  const params = new URLSearchParams(window.location.search);
  params.delete('connect-bot');
  const query = params.toString();
  window.history.replaceState(
    window.history.state,
    '',
    `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`,
  );
}

export function AnywhereDialogHost() {
  const dialog = useAnywhereDialogStore((s) => s.dialog);
  const close = useAnywhereDialogStore((s) => s.close);
  const agentRequestId = useAnywhereDialogStore((s) => s.agentRequestId);
  const platform = useAnywhereDialogStore((s) => s.platform);
  const peer = useAnywhereDialogStore((s) => s.peer);
  // Captured during the first render, before any mount effect (App's included) can touch the URL.
  const [connectBotLink] = useState(readConnectBotLink);
  const [addPeopleLink] = useState(readAddPeopleLink);
  const handledLink = useRef(false);
  const handledAddPeople = useRef(false);
  const wantsTailscale = dialog === 'tailscale-setup';
  const { data: status, isError } = useQuery({
    queryKey: ANYWHERE_STATUS_QUERY_KEY,
    queryFn: loadAnywhereStatus,
    enabled: wantsTailscale,
  });
  const tailscaleAllowed = status?.viewer?.kind === 'root-session';

  useEffect(() => {
    if (!wantsTailscale) return;
    if (isError || (status && !tailscaleAllowed)) {
      toast.info('Tailscale can be set up only from a browser on this machine.');
      close();
    }
  }, [wantsTailscale, isError, status, tailscaleAllowed, close]);

  useEffect(() => {
    if (!connectBotLink || handledLink.current) return;
    handledLink.current = true;
    openAnywhereDialog('connect-bot', connectBotLink.platform ? { platform: connectBotLink.platform } : undefined);
    stripConnectBotParam();
  }, [connectBotLink]);

  useEffect(() => {
    if (!addPeopleLink || handledAddPeople.current) return;
    handledAddPeople.current = true;
    useAddPeopleStore.getState().open(addPeopleLink);
    stripAddPeopleLink();
  }, [addPeopleLink]);

  return (
    <>
      <LinkMachineDialog open={dialog === 'link-machine'} onClose={close} agentRequestId={agentRequestId} peer={peer} />
      <AddFlyMachineDialog open={dialog === 'add-fly-machine'} onClose={close} />
      <AddSshMachineDialog open={dialog === 'add-ssh-machine'} onClose={close} />
      <SetUpPhoneDialog open={dialog === 'set-up-phone'} onClose={close} />
      <PairDeviceDialog open={dialog === 'pair-device'} onClose={close} />
      {wantsTailscale && tailscaleAllowed && (
        <Suspense fallback={null}>
          <TailscaleSetupDialog open onClose={close} onPair={() => openAnywhereDialog('pair-device')} />
        </Suspense>
      )}
      <ConnectBotDialog open={dialog === 'connect-bot'} onClose={close} initialPlatform={platform ?? undefined} />
    </>
  );
}
