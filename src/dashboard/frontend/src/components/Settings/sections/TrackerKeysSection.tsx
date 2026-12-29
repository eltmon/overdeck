import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Eye } from 'lucide-react';
import { type SettingsConfig } from '../types';
import { TRACKERS, type TrackerType } from '../settingsPageConstants';
import { nextSecretInput, settingsPlaceLabel } from '@overdeck/contracts';
import { INTEGRATIONS_QUERY_KEY, loadIntegrations } from '../anywhere/integrationsApi';
import { JiraConnection } from './JiraConnection';
import { settingsPlaceProps } from '../settingsPlace';

const isJiraRow = (id: TrackerType): boolean => id.startsWith('jira');

interface TrackerKeysSectionProps {
  formData: SettingsConfig;
  onSettingsChange: (next: SettingsConfig, opts?: { debounce?: boolean }) => void;
}

export function TrackerKeysSection({ formData, onSettingsChange }: TrackerKeysSectionProps) {
  const [showTrackerKey, setShowTrackerKey] = useState<Record<string, boolean>>({});

  // PAN-6924 D-1: the Jira rows stay in view until overdeck.ai offers the sign-in that replaces them.
  const { data: integrations } = useQuery({ queryKey: INTEGRATIONS_QUERY_KEY, queryFn: loadIntegrations, retry: false });
  const jiraSignInAvailable = integrations?.jiraSignIn === 'available';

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
    const secret = tracker.secret !== false;

    return (
      <div key={tracker.id} className="flex flex-wrap items-center gap-3 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors @md:flex-nowrap">
        <tracker.icon className="w-4 h-4 text-muted-foreground shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-foreground">{tracker.name}</span>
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
            type={!secret || showTrackerKey[tracker.id] ? 'text' : 'password'}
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
            aria-label={tracker.name}
            className="w-full bg-background border border-border rounded-md px-2.5 py-1.5 pr-8 text-xs font-mono focus:ring-1 focus:ring-primary focus:border-primary text-foreground"
          />
          {(secret && trackerKey && !trackerKey.startsWith('$')) && (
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
        Override environment variables ({TRACKERS.map(t => t.envVar).join(', ')}).
      </p>
      <JiraConnection
        hasToken={Boolean(formData.tracker_keys?.jira)}
        tokenSite={formData.tracker_keys?.jira_base_url ?? null}
      />
      <div className="space-y-1">
        {TRACKERS.filter((tracker) => !jiraSignInAvailable || !isJiraRow(tracker.id)).map(renderRow)}
      </div>
      {jiraSignInAvailable && (
        <details className="mt-2">
          <summary className="cursor-pointer px-4 py-2 text-xs text-muted-foreground hover:text-foreground">
            Data Center token or existing Cloud token
          </summary>
          <div className="space-y-1">{TRACKERS.filter((tracker) => isJiraRow(tracker.id)).map(renderRow)}</div>
        </details>
      )}
    </section>
  );
}
