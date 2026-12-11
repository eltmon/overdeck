/**
 * Settings → Browser → Desktop app (PAN-6050 WI-23, D-20, FR-16): whether the desktop app renders
 * tabs natively, whether this machine serves the preview tunnel (locked by a managed policy when
 * the organization sets it), and how to make Overdeck the default browser (macOS only, D-17).
 * The toggles are server config, so they stay editable outside the desktop app.
 */
import { Toggle } from '../Shared/Toggle';
import { ForwardedPortsList } from './ForwardedPortsList';
import { useBrowserSettings, useWriteBrowserSettings } from './browserSettingsApi';

export const OUTSIDE_DESKTOP_NOTE = 'These settings apply when you use the Overdeck desktop app.';
export const DEFAULT_BROWSER_MACOS = 'To make Overdeck your default browser, choose it in System Settings → Desktop & Dock → Default web browser.';
export const DEFAULT_BROWSER_ELSEWHERE = 'Setting Overdeck as the default browser is available on macOS.';
export const TUNNEL_LOCKED_ON = "Your organization's policy keeps the preview tunnel on.";

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function DesktopPanel() {
  const { data, error } = useBrowserSettings();
  const write = useWriteBrowserSettings();
  const desktop = data?.desktop;
  const busy = !desktop || write.isPending;
  const inDesktopApp = typeof window !== 'undefined' && window.overdeckBridge?.isDesktopApp() === true;
  const lockSentence = desktop?.previewTunnelLocked ? (desktop.previewTunnelReason ?? TUNNEL_LOCKED_ON) : null;
  return (
    <div className="divide-y divide-border" data-desktop-panel>
      {inDesktopApp ? null : <p className="py-2 text-xs text-muted-foreground">{OUTSIDE_DESKTOP_NOTE}</p>}

      <div className="flex items-center justify-between gap-4 py-3">
        <div className="min-w-0">
          <span className="text-sm font-medium text-foreground">Render tabs natively</span>
          <p className="text-xs text-muted-foreground mt-0.5">New tabs open in the desktop app itself instead of as a stream.</p>
        </div>
        <Toggle
          ariaLabel="Render tabs natively"
          checked={desktop?.nativeRender ?? true}
          disabled={busy}
          onChange={(nativeRender) => write.mutate({ desktop: { nativeRender } })}
        />
      </div>

      <div className="flex items-center justify-between gap-4 py-3">
        <div className="min-w-0">
          <span className="text-sm font-medium text-foreground">Preview tunnel</span>
          <p className="text-xs text-muted-foreground mt-0.5" data-tunnel-note>
            {lockSentence ?? desktop?.previewTunnelReason ?? "Lets a desktop app connected to this machine open its localhost pages natively."}
          </p>
        </div>
        <Toggle
          ariaLabel="Preview tunnel"
          checked={desktop ? desktop.previewTunnelReason === null : true}
          disabled={busy}
          locked={desktop?.previewTunnelLocked === true}
          onChange={(previewTunnel) => write.mutate({ desktop: { previewTunnel } })}
        />
      </div>

      <div className="py-3" id="browser-forwarded-ports">
        <span className="text-sm font-medium text-foreground">Forwarded ports</span>
        <ForwardedPortsList />
      </div>

      <div className="py-3">
        <span className="text-sm font-medium text-foreground">Default browser</span>
        <p className="text-xs text-muted-foreground mt-0.5" data-default-browser>
          {desktop?.platform === 'darwin' ? DEFAULT_BROWSER_MACOS : DEFAULT_BROWSER_ELSEWHERE}
        </p>
      </div>
      {(error ?? write.error) && <p className="text-xs text-destructive">{messageOf(error ?? write.error)}</p>}
    </div>
  );
}
