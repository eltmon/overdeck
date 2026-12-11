/**
 * PAN-6236 D-12: the per-app actions shown above a hosted app's steps, in Connect a bot
 * (`HostedAppSetup`) and on the Bots page (`BotRow` AddressPanel). For Claude it is the
 * Add to Claude button (FR-1), which opens Claude's Add custom connector form with the address
 * and name filled in; the written steps stay below it as the fallback. For ChatGPT it is the
 * Download icon link (FR-4) for the form's optional icon field.
 */
import formStyles from '../../shared/ModalForm.module.css';
import { claudeAddConnectorLink, OVERDECK_ICON_PNG_PATH, type HostedApp } from './botSnippets';

export function HostedAppActions({ app, url, name }: { app: HostedApp; url: string; name: string }) {
  if (app === 'claude') {
    return (
      <div className="flex flex-col gap-1">
        <a
          href={claudeAddConnectorLink({ url, name })}
          target="_blank"
          rel="noreferrer"
          data-testid="add-to-claude"
          className={`${formStyles.primaryButton} self-start no-underline`}
        >
          Add to Claude
        </a>
        <p className="text-xs text-muted-foreground">
          Opens Claude&apos;s Add custom connector form with the address and name filled in. Or follow these steps:
        </p>
      </div>
    );
  }
  if (app === 'chatgpt') {
    return (
      <p className="text-xs text-muted-foreground">
        ChatGPT&apos;s form has an optional icon (PNG, 256 px or larger, at most 10 KB).{' '}
        <a href={OVERDECK_ICON_PNG_PATH} download="overdeck-icon.png" data-testid="download-overdeck-icon" className="underline">
          Download icon
        </a>
      </p>
    );
  }
  return null;
}
