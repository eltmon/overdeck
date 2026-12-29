/**
 * MobileBrowserTab — one browser tab full screen on the phone (PAN-6051 D-3, D-15, D-17, FR-2, FR-8,
 * WI-9). The tab streams through the shared `BrowserStreamView` with the phone's seams: JPEG
 * quality 50, frames capped at 1280×1280 device px, and `isLinkLive` from the dashboard
 * connection, so an unreachable machine reconnects instead of ending as a sign-in failure.
 *
 * The top line says "Showing on <machine>", or "<machine> is offline…" while the link is down;
 * when someone else controls the tab, the control strip offers Take control. Load failures, a
 * closed tab, an engine that cannot run and an ended session use the desktop pane's messages.
 */
import {
  resolveAddressInput,
  resolveSearchUrlTemplate,
  type BrowserDownloadItem,
  type BrowserStreamInput,
  type BrowserTabSnapshot,
  type BrowserViewerOutput,
} from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { deriveConnectionPhase, useConnectionPhase, useConnectionState } from '../../../lib/connectionState';
import type { BrowserStreamControl } from '../../../lib/browserStream';
import { useBrowserSettings } from '../../Settings/browser/browserSettingsApi';
import { BrowserAgentStrip, BrowserControlStrip } from '../../Stage/panes/browser/BrowserControlStrip';
import { BrowserPaneMessage, type BrowserPaneMessageState } from '../../Stage/panes/browser/BrowserPaneMessage';
import { BrowserStreamView, type BrowserStreamHandle } from '../../Stage/panes/browser/BrowserStreamView';
import { MobileScreenHeader } from '../brand';
import { machineLabelOf, usePhoneCapabilities } from '../phoneCapabilities';
import { desktopSiteResize, readDesktopSite, writeDesktopSite } from './desktopSite';
import { MobileBrowserBar } from './MobileBrowserBar';
import { MobileBrowserDownloads } from './MobileBrowserDownloads';
import { startPictureInPicture } from '../../Stage/panes/browser/browserPictureInPicture';
import { MobileBrowserKeys } from './MobileBrowserKeys';
import { useMobileBrowserFloat } from './mobileBrowserFloatStore';
import { MobileBrowserMenu } from './MobileBrowserMenu';
import { MobileBrowserPrompts, usePhonePrompts } from './MobileBrowserPrompts';
import { getBrowserTab, tabTitle, tabUrl } from './mobileBrowserApi';

/** D-17: the phone streams at quality 50, frames at most 1280×1280 device px. */
export const PHONE_STREAM_QUALITY = 50;
export const PHONE_MAX_FRAME = { width: 1280, height: 1280 } as const;

/** D-15: a dial that fails before open is a refusal only while the dashboard link is live. */
export const phoneLinkLive = () => deriveConnectionPhase(useConnectionState.getState()) === 'live';

export interface MobileBrowserTabProps {
  readonly tabId: string;
  /** Leaves the viewer for the list it came from. */
  readonly onBack: () => void;
  /** PAN-7797: takes control once, when the first `control` message says that someone else or nobody has it. */
  readonly takeOnOpen?: boolean;
  /** PAN-7797: the page opened another tab, such as a sign-in window. */
  readonly onPopup?: (tabId: string) => void;
  /** PAN-7797: the tab does not exist any more; without it, closing the tab here calls `onBack`. */
  readonly onClosed?: () => void;
  /** PAN-7797: this viewer had control and has it no longer. */
  readonly onControlLost?: () => void;
  /** Whether More offers Float (default true). */
  readonly allowFloat?: boolean;
  /** Whether the viewer shows its own header with Back and the page title (default true). */
  readonly header?: boolean;
}


export function MobileBrowserTab({
  tabId,
  onBack,
  takeOnOpen = false,
  onPopup,
  onClosed,
  onControlLost,
  allowFloat = true,
  header = true,
}: MobileBrowserTabProps) {
  const capabilities = usePhoneCapabilities();
  const label = machineLabelOf(capabilities);
  const phase = useConnectionPhase();
  const settings = useBrowserSettings();
  const streamRef = useRef<BrowserStreamHandle | null>(null);
  const initial = useQuery({ queryKey: ['mobile-browser-tab', tabId], queryFn: () => getBrowserTab(tabId), retry: false });
  const [live, setLive] = useState<BrowserTabSnapshot | null>(null);
  const [control, setControl] = useState<BrowserStreamControl | null>(null);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [ended, setEnded] = useState<BrowserPaneMessageState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [streamKey, setStreamKey] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [desktopSite, setDesktopSite] = useState(readDesktopSite);
  const [downloads, setDownloads] = useState<readonly BrowserDownloadItem[]>([]);
  const prompts = usePhonePrompts();
  const [keyboardUp, setKeyboardUp] = useState(false);
  const floatTab = useMobileBrowserFloat((state) => state.float);
  const takeDecided = useRef(false);

  const snapshot = live ?? initial.data ?? null;
  const gone = initial.isSuccess && initial.data === null;
  const send = (input: BrowserStreamInput) => streamRef.current?.send(input) ?? false;
  const controlling = control?.controller === 'you';
  const offline = phase === 'unreachable';
  const onTabClosed = onClosed ?? onBack;

  // The stream of a tab that never existed here reports nothing, so its caller hears it from the read.
  useEffect(() => {
    if (gone) onClosed?.();
  }, [gone, onClosed]);

  const onControl = (next: BrowserStreamControl | null) => {
    setControl(next);
    if (next !== null && !takeDecided.current) {
      takeDecided.current = true;
      if (takeOnOpen && next.controller !== 'you') send({ type: 'takeControl' });
    }
    if (controlling && next?.controller !== 'you') onControlLost?.();
  };

  const onOutput = (output: BrowserViewerOutput) => {
    if (output.type === 'tab') setLive(output.snapshot);
    if (output.type === 'stats') setLatencyMs(output.latencyMs);
    if (output.type === 'downloads') setDownloads(output.items);
    if (output.type === 'popup') onPopup?.(output.tabId);
    prompts.onOutput(output);
  };

  /** D-7: stores the toggle and, while this phone controls the tab, resizes the page at once. */
  const changeDesktopSite = (on: boolean) => {
    writeDesktopSite(on);
    setDesktopSite(on);
    const rect = streamRef.current?.canvas()?.parentElement?.getBoundingClientRect();
    if (!rect || rect.width < 1 || rect.height < 1) return;
    const size = { width: Math.round(rect.width), height: Math.round(rect.height) };
    send({ type: 'resize', ...(on ? desktopSiteResize(size) : size) });
  };

  const go = (text: string) => {
    const template = settings.data ? resolveSearchUrlTemplate(settings.data) : undefined;
    const resolved = resolveAddressInput(text, template);
    if (resolved.kind === 'document') {
      setNotice('Open local files from the dashboard on the machine.');
      return;
    }
    setNotice(null);
    send({ type: 'navigate', url: resolved.url });
  };

  const status = snapshot?.navStatus;
  const message: BrowserPaneMessageState | null =
    ended ?? (gone ? { kind: 'closed' } : status?._tag === 'LoadFailed' ? { kind: 'load-failed', url: status.url, description: status.description } : null);

  return (
    <div className="flex h-full flex-col bg-background" data-component="mobile-browser-tab">
      {header && (
        <MobileScreenHeader
          leading={
            <button type="button" aria-label="Back to tabs" onClick={onBack} className="-ml-2 flex min-h-touch min-w-touch items-center justify-center">
              <ChevronLeft className="h-5 w-5" aria-hidden />
            </button>
          }
          title={snapshot ? tabTitle(snapshot) : 'Browser'}
        />
      )}
      <p role="status" className="shrink-0 truncate px-4 py-1 text-xs text-muted-foreground" data-testid="mobile-browser-machine">
        {offline ? `${label} is offline. The page comes back when it reconnects.` : `Showing on ${label}`}
      </p>
      <BrowserAgentStrip control={control} onTake={() => send({ type: 'takeControl' })} />
      {control && control.controller !== 'you' && control.controller !== 'agent' ? (
        <BrowserControlStrip control={control} latencyMs={latencyMs} onTake={() => send({ type: 'takeControl' })} onRelease={() => send({ type: 'releaseControl' })} />
      ) : null}
      {/* A flex column: the stream view fills it (its .stream class is flex: 1). */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {!gone && (
          <BrowserStreamView
            key={streamKey}
            ref={streamRef}
            tabId={tabId}
            quality={PHONE_STREAM_QUALITY}
            maxFrameSize={PHONE_MAX_FRAME}
            isLinkLive={phoneLinkLive}
            onKeyboardChange={setKeyboardUp}
            {...(desktopSite ? { resizeFor: desktopSiteResize } : {})}
            onOutput={onOutput}
            onControl={onControl}
            onGone={() => {
              setEnded({ kind: 'closed' });
              onClosed?.();
            }}
            onUnavailable={(unavailable) =>
              setEnded({ kind: 'unavailable', reason: unavailable.reason, message: unavailable.message, fixCommand: unavailable.fixCommand ?? null })
            }
            onUnauthorized={() => setEnded({ kind: 'unauthorized' })}
            overlay={<MobileBrowserPrompts tabId={tabId} control={control} snapshot={snapshot} state={prompts.state} done={prompts.done} send={send} />}
          />
        )}
        {message && (
          <div className="absolute inset-0 overflow-y-auto bg-background">
            <BrowserPaneMessage
              state={message}
              tabId={tabId}
              onRetry={() => {
                setEnded(null);
                setStreamKey((key) => key + 1);
              }}
              onReloadPage={() => send({ type: 'reload' })}
              onTabClosed={onTabClosed}
              {...(snapshot ? { owner: snapshot.owner, executionHost: snapshot.executionHost } : {})}
            />
          </div>
        )}
      </div>
      {notice && <p className="shrink-0 px-4 py-1 text-xs text-muted-foreground">{notice}</p>}
      <MobileBrowserDownloads tabId={tabId} items={downloads} />
      {keyboardUp && controlling && <MobileBrowserKeys send={send} onHide={() => streamRef.current?.blurKeyboard()} />}
      <MobileBrowserBar
        url={snapshot ? tabUrl(snapshot) : ''}
        loading={status?._tag === 'Loading'}
        canGoBack={snapshot?.canGoBack ?? false}
        canGoForward={snapshot?.canGoForward ?? false}
        controlling={controlling}
        onBack={() => send({ type: 'history', delta: -1 })}
        onForward={() => send({ type: 'history', delta: 1 })}
        onReload={() => send({ type: 'reload' })}
        onStop={() => send({ type: 'stopLoading' })}
        onGo={go}
        onTypeOnPage={() => streamRef.current?.focusKeyboard()}
        onMore={() => setMenuOpen(true)}
      />
      {menuOpen && (
        <MobileBrowserMenu
          tabId={tabId}
          url={snapshot ? tabUrl(snapshot) : ''}
          control={control}
          {...(snapshot ? { executionHost: snapshot.executionHost } : {})}
          desktopSite={desktopSite}
          onDesktopSite={changeDesktopSite}
          onTakeControl={() => send({ type: 'takeControl' })}
          onReleaseControl={() => send({ type: 'releaseControl' })}
          onTabClosed={onTabClosed}
          onClose={() => setMenuOpen(false)}
          onPictureInPicture={() => {
            const canvas = streamRef.current?.canvas();
            return canvas ? startPictureInPicture(canvas) : Promise.reject(new Error('No picture yet.'));
          }}
          {...(allowFloat
            ? {
                onFloat: () => {
                  floatTab(tabId);
                  onBack();
                },
              }
            : {})}
        />
      )}
    </div>
  );
}
