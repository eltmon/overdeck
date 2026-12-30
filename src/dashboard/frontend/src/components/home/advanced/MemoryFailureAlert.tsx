/**
 * PAN-6033 (FR-4, FR-14) — the memory-extraction failure alert, moved from the
 * Activity Feed to the top of Advanced Home. Same guidance text and the same
 * button to the memory settings; below 640 px of page width the button sits under the text.
 */
import { AlertTriangle } from 'lucide-react';
import { settingsPathText, type MemoryHealthSnapshot } from '@overdeck/contracts';
import { SettingsPathText } from '../../settings-path/SettingsPathText';
import { RowButton } from '../sheet/RowButton';

/** Map a memory-extraction failure into one actionable sentence for the operator. */
export function explainMemoryFailure(failure: MemoryHealthSnapshot): string {
  const detail = (failure.detail ?? '').toLowerCase();
  // A rejected Anthropic key reads "Invalid bearer token" (PAN-7814); cliproxy can answer with the same words.
  const rejectedAnthropicKey = detail.startsWith('anthropic/') && detail.includes('invalid bearer token');
  if (detail.includes('could not resolve authentication') || detail.includes('anthropic_api_key') || detail.includes('x-api-key') || rejectedAnthropicKey) {
    return `The Anthropic API provider has no API key. Switch the extraction provider to cliproxy (your ChatGPT subscription) in ${settingsPathText('memory')}.`;
  }
  if (detail.includes('unknown provider for model') || detail.includes('does not exist') || detail.includes('unknown model')) {
    return `The configured extraction model is not available on cliproxy. Pick a served model (e.g. gpt-5.4-mini) in ${settingsPathText('memory')}.`;
  }
  if (detail.includes('401') || detail.includes('unauthorized') || detail.includes('expired')) {
    return 'The extraction provider rejected the credentials — the codex/ChatGPT subscription token used by cliproxy may have expired. Re-authenticate, then it will recover automatically.';
  }
  return `Background memory-extraction calls are failing. Check the extraction provider and model in ${settingsPathText('memory')}.`;
}

const ALERT_STYLE = {
  borderColor: 'color-mix(in srgb, var(--state-stuck) 32%, transparent)',
  background: 'color-mix(in srgb, var(--state-stuck) 6%, var(--card))',
};

export function MemoryFailureAlert({ failure, onOpenSettings }: { failure: MemoryHealthSnapshot; onOpenSettings?: () => void }) {
  return (
    <div
      data-testid="home-memory-failure"
      role="alert"
      style={ALERT_STYLE}
      className="mt-6 grid grid-cols-[16px_minmax(0,1fr)] items-start gap-x-2.5 rounded-[10px] border px-3.5 py-3 text-[13px] @[640px]/home:grid-cols-[16px_minmax(0,1fr)_auto]"
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 text-state-stuck" aria-hidden="true" />
      <div className="min-w-0">
        <p className="font-medium text-state-stuck">Memory extraction is failing</p>
        <p className="mt-0.5 text-[12.5px] text-body-foreground"><SettingsPathText text={explainMemoryFailure(failure)} /></p>
        {failure.detail ? <p className="mt-1.5 break-words font-mono text-[11px] text-muted-foreground">{failure.detail}</p> : null}
        <p className="mt-1.5 text-[11px] text-muted-foreground">
          Memory observations and agent memory injection are disabled until this is fixed.
        </p>
      </div>
      {onOpenSettings ? (
        <div className="col-start-2 mt-2.5 @[640px]/home:col-start-3 @[640px]/home:mt-0">
          <RowButton onClick={onOpenSettings}>Open {settingsPathText('memory')}</RowButton>
        </div>
      ) : null}
    </div>
  );
}
