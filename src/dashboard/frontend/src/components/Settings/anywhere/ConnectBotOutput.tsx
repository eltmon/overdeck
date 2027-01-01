/**
 * PAN-4927 W-BOT1 (PAN-4951): the result of "Connect a bot" — the connector reach's pairing
 * string and commands, or a token reach's token setup lines — plus the platform's config
 * snippet. Only `tokenSetup` ever carries token text (NFR-2).
 */
import { useQuery } from '@tanstack/react-query';

import { ANYWHERE_ENVIRONMENT_QUERY_KEY, loadEnvironment, pairingExpiresInText } from './anywhereApi';
import {
  BOT_PLATFORMS,
  CONNECTOR_LOCAL_URL,
  connectorCommands,
  defaultBotName,
  grokBotSteps,
  grokBuildMcpJson,
  HOSTED_APP_DEFAULT_NAME,
  hermesConfig,
  isHostedApp,
  oauthIssueCommand,
  oauthLevelForScopes,
  openclawConfig,
  tokenSetup,
  xaiExample,
  type BotPlatform,
} from './botSnippets';
import { connectVersion } from './connectMessage';
import { BotTasksSetup } from './BotTasksSetup';
import { HostedAppSetup } from './HostedAppSetup';
import { CopyField } from './McpUrlDialog';
import formStyles from '../../shared/ModalForm.module.css';
import { SettingsPath } from '../../settings-path/SettingsPath';

/**
 * The connector name for Grok Bot's steps: a name the user typed, or Overdeck while the Name field
 * still holds the platform's default bot name ("Grok Bot"), as in the 2026-12-06 live run.
 */
function grokBotConnectorName(name: string): string {
  return name && name !== defaultBotName('grok-bot') ? name : HOSTED_APP_DEFAULT_NAME;
}

export type ConnectBotResult =
  | { kind: 'connector'; pairingString: string; expiresAt: string; message: string; copied: boolean }
  | { kind: 'token'; reach: 'tailscale' | 'this-computer'; token: string; origin: string; tailscaleSetUp: boolean }
  | { kind: 'public'; url: string; urlUnknown: boolean; viaRelay: boolean; name: string; scopes: readonly string[] };

interface ConnectBotOutputProps {
  platform: BotPlatform;
  result: ConnectBotResult;
  onDone: () => void;
}

function configLabelFor(platform: BotPlatform): string {
  return BOT_PLATFORMS.find((entry) => entry.id === platform)?.label ?? platform;
}

/** PAN-5070 W-7: null for Grok Bot — it connects with `connectMessage`, not a static config block. */
function connectorConfigFor(platform: BotPlatform): string | null {
  if (platform === 'hermes') return hermesConfig({ reach: 'connector', url: CONNECTOR_LOCAL_URL });
  if (platform === 'openclaw') return openclawConfig({ reach: 'connector', url: CONNECTOR_LOCAL_URL });
  if (platform === 'grok-bot') return null;
  return grokBuildMcpJson();
}

function tokenConfigFor(platform: BotPlatform, origin: string): string {
  if (platform === 'grok-build') return grokBuildMcpJson();
  const url = `${origin}/mcp`;
  return platform === 'openclaw'
    ? openclawConfig({ reach: 'tailscale', url })
    : hermesConfig({ reach: 'tailscale', url });
}

export function ConnectBotOutput({ platform, result, onDone }: ConnectBotOutputProps) {
  const { data: environment } = useQuery({ queryKey: ANYWHERE_ENVIRONMENT_QUERY_KEY, queryFn: loadEnvironment });
  const versionToName = connectVersion(environment); // D-11, PAN-8413
  const label = configLabelFor(platform);
  const connectorConfig = connectorConfigFor(platform);

  return (
    <div className="space-y-3">
      {result.kind === 'connector' && (
        <>
          <p className="text-xs text-foreground">
            {result.copied ? `Copied — paste it into ${label}.` : 'Could not copy automatically. Copy the message below.'}
          </p>
          <p className="text-xs text-muted-foreground">{pairingExpiresInText(Date.parse(result.expiresAt))}</p>
          <CopyField label="Message" value={result.message} multiline />
          <p className="text-xs text-muted-foreground">
            It also waits under <SettingsPath to="anywhere-bots" onNavigate={onDone} /> until the bot connects.
          </p>
          <details className="text-xs">
            <summary className="cursor-pointer text-muted-foreground">Set up by hand instead</summary>
            <div className="space-y-3 pt-2">
              <CopyField label="Pairing string" value={result.pairingString} />
              <CopyField
                label="Connector commands"
                value={connectorCommands({ ...versionToName, pairingString: result.pairingString, serve: platform !== 'grok-build' })}
                multiline
              />
              {connectorConfig !== null && (
                <CopyField label={`${label} config`} value={connectorConfig} multiline />
              )}
            </div>
          </details>
        </>
      )}
      {result.kind === 'token' && (
        <>
          <p className="text-xs text-muted-foreground">This token is shown once.</p>
          <CopyField
            label="Token setup"
            value={tokenSetup({ platform, reach: result.reach, token: result.token, origin: result.origin })}
            multiline
          />
          <CopyField label={`${label} config`} value={tokenConfigFor(platform, result.origin)} multiline />
          {result.reach === 'tailscale' && !result.tailscaleSetUp && (
            <p className="text-xs text-muted-foreground">
              Tailscale Serve is not set up on this machine yet. Set up Tailscale, then replace the placeholder.
            </p>
          )}
        </>
      )}
      {result.kind === 'public' && isHostedApp(platform) && <HostedAppSetup app={platform} result={result} />}
      {result.kind === 'public' && !isHostedApp(platform) && (
        <>
          <CopyField label="Public MCP URL" value={result.url} />
          {result.viaRelay && (
            <p className="text-xs text-muted-foreground">This URL goes through the overdeck.ai relay. No Tailscale needed.</p>
          )}
          {result.urlUnknown && (
            <p className="text-xs text-muted-foreground">Tailscale is not set up, so the public URL is unknown.</p>
          )}
          {platform === 'grok-bot' ? (
            !result.urlUnknown && (
              <>
                <ol aria-label="Grok Bot steps" className="list-decimal space-y-1 pl-5 text-xs text-foreground">
                  {grokBotSteps({ url: result.url, name: grokBotConnectorName(result.name) }).map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
                <BotTasksSetup platform="grok-bot" />
              </>
            )
          ) : (
            <>
              <CopyField
                label="Get a token"
                value={oauthIssueCommand({ name: result.name, level: oauthLevelForScopes(result.scopes) })}
              />
              <CopyField label="xAI API example" value={xaiExample({ url: result.url })} multiline />
            </>
          )}
        </>
      )}
      <button
        type="button"
        onClick={onDone}
        className={formStyles.primaryButton}
      >
        Done
      </button>
    </div>
  );
}
