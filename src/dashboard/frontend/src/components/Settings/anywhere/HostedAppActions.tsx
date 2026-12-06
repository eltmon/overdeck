/**
 * PAN-6236 D-12: the per-app actions shown above a hosted app's steps, in Connect a bot
 * (`HostedAppSetup`) and on the Bots page (`BotRow` AddressPanel). For Claude it is the
 * Add to Claude button (FR-1), which opens Claude's Add custom connector form with the address
 * and name filled in; the written steps stay below it as the fallback.
 */
import formStyles from '../../shared/ModalForm.module.css';
import { claudeAddConnectorLink, type HostedApp } from './botSnippets';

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
  return null;
}
