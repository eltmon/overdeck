/**
 * PAN-5954: the "Connect a bot" setup output for a hosted app (ChatGPT, Claude, Other MCP app) on
 * Public MCP — the public URL, the app's numbered steps ending with the approval step, the plan
 * note and the vendor page the steps come from. When the public URL is unknown it shows no URL and
 * no steps (D-2), so no placeholder ever reaches the user. Claude connects only on port 443, so it
 * gets the URL and steps only through the overdeck.ai relay, never the port-8443 Funnel URL.
 */
import { HOSTED_APPS, HOSTED_APP_DEFAULT_NAME, hostedAppSteps, type HostedApp } from './botSnippets';
import { BotTasksSetup } from './BotTasksSetup';
import { CopyField } from './McpUrlDialog';
import { HostedAppActions } from './HostedAppActions';

interface HostedAppSetupProps {
  app: HostedApp;
  /** The fields of ConnectBotOutput's `kind: 'public'` result this view reads (no import back, so no cycle). */
  result: { url: string; urlUnknown: boolean; viaRelay: boolean; name: string };
}

export function HostedAppSetup({ app, result }: HostedAppSetupProps) {
  const info = HOSTED_APPS[app];
  return (
    <>
      <p className="text-xs text-muted-foreground">{info.liveStatus}</p>
      {app === 'claude' && !result.viaRelay ? (
        <>
          <p className="text-xs text-muted-foreground">
            Claude connects only on port 443, and Tailscale Funnel serves Public MCP on port 8443, so Claude needs the overdeck.ai relay URL.
          </p>
          <p className="text-xs text-muted-foreground">Turn on the overdeck.ai relay, then open Connect a bot again.</p>
        </>
      ) : result.urlUnknown ? (
        <>
          <p className="text-xs text-muted-foreground">Tailscale is not set up, so the public URL is unknown.</p>
          <p className="text-xs text-muted-foreground">Set up Tailscale Funnel or the overdeck.ai relay, then open Connect a bot again.</p>
        </>
      ) : (
        <>
          <CopyField label="Public MCP URL" value={result.url} />
          {result.viaRelay && (
            <p className="text-xs text-muted-foreground">This URL goes through the overdeck.ai relay. No Tailscale needed.</p>
          )}
          <HostedAppActions app={app} url={result.url} name={result.name || HOSTED_APP_DEFAULT_NAME} />
          <ol className="list-decimal space-y-1 pl-5 text-xs text-foreground">
            {hostedAppSteps({ app, url: result.url, name: result.name || HOSTED_APP_DEFAULT_NAME }).map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          <p className="text-xs text-muted-foreground">{info.note}</p>
          {info.docsUrl !== null && (
            <p className="text-xs">
              <a href={info.docsUrl} target="_blank" rel="noreferrer" className="underline text-muted-foreground">
                Steps from {info.docsLabel}
              </a>
            </p>
          )}
          <BotTasksSetup platform={app} />
        </>
      )}
    </>
  );
}
