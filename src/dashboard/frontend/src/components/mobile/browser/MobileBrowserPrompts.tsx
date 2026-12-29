/**
 * Page prompts on the phone (PAN-6051 FR-5, WI-12). A screencast cannot show a page's dialogs,
 * sign-in, file chooser, `<select>` popup, links to other apps or permission asks, so the server
 * holds them and the phone draws them:
 *
 * - JS dialogs ("<origin> says"), HTTP sign-in, file choosing (the phone's own picker through a
 *   hidden `<input type="file">`) and external-app links reuse the desktop's `BrowserPagePrompt`
 *   over the stream; an external-app link asks "Open this <scheme> link on this device?";
 * - a `<select>` popup opens as a bottom sheet of its options;
 * - the page's context menu (after a long press) opens as a bottom sheet (`MobileBrowserContextSheet`);
 * - a site permission request (camera, microphone, …) asks Allow or Block and answers through
 *   `POST /api/browser/tabs/:tabId/permission`, remembered for the site. The page uses the
 *   machine's devices, never the phone's (PRD §7);
 * - a certificate error says what the desktop says: trusting a certificate is not available yet.
 */
import type { BrowserTabSnapshot, BrowserViewerOutput } from '@overdeck/contracts';
import { useState } from 'react';

import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';
import type { BrowserStreamControl } from '../../../lib/browserStream';
import {
  BrowserPagePrompt,
  type BrowserDashboardHandoffOffer,
  type BrowserExternalAppOffer,
  type BrowserFileChooserOffer,
  type BrowserPagePromptProps,
} from '../../Stage/panes/browser/BrowserPagePrompt';
import { MobileBrowserContextSheet, type ContextMenuOffer } from './MobileBrowserContextSheet';
import { MobileSheet, SheetItem } from './MobileSheet';
import { parseUrl } from '../../../lib/parseUrl';

type SelectMenuOffer = Omit<Extract<BrowserViewerOutput, { type: 'selectMenu' }>, 'type'>;

export interface PhonePromptState {
  readonly fileChooser: BrowserFileChooserOffer | null;
  readonly externalApp: BrowserExternalAppOffer | null;
  readonly dashboardHandoff: BrowserDashboardHandoffOffer | null;
  readonly selectMenu: SelectMenuOffer | null;
  /** The page's context menu, after a long press (D-5). */
  readonly contextMenu?: ContextMenuOffer | null;
}

const EMPTY: PhonePromptState = { fileChooser: null, externalApp: null, dashboardHandoff: null, selectMenu: null, contextMenu: null };

/** The offers the stream makes, kept until they are answered or withdrawn. */
export function usePhonePrompts() {
  const [state, setState] = useState<PhonePromptState>(EMPTY);
  const onOutput = (output: BrowserViewerOutput) => {
    if (output.type === 'fileChooser') setState((s) => ({ ...s, fileChooser: { id: output.id, multiple: output.multiple, accept: output.accept } }));
    else if (output.type === 'fileChooserClosed') setState((s) => (s.fileChooser?.id === output.id ? { ...s, fileChooser: null } : s));
    else if (output.type === 'externalApp') setState((s) => ({ ...s, externalApp: { id: output.id, url: output.url, scheme: output.scheme, origin: output.origin } }));
    else if (output.type === 'externalAppClosed') setState((s) => (s.externalApp?.id === output.id ? { ...s, externalApp: null } : s));
    else if (output.type === 'dashboardHandoff') {
      setState((s) => ({ ...s, dashboardHandoff: { id: output.id, route: output.route, connect: output.connect, origin: output.origin } }));
    } else if (output.type === 'dashboardHandoffClosed') setState((s) => (s.dashboardHandoff?.id === output.id ? { ...s, dashboardHandoff: null } : s));
    else if (output.type === 'selectMenu') {
      const { type: _type, ...menu } = output;
      setState((s) => ({ ...s, selectMenu: menu }));
    } else if (output.type === 'selectMenuClosed') setState((s) => (s.selectMenu?.id === output.id ? { ...s, selectMenu: null } : s));
    else if (output.type === 'contextMenu') {
      const { type: _type, ...menu } = output;
      setState((s) => ({ ...s, contextMenu: menu }));
    } else if (output.type === 'control' && output.controller !== 'you') setState((s) => ({ ...s, selectMenu: null, contextMenu: null }));
  };
  const done = (key: keyof PhonePromptState) => setState((s) => ({ ...s, [key]: null }));
  return { state, onOutput, done };
}

export interface MobileBrowserPromptsProps {
  readonly tabId: string;
  readonly control: BrowserStreamControl | null;
  readonly snapshot: BrowserTabSnapshot | null;
  readonly state: PhonePromptState;
  readonly done: (key: keyof PhonePromptState) => void;
  readonly send: BrowserPagePromptProps['send'];
}

/** Drawn over the stream: the page prompt card and, as bottom sheets, select menus and permission asks. */
export function MobileBrowserPrompts({ tabId, control, snapshot, state, done, send }: MobileBrowserPromptsProps) {
  const [error, setError] = useState<string | null>(null);
  const menu = control?.controller === 'you' ? state.selectMenu : null;
  return (
    <>
      <BrowserPagePrompt
        tabId={tabId}
        control={control}
        fileChooser={state.fileChooser}
        externalApp={state.externalApp}
        dashboardHandoff={state.dashboardHandoff}
        send={send}
        onFileChooserDone={() => done('fileChooser')}
        onExternalAppDone={() => done('externalApp')}
        onDashboardHandoffDone={() => done('dashboardHandoff')}
        onError={setError}
        externalAppTitle={(scheme) => `Open this ${scheme} link on this device?`}
      />
      {menu && (
        <MobileSheet title="Choose an option" onClose={() => done('selectMenu')}>
          <div role="listbox" aria-label="Options" className="flex flex-col">
            {menu.options.map((option, index) => (
              <SheetItem
                key={`${index}:${option.label}`}
                label={option.label || ' '}
                disabled={option.disabled}
                checked={index === menu.selectedIndex}
                onClick={() => {
                  send({ type: 'selectMenu', id: menu.id, index });
                  done('selectMenu');
                }}
              />
            ))}
          </div>
        </MobileSheet>
      )}
      {control?.controller === 'you' && state.contextMenu && (
        <MobileBrowserContextSheet
          menu={state.contextMenu}
          pageUrl={snapshot && snapshot.navStatus._tag !== 'Idle' ? snapshot.navStatus.url : ''}
          send={send}
          onClose={() => done('contextMenu')}
        />
      )}
      {snapshot?.permissionRequest && <PermissionSheet key={snapshot.permissionRequest.requestId} tabId={tabId} request={snapshot.permissionRequest} />}
      {snapshot?.certificateError && (
        <p role="status" className="absolute inset-x-0 top-0 bg-card px-4 py-2 text-xs text-muted-foreground">
          This site's certificate is not trusted. Trusting a certificate is not available yet.
        </p>
      )}
      {error && (
        <p role="alert" className="absolute inset-x-0 bottom-0 bg-card px-4 py-2 text-xs text-phone-danger">
          {error}
        </p>
      )}
    </>
  );
}

const PERMISSION_NAMES: Record<string, string> = {
  camera: 'use the camera',
  microphone: 'use the microphone',
  geolocation: 'know your location',
  notifications: 'show notifications',
  'clipboard-read': 'read the clipboard',
};

function PermissionSheet({ tabId, request }: { tabId: string; request: NonNullable<BrowserTabSnapshot['permissionRequest']> }) {
  const [answered, setAnswered] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (answered) return null;
  const host = parseUrl(request.origin)?.host || request.origin;
  const answer = async (decision: 'allow' | 'block') => {
    setError(null);
    const response = await fetch(`/api/browser/tabs/${encodeURIComponent(tabId)}/permission`, {
      method: 'POST',
      credentials: 'include',
      headers: await dashboardMutationJsonHeaders(),
      body: JSON.stringify({ requestId: request.requestId, decision, remember: true }),
    }).catch(() => null);
    if (response?.ok) setAnswered(true);
    else setError('The answer did not reach the tab. Try again.');
  };
  return (
    <MobileSheet title={`${host} wants to ${PERMISSION_NAMES[request.permission] ?? request.permission}`} onClose={() => void answer('block')} closable={false}>
      <p className="text-xs text-muted-foreground">
        The page runs on the machine, so it uses the machine's devices, not this phone's.
        {request.platformNote ? ` ${request.platformNote}` : ''}
      </p>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={() => void answer('block')} className="min-h-touch rounded-md px-4 text-sm text-foreground active:bg-muted">
          Block
        </button>
        <button type="button" onClick={() => void answer('allow')} className="min-h-touch rounded-md border border-border px-4 text-sm font-medium text-foreground active:bg-muted">
          Allow
        </button>
      </div>
      {error && <p className="text-xs text-phone-danger">{error}</p>}
    </MobileSheet>
  );
}
