import { DESIGN_LANGUAGE_IDS, DESIGN_LANGUAGES, settingsPlaceLabel } from '@overdeck/contracts';
import { useState } from 'react';
import { Check, PanelLeft, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { type UIPreferences } from '../../../hooks/useUIPreferences';
import { useDesignLanguage } from '../../../hooks/useDesignLanguage';
import { ThemeDialogPreview } from './ThemeDialogPreview';
import { ColorThemeSection } from './ColorThemeSection';
import { LightDarkChoice } from './LightDarkChoice';
import { currentPlatform } from '../../../lib/shortcuts/keys';
import { settingsPlaceProps } from '../settingsPlace';
import { StatusColorTable } from '../../shared/StatusColorTable';

interface AppearanceSectionProps {
  uiPrefs: UIPreferences;
  updateUIPrefs: (patch: Partial<UIPreferences>) => void;
}

const THEME_CARDS = DESIGN_LANGUAGE_IDS.map((id) => ({ id, ...DESIGN_LANGUAGES[id] }));

export function AppearanceSection({ uiPrefs, updateUIPrefs }: AppearanceSectionProps) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const designLanguage = useDesignLanguage((state) => state.designLanguage);
  const setDesignLanguage = useDesignLanguage((state) => state.setDesignLanguage);
  const zoomKey = currentPlatform() === 'mac' ? '⌘' : 'Ctrl';

  return (
    <section {...settingsPlaceProps('appearance')} className="py-6 scroll-mt-4">
      <h2 className="text-foreground text-base font-semibold tracking-tight mb-4">
        {settingsPlaceLabel('appearance')}
      </h2>

      <LightDarkChoice />

      <div className="mb-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-medium text-foreground">Overdeck Theme</span>
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={() => setPreviewOpen(true)}
            className="rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
          >
            Preview dialog
          </button>
        </div>
        {previewOpen && <ThemeDialogPreview initialTheme={designLanguage} onClose={() => setPreviewOpen(false)} />}
        <p className="text-xs text-muted-foreground mt-0.5 mb-3">
          Each theme has a light and a dark mode. Custom terminal colors stay in effect.
        </p>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-3">
          {THEME_CARDS.map((card) => {
            const isSelected = designLanguage === card.id;
            return (
              <button
                key={card.id}
                type="button"
                aria-pressed={isSelected}
                data-testid={`theme-card-${card.id}`}
                onClick={async () => {
                  try {
                    await setDesignLanguage(card.id);
                  } catch (err) {
                    toast.error(`Failed to save Overdeck Theme: ${err instanceof Error ? err.message : String(err)}`);
                  }
                }}
                className={`flex flex-col rounded-lg border p-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-primary ${
                  isSelected ? 'border-primary bg-muted ring-1 ring-primary' : 'border-border bg-background/60 hover:border-muted-foreground hover:bg-muted/30'
                }`}
              >
                <span
                  aria-hidden="true"
                  data-theme={card.id}
                  data-testid={`theme-specimen-${card.id}`}
                  className="block w-full overflow-hidden rounded-md border border-border bg-background font-body text-foreground"
                >
                  <span
                    data-testid={`theme-specimen-header-${card.id}`}
                    className="chrome-control flex items-center gap-1.5 border-b border-chrome-border bg-chrome px-2 py-1 font-display text-[11px] font-semibold text-foreground"
                  >
                    <PanelLeft size={12} className="text-primary" />
                    Overdeck
                  </span>
                  <span className="flex">
                    <span className="flex w-2/5 min-w-[68px] flex-col justify-center gap-1.5 border-r border-border bg-nav p-1 text-[10px]">
                      <span className="px-2 text-muted-foreground">Inbox</span>
                      <span className="selected-row rounded-sm px-2 py-0.5 font-medium">Selected</span>
                    </span>
                    <span className="flex flex-1 items-center justify-center gap-2">
                      <span className="font-display text-xl font-semibold">Aa</span>
                      <span className="flex items-center gap-0.5 rounded-md bg-primary px-1.5 py-1 text-[10px] font-medium text-primary-foreground">
                        <Plus size={10} /> New
                      </span>
                    </span>
                  </span>
                </span>
                <span className="mt-2 flex w-full items-center justify-between px-1 text-sm font-medium text-foreground">
                  {card.name}
                  {isSelected && <Check aria-hidden="true" size={16} className="text-primary" />}
                </span>
                <span className="mt-0.5 px-1 pb-1 text-xs text-muted-foreground">{card.description}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="mb-6" data-testid="text-size-help">
        <span className="text-sm font-medium text-foreground">Text size</span>
        <p className="mt-0.5 text-sm text-foreground">
          {`Overdeck has no text size setting. Zoom makes everything larger: press ${zoomKey} and +, or choose Zoom in the menu of the browser or the app. ${zoomKey} and - makes it smaller, ${zoomKey} and 0 resets it.`}
        </p>
      </div>

      <div className="mb-6" data-testid="status-colors">
        <span className="text-sm font-medium text-foreground">What the colors mean</span>
        <div className="mt-2">
          <StatusColorTable label="What the colors mean" />
        </div>
      </div>

      <ColorThemeSection />

      <div className="space-y-1">
        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <span className="text-sm font-medium text-foreground">Ready to Merge shimmer</span>
            <p className="text-xs text-muted-foreground mt-0.5">
              Animate the badge with a subtle shimmer for cards awaiting merge approval
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={uiPrefs.readyToMergeShimmer}
            aria-label="Toggle Ready to Merge shimmer"
            onClick={() => updateUIPrefs({ readyToMergeShimmer: !uiPrefs.readyToMergeShimmer })}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 ${
              uiPrefs.readyToMergeShimmer ? 'bg-primary' : 'bg-muted'
            }`}
          >
            <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
              uiPrefs.readyToMergeShimmer ? 'translate-x-[18px]' : 'translate-x-[3px]'
            }`} />
          </button>
        </div>
        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <span className="text-sm font-medium text-foreground">Token use in the top bar</span>
            <p className="text-xs text-muted-foreground mt-0.5">
              Show a small graph and the tokens written per minute next to the number of working agents
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={uiPrefs.tokenRate}
            aria-label="Toggle token use in the top bar"
            onClick={() => updateUIPrefs({ tokenRate: !uiPrefs.tokenRate })}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 ${
              uiPrefs.tokenRate ? 'bg-primary' : 'bg-muted'
            }`}
          >
            <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
              uiPrefs.tokenRate ? 'translate-x-[18px]' : 'translate-x-[3px]'
            }`} />
          </button>
        </div>
        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <span className="text-sm font-medium text-foreground">Single-key shortcuts</span>
            <p className="text-xs text-muted-foreground mt-0.5">
              Letters, digits and signs such as N, J, ? and / act at once while you are not typing. Turn this off if you
              use voice control. Shortcuts with Ctrl, Alt or ⌘ stay on.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={uiPrefs.singleKeyShortcuts}
            aria-label="Toggle single-key shortcuts"
            onClick={() => updateUIPrefs({ singleKeyShortcuts: !uiPrefs.singleKeyShortcuts })}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 ${
              uiPrefs.singleKeyShortcuts ? 'bg-primary' : 'bg-muted'
            }`}
          >
            <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
              uiPrefs.singleKeyShortcuts ? 'translate-x-[18px]' : 'translate-x-[3px]'
            }`} />
          </button>
        </div>
      </div>
    </section>
  );
}
