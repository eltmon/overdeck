import { useState } from 'react';
import { Eye } from 'lucide-react';
import { type SettingsConfig } from '../types';
import { TRACKERS, type TrackerType } from '../settingsPageConstants';
import { nextSecretInput, settingsPlaceLabel } from '@overdeck/contracts';
import { JiraConnection } from './JiraConnection';
import { settingsPlaceProps } from '../settingsPlace';

interface TrackerKeysSectionProps {
  formData: SettingsConfig;
  onSettingsChange: (next: SettingsConfig, opts?: { debounce?: boolean }) => void;
}

export function TrackerKeysSection({ formData, onSettingsChange }: TrackerKeysSectionProps) {
  const [showTrackerKey, setShowTrackerKey] = useState<Record<string, boolean>>({});

  const handleTrackerKeyChange = (tracker: TrackerType, typed: string) => {
    // PAN-5695: a saved token arrives masked; the first edit replaces the mask.
    const key = nextSecretInput(formData.tracker_keys?.[tracker], typed);
    onSettingsChange({
      ...formData,
      tracker_keys: {
        ...formData.tracker_keys,
        [tracker]: key || undefined,
      },
    }, { debounce: true });
  };

  const renderRow = (tracker: (typeof TRACKERS)[number]) => {
    const trackerKey = formData.tracker_keys?.[tracker.id] || '';
    const place = `tracker-keys-${tracker.id}` as const;

    return (
      <div key={tracker.id} {...settingsPlaceProps(place)} className="scroll-mt-4 flex flex-wrap items-center gap-3 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors @md:flex-nowrap">
        <tracker.icon className="w-4 h-4 text-muted-foreground shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-foreground">{settingsPlaceLabel(place)}</span>
            <span className="text-[10px] text-muted-foreground font-mono">{tracker.envVar}</span>
          </div>
          {trackerKey.startsWith('$') && (
            <p className="text-[10px] text-warning mt-0.5">
              Configured via env: <code className="font-mono">{trackerKey}</code>
            </p>
          )}
        </div>
        <div className="relative w-full shrink-0 @md:w-[200px]">
          <input
            type={showTrackerKey[tracker.id] ? 'text' : 'password'}
            value={trackerKey.startsWith('$') ? '' : trackerKey}
            onChange={(e) => handleTrackerKeyChange(tracker.id, e.target.value)}
            placeholder={trackerKey.startsWith('$') ? 'Override env value...' : tracker.placeholder}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            data-lpignore="true"
            data-1p-ignore="true"
            data-form-type="other"
            aria-label={settingsPlaceLabel(place)}
            className="w-full bg-background border border-border rounded-md px-2.5 py-1.5 pr-8 text-xs font-mono focus:ring-1 focus:ring-primary focus:border-primary text-foreground"
          />
          {(trackerKey && !trackerKey.startsWith('$')) && (
            <button
              onClick={() => setShowTrackerKey({ ...showTrackerKey, [tracker.id]: !showTrackerKey[tracker.id] })}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              aria-label={showTrackerKey[tracker.id] ? 'Hide key' : 'Show key'}
            >
              <Eye className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <section {...settingsPlaceProps('tracker-keys')} className="py-6 scroll-mt-4">
      <h2 className="text-foreground text-base font-semibold tracking-tight mb-4">
        {settingsPlaceLabel('tracker-keys')}
      </h2>
      <p className="text-xs text-muted-foreground mb-3">
        Keys for your issue trackers. A key saved here is used before one from the environment.
      </p>
      <JiraConnection
        saved={formData.tracker_keys ?? {}}
        // The page later saves its whole form, so a saved token must be in it (PAN-8217).
        onSaved={(keys) => onSettingsChange({ ...formData, tracker_keys: { ...formData.tracker_keys, ...keys } })}
      />
      <div className="space-y-1">
        {TRACKERS.map(renderRow)}
      </div>
    </section>
  );
}
