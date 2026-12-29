import { AlertTriangle, ExternalLink, KeyRound } from 'lucide-react';
import { classifyEmbeddingKeyFailure, settingsPathText } from '@overdeck/contracts';

import { useConversationSearchStatus } from '../hooks/useConversationSearchStatus';
import { requestSettingsSection } from '../lib/settingsSection';
import { SettingsPath } from './settings-path/SettingsPath';
import { SettingsPathText } from './settings-path/SettingsPathText';

interface ConversationSearchBannerProps {
  /** Switches the app to the Settings tab; the banner deep-links into it. */
  onOpenSettings?: () => void;
}

const actionClass =
  'inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-warning/40 bg-background px-2.5 text-xs font-medium text-foreground shadow-xs transition-colors hover:bg-warning/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-warning/50';

/**
 * Shown when conversation search is enabled but cannot actually serve queries —
 * config-level unavailability (missing API key) or runtime embed failures
 * (exhausted credits, quota, network, or an expired/rejected OpenAI key, which
 * names the key's source and links to Settings or names the overriding env
 * var — PAN-6733). PAN-3771: these used to be silent, indistinguishable from
 * "no results".
 */
export function ConversationSearchBanner({ onOpenSettings }: ConversationSearchBannerProps = {}) {
  const { data: status } = useConversationSearchStatus();

  if (!status?.enabled) return null;

  const health = status.health;
  const recentlyFailing =
    health?.lastErrorAt != null &&
    (health.lastSuccessAt == null || health.lastErrorAt > health.lastSuccessAt);
  // PAN-3915: a dead transcript watcher is shown only while it is waiting to
  // restart, or for good once restarts stopped; once re-armed, its last error
  // is history, not current state.
  const watcherState = health?.watcher?.state;
  const watcherDown = watcherState === 'restarting' || watcherState === 'failed';
  if (status.available && !recentlyFailing && !watcherDown) return null;

  const watcherOnly = status.available && !recentlyFailing;
  const watcherFailed = watcherOnly && watcherState === 'failed';
  const watcherReason = health?.watcher?.lastErrorReason ?? 'unknown error';
  const reason = !status.available
    ? status.unavailableReason ?? 'embedding provider unavailable'
    : watcherFailed
      ? `transcript watcher stopped after repeated failures (${watcherReason})`
      : watcherOnly
        ? `transcript watcher failed (${watcherReason}), restarting`
        : health?.lastErrorReason ?? 'recent embedding failures';
  const creditRelated = /credit|billing|quota|insufficient/i.test(reason);
  const missingKey = !status.available && /api key not found/i.test(reason);
  // PAN-6733: an expired/rejected OpenAI key, recognized only on a recent runtime
  // failure (not the config-level missingKey case, which has its own branch above).
  const keyFailure = status.available && recentlyFailing ? classifyEmbeddingKeyFailure(health?.lastErrorReason) : null;
  const envSource = status.apiKeySource?.kind === 'env' ? status.apiKeySource.envVar : null;

  const title = missingKey
    ? 'Conversation search needs an OpenAI API key'
    : keyFailure === 'expired'
      ? 'Conversation search: OpenAI API key expired'
      : keyFailure === 'rejected'
        ? 'Conversation search: OpenAI API key rejected'
        : watcherOnly
          ? 'Transcript indexing is paused'
          : 'Conversation search is not working';

  const openKeySettings = () => {
    requestSettingsSection('provider-openai');
    onOpenSettings?.();
  };

  const suffix = watcherFailed
    ? '— new transcripts are not indexed. Restart the dashboard or save the conversation-search settings to retry.'
    : watcherOnly
      ? '— new transcripts are not indexed until the watcher is back.'
      : '— Ctrl+K conversation hits and transcript indexing are unavailable until this is fixed.';
  const keyFailureDetail = keyFailure && envSource
    ? `Conversation search uses the OpenAI key from the ${envSource} environment variable, which overrides ${settingsPathText('provider-openai')}. Change the variable where it is set, then restart the dashboard. ~/.overdeck.env applies only when nothing else sets it.`
    : keyFailure
      ? `Conversation search uses this key (${settingsPathText('provider-openai')}) to embed transcripts. Ctrl+K conversation hits and transcript indexing are unavailable until you replace it.`
      : null;
  const detail = missingKey
    ? "Ctrl+K can't find past conversations, and new transcripts aren't indexed. Setting OPENAI_API_KEY on the server works too."
    : keyFailureDetail ?? `${reason} ${suffix}`;
  const tooltip = keyFailure ? `${title}. ${detail} Provider said: ${reason}` : `${title}. ${detail}`;

  // One slim line in the system-notices row (PAN-2908), so it sits beside
  // other notices instead of stacking a two-line block above the page.
  return (
    <div
      role="status"
      className="flex min-w-0 flex-1 items-center gap-2 bg-warning/10 px-4 py-1"
      data-testid="conversation-search-banner"
    >
      <AlertTriangle className="size-3.5 shrink-0 text-warning-foreground" aria-hidden="true" />
      <p className="min-w-0 flex-1 truncate text-xs text-warning-foreground" title={tooltip}>
        <span className="font-medium">{title}</span>
        <span className="text-muted-foreground">{' · '}</span>
        {missingKey ? (
          <span className="text-muted-foreground">
            Ctrl+K can&apos;t find past conversations, and new transcripts aren&apos;t indexed. Setting{' '}
            <code className="font-mono text-[11px] text-foreground">OPENAI_API_KEY</code>{' '}
            on the server works too.
          </span>
        ) : keyFailure && envSource ? (
          <span className="text-muted-foreground">
            Conversation search uses the OpenAI key from the{' '}
            <code className="font-mono text-[11px] text-foreground">{envSource}</code>{' '}
            environment variable, which overrides <SettingsPath to="provider-openai" />. Change the variable where it is
            set, then restart the dashboard.{' '}
            <code className="font-mono text-[11px] text-foreground">~/.overdeck.env</code> applies only when nothing
            else sets it.
          </span>
        ) : keyFailure ? (
          <span className="text-muted-foreground"><SettingsPathText text={keyFailureDetail ?? ''} /></span>
        ) : (
          <span className="text-muted-foreground">
            <span><SettingsPathText text={reason} /></span>{' '}
            <span>{suffix}</span>
          </span>
        )}
      </p>
      {missingKey && (
        <button type="button" onClick={openKeySettings} className={actionClass}>
          <KeyRound className="size-3.5 text-warning-foreground" aria-hidden="true" />
          Add OpenAI key
        </button>
      )}
      {keyFailure && !envSource && (
        <button type="button" onClick={openKeySettings} className={actionClass}>
          <KeyRound className="size-3.5 text-warning-foreground" aria-hidden="true" />
          Replace OpenAI key
        </button>
      )}
      {creditRelated && (
        <a
          href="https://platform.openai.com/settings/organization/billing/"
          target="_blank"
          rel="noreferrer"
          className={actionClass}
        >
          <ExternalLink className="size-3.5 text-warning-foreground" aria-hidden="true" />
          OpenAI billing
        </a>
      )}
    </div>
  );
}
