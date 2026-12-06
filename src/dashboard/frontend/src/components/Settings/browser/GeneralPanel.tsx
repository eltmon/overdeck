/** Settings → Browser → General (PAN-6039 WI-40). */
import {
  BROWSER_VIEWPORT_PRESETS,
  BROWSER_ZOOM_PERCENTS,
  isValidSearchUrlTemplate,
  type BrowserAppearance,
  type BrowserGeneralSettings,
  type BrowserOpenLinksIn,
  type BrowserSearchEngine,
  type BrowserViewportSetting,
  type BrowserZoomPercent,
} from '@overdeck/contracts';
import { useEffect, useState } from 'react';
import { Segmented } from './Segmented';
import { useBrowserSettings, useWriteBrowserSettings } from './browserSettingsApi';

const CONTROL_CLASS =
  'h-8 min-w-48 rounded-md border border-border bg-background px-2.5 text-sm text-foreground';

const SEARCH_ENGINES: ReadonlyArray<{ value: BrowserSearchEngine; label: string }> = [
  { value: 'duckduckgo', label: 'DuckDuckGo' },
  { value: 'google', label: 'Google' },
  { value: 'bing', label: 'Bing' },
  { value: 'brave', label: 'Brave' },
  { value: 'kagi', label: 'Kagi' },
  { value: 'ecosia', label: 'Ecosia' },
  { value: 'custom', label: 'Custom' },
];

const OPEN_LINKS: ReadonlyArray<{ value: BrowserOpenLinksIn; label: string }> = [
  { value: 'overdeck', label: 'Overdeck browser' },
  { value: 'system', label: 'System browser' },
];
const APPEARANCES: ReadonlyArray<{ value: BrowserAppearance; label: string }> = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

function Row({ label, help, children }: { label: string; help?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-3">
      <div className="min-w-0">
        <span className="text-sm font-medium text-foreground">{label}</span>
        {help && <p className="mt-0.5 text-xs text-muted-foreground">{help}</p>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function validHomePage(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function viewportValue(setting: BrowserViewportSetting): string {
  return setting._tag === 'Fill' ? 'fill' : setting._tag === 'Preset' ? setting.presetId : 'freeform';
}

export function GeneralPanel() {
  const settings = useBrowserSettings();
  const write = useWriteBrowserSettings();
  const [draft, setDraft] = useState<BrowserGeneralSettings>();
  const [homeMode, setHomeMode] = useState<'new-tab' | 'url'>('new-tab');

  useEffect(() => {
    if (!settings.data) return;
    setDraft(settings.data);
    setHomeMode(settings.data.homePage === null ? 'new-tab' : 'url');
  }, [settings.data]);

  const save = (patch: Partial<BrowserGeneralSettings>) => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
    write.mutate(patch);
  };

  if (!draft) {
    return settings.error ? <p className="text-xs text-destructive">{settings.error.message}</p> : <p className="text-xs text-muted-foreground">Loading…</p>;
  }

  const customError =
    draft.searchEngine === 'custom' && draft.customSearchUrl !== '' && !isValidSearchUrlTemplate(draft.customSearchUrl)
      ? 'The template needs %s.'
      : null;
  const homeError = homeMode === 'url' && draft.homePage !== null && !validHomePage(draft.homePage) ? 'Enter an http(s) URL.' : null;

  return (
    <div>
      <Row
        label="Search engine"
        help={
          <>
            Used by the address bar. Custom takes a URL with <code>%s</code> where the search words go.
          </>
        }
      >
        <select
          aria-label="Search engine"
          className={CONTROL_CLASS}
          value={draft.searchEngine}
          disabled={write.isPending}
          onChange={(event) => save({ searchEngine: event.target.value as BrowserSearchEngine })}
        >
          {SEARCH_ENGINES.map((engine) => <option key={engine.value} value={engine.value}>{engine.label}</option>)}
        </select>
        {draft.searchEngine === 'custom' && (
          <div className="mt-2">
            <input
              aria-label="Custom search URL"
              className={`${CONTROL_CLASS} w-80`}
              value={draft.customSearchUrl}
              placeholder="https://search.example/?q=%s"
              onChange={(event) => {
                const customSearchUrl = event.target.value;
                setDraft((current) => (current ? { ...current, customSearchUrl } : current));
                if (customSearchUrl === '' || isValidSearchUrlTemplate(customSearchUrl)) write.mutate({ customSearchUrl });
              }}
            />
            {customError && <p role="alert" className="mt-1 text-xs text-destructive">{customError}</p>}
          </div>
        )}
      </Row>

      <Row label="Open links from conversations and terminals in" help="Shift-click opens the other one.">
        <Segmented label="Open links in" value={draft.openLinksIn} options={OPEN_LINKS} onChange={(openLinksIn) => save({ openLinksIn })} disabled={write.isPending} />
      </Row>

      <Row label="Home page" help="What a new tab shows.">
        <Segmented
          label="Home page"
          value={homeMode}
          options={[{ value: 'new-tab', label: 'New-tab page' }, { value: 'url', label: 'URL' }]}
          onChange={(mode) => {
            setHomeMode(mode);
            if (mode === 'new-tab') save({ homePage: null });
            else setDraft((current) => (current ? { ...current, homePage: current.homePage ?? '' } : current));
          }}
          disabled={write.isPending}
        />
        {homeMode === 'url' && (
          <div className="mt-2">
            <input
              aria-label="Home page URL"
              className={`${CONTROL_CLASS} w-80`}
              value={draft.homePage ?? ''}
              placeholder="https://example.com/"
              onChange={(event) => {
                const homePage = event.target.value;
                setDraft((current) => (current ? { ...current, homePage } : current));
                if (validHomePage(homePage)) write.mutate({ homePage });
              }}
            />
            {homeError && <p role="alert" className="mt-1 text-xs text-destructive">{homeError}</p>}
          </div>
        )}
      </Row>

      <Row label="Default zoom">
        <select
          aria-label="Default zoom"
          className={CONTROL_CLASS}
          value={draft.defaultZoom}
          disabled={write.isPending}
          onChange={(event) => save({ defaultZoom: Number(event.target.value) as BrowserZoomPercent })}
        >
          {BROWSER_ZOOM_PERCENTS.map((percent) => <option key={percent} value={percent}>{percent}%</option>)}
        </select>
      </Row>

      <Row label="Default appearance" help="Asks pages for a light or dark theme.">
        <Segmented label="Default appearance" value={draft.defaultAppearance} options={APPEARANCES} onChange={(defaultAppearance) => save({ defaultAppearance })} disabled={write.isPending} />
      </Row>

      <Row label="Default viewport" help="Device presets live in the toolbar ⋯ menu.">
        <select
          aria-label="Default viewport"
          className={CONTROL_CLASS}
          value={viewportValue(draft.defaultViewport)}
          disabled={write.isPending}
          onChange={(event) => {
            if (event.target.value === 'fill') return save({ defaultViewport: { _tag: 'Fill' } });
            const preset = BROWSER_VIEWPORT_PRESETS.find((entry) => entry.id === event.target.value);
            if (preset) save({ defaultViewport: { _tag: 'Preset', presetId: preset.id, orientation: preset.width >= preset.height ? 'landscape' : 'portrait' } });
          }}
        >
          <option value="fill">Fill</option>
          {draft.defaultViewport._tag === 'Freeform' && <option value="freeform" disabled>Custom {draft.defaultViewport.width} × {draft.defaultViewport.height}</option>}
          {BROWSER_VIEWPORT_PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
        </select>
      </Row>

      {write.error && <p className="text-xs text-destructive">{write.error.message}</p>}
    </div>
  );
}
