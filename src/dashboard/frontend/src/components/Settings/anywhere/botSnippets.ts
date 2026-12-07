/**
 * PAN-4927 W-BOT1 (PAN-4951): the bot config snippets. The integration READMEs (W-INT1..4)
 * must match these functions.
 */

export const CONNECTOR_LOCAL_URL = 'http://127.0.0.1:7466/mcp';
export const TAILSCALE_PLACEHOLDER_ORIGIN = 'https://YOUR-MACHINE.YOUR-TAILNET.ts.net';
export const PUBLIC_MCP_PLACEHOLDER_URL = 'https://YOUR-MACHINE.YOUR-TAILNET.ts.net:8443/mcp';
export const XAI_ALLOWED_TOOLS = ['list_conversations', 'read_conversation', 'list_pending_input'] as const;
export const XAI_DEFAULT_MODEL = 'grok-4.7';
export const XAI_SERVER_LABEL = 'overdeck';

/** PAN-5954: an AI app that runs on its vendor's servers and adds a remote MCP server by URL, signing in with OAuth. */
export type HostedApp = 'chatgpt' | 'claude' | 'other-mcp';
export type BotPlatform = 'hermes' | 'openclaw' | 'grok-build' | 'grok-bot' | 'xai-api' | HostedApp;
export type BotReach = 'connector' | 'tailscale' | 'this-computer' | 'public';
export type OauthLevel = 'read' | 'message' | 'operate' | 'approve';

export const BOT_PLATFORMS: ReadonlyArray<{ id: BotPlatform; label: string; reaches: readonly BotReach[] }> = [
  { id: 'hermes', label: 'Hermes', reaches: ['connector', 'tailscale'] },
  { id: 'openclaw', label: 'OpenClaw', reaches: ['connector', 'tailscale'] },
  { id: 'grok-build', label: 'Grok Build', reaches: ['this-computer', 'connector', 'tailscale'] },
  { id: 'grok-bot', label: 'Grok Bot', reaches: ['public', 'connector'] },
  { id: 'xai-api', label: 'xAI API', reaches: ['public'] },
  { id: 'chatgpt', label: 'ChatGPT', reaches: ['public'] },
  { id: 'claude', label: 'Claude', reaches: ['public'] },
  { id: 'other-mcp', label: 'Other MCP app', reaches: ['public'] },
];

/** D-1: the name the user gives the connector inside the hosted app. */
export const HOSTED_APP_DEFAULT_NAME = 'Overdeck';

export interface HostedAppInfo {
  /** Vendor page the steps come from; null for Other MCP app. */
  docsUrl: string | null;
  docsLabel: string | null;
  /** The live result, or that none exists (PAN-6236 FR-5). */
  liveStatus: string;
  /** Plan / permission limits, or the redirect-scheme note for Other MCP app. */
  note: string;
}

/** Vendor pages re-read 2026-12-03 (PAN-5954 checkpoint C-1); step text re-walked in live runs on 2026-12-06 (PAN-6236). */
export const HOSTED_APPS: Record<HostedApp, HostedAppInfo> = {
  chatgpt: {
    docsUrl: 'https://help.openai.com/en/articles/12584461',
    docsLabel: 'OpenAI: Connecting custom MCP servers in ChatGPT',
    liveStatus: 'ChatGPT was verified live with Overdeck over the overdeck.ai relay on 2026-12-06.',
    note: 'Custom MCP servers need a ChatGPT Business, Enterprise or Edu workspace on the web; on Pro they get read and fetch permissions only. On Business only admins and owners can create them. On Enterprise or Edu, an admin may first need to give you the Create plugins with MCPs permission.',
  },
  claude: {
    docsUrl: 'https://claude.com/docs/connectors/custom',
    docsLabel: "Anthropic: Add a connector that isn't in the directory",
    liveStatus: 'Claude was verified live with Overdeck over the overdeck.ai relay on 2026-12-06.',
    note: 'Claude connects only on the standard HTTPS port 443, so use the overdeck.ai relay URL: a Tailscale Funnel URL on port 8443 does not connect. On a Team or Enterprise plan, an Owner adds the connector under Organization settings > Connectors first; members then select Connect.',
  },
  'other-mcp': {
    docsUrl: null,
    docsLabel: null,
    liveStatus: 'No other MCP app has been verified live with Overdeck yet.',
    note: 'Overdeck accepts sign-ins that return to an https address, or to http on 127.0.0.1, [::1] or localhost. An app that returns to a custom scheme, such as cursor://, is refused.',
  },
};

/**
 * PAN-6236 FR-1: Claude's documented prefill link for its Add custom connector form
 * (https://claude.com/docs/connectors/building/directory-vs-custom). `encodeURIComponent`, not
 * `URLSearchParams`, so a space is `%20`, never `+`.
 */
export function claudeAddConnectorLink({ url, name }: { url: string; name: string }): string {
  return `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=${encodeURIComponent(name)}&connectorUrl=${encodeURIComponent(url)}`;
}

/** PAN-6236 FR-4: Overdeck's icon for ChatGPT's optional icon field, rendered by scripts/render-bot-icon.mjs. */
export const OVERDECK_ICON_PNG_PATH = '/icons/overdeck-icon-256.png';
/** ChatGPT's icon limit: a PNG of at most 10 KB (and 256 px or larger). */
export const CHATGPT_ICON_MAX_BYTES = 10_240;

/** PAN-6236 FR-5: Grok Bot's Public MCP live result, shown in Connect a bot and on the Bots page. */
export const GROK_BOT_PUBLIC_LIVE_STATUS = 'Public MCP with Grok Bot was verified live over the overdeck.ai relay on 2026-12-06.';

export function isHostedApp(platform: BotPlatform): platform is HostedApp {
  return platform === 'chatgpt' || platform === 'claude' || platform === 'other-mcp';
}

/** The last step for every hosted app: the owner approves the OAuth sign-in in this dashboard. */
export const HOSTED_APP_APPROVAL_STEP = 'The app opens an Overdeck sign-in page that shows an approval code. In this dashboard, approve the Needs-you card with the same code and choose the access level.';

/** FR-3: the numbered steps with `url` and `name` filled in; the last entry is the approval step. */
export function hostedAppSteps({ app, url, name }: { app: HostedApp; url: string; name: string }): string[] {
  const steps: Record<HostedApp, string[]> = {
    chatgpt: [
      'Open ChatGPT on the web and go to Plugins (chatgpt.com/plugins).',
      'Select Add, then Add custom MCP server.',
      `Enter the name ${name}.`,
      `Under Connection, enter the Server URL ${url}.`,
      'For authentication, choose OAuth. If ChatGPT shows client ID or secret fields, leave them empty: ChatGPT registers itself with Overdeck.',
      `Select I understand and want to continue, then Create as a plugin, then Continue to ${name}.`,
    ],
    claude: [
      'Open Claude and go to Plugins (claude.ai/plugins).',
      'Select Add, then Add custom connector.',
      `Enter the remote MCP server URL ${url}, then select Continue.`,
      `Enter the name ${name}. Claude preselects the sign-in method OAuth and the OAuth client Automatic registration (DCR); keep both.`,
      'Select Confirm and add, then Connect.',
    ],
    'other-mcp': [
      'In your app, add a remote MCP server. Some apps call it a custom connector or an integration.',
      `Enter the URL ${url} and the name ${name}. If the app asks for a transport, choose Streamable HTTP.`,
      'For sign-in, choose OAuth with no client ID or secret: the app registers itself with Overdeck.',
    ],
  };
  return [...steps[app], HOSTED_APP_APPROVAL_STEP];
}

/** PAN-5801: true when `value` is exactly one of the `BOT_PLATFORMS` ids. */
export function isBotPlatform(value: string): value is BotPlatform {
  return BOT_PLATFORMS.some((entry) => entry.id === value);
}

export const REACH_LABELS: Record<BotReach, string> = {
  connector: 'Overdeck connector',
  tailscale: 'Tailscale',
  'this-computer': 'This computer',
  public: 'Public MCP',
};

/** `"<label> bot"`, except a label already ending in "Bot" is returned as is; hosted apps get `HOSTED_APP_DEFAULT_NAME`. */
export function defaultBotName(platform: BotPlatform): string {
  if (isHostedApp(platform)) return HOSTED_APP_DEFAULT_NAME;
  const label = BOT_PLATFORMS.find((entry) => entry.id === platform)?.label ?? platform;
  return label.endsWith('Bot') ? label : `${label} bot`;
}

/** Single-quotes a shell argument, escaping embedded `'` as `'\''`. */
export function shellQuote(value: string): string {
  return `'${value.split("'").join("'\\''")}'`;
}

function hermesHeader(reach: 'connector' | 'tailscale'): string {
  return reach === 'connector' ? 'Bearer ${OVERDECK_CONNECTOR_LOCAL_TOKEN}' : 'Bearer ${OVERDECK_MCP_TOKEN}';
}

export function hermesConfig({ reach, url }: { reach: 'connector' | 'tailscale'; url: string }): string {
  const heading = reach === 'connector'
    ? '# ~/.hermes/config.yaml — connector route (default)'
    : '# ~/.hermes/config.yaml — Tailscale route';
  return [
    heading,
    'mcp_servers:',
    '  overdeck:',
    `    url: "${url}"`,
    '    headers:',
    `      Authorization: "${hermesHeader(reach)}"`,
    'plugins:',
    '  enabled: [overdeck]',
    '  entries:',
    '    overdeck:',
    '      mcp_allowlist: ["overdeck"]',
    '      settings:',
    '        summary: true',
    '        allow_answers: false',
  ].join('\n');
}

export function openclawConfig({ reach, url }: { reach: 'connector' | 'tailscale'; url: string }): string {
  const headerToken = reach === 'connector' ? '${OVERDECK_CONNECTOR_LOCAL_TOKEN}' : '${OVERDECK_MCP_TOKEN}';
  const pluginsLine = reach === 'connector'
    ? 'plugins: { entries: { overdeck: { config: { localToken: "${OVERDECK_CONNECTOR_LOCAL_TOKEN}" } } } },'
    : `plugins: { entries: { overdeck: { config: { connectorUrl: "${url}", localToken: "\${OVERDECK_MCP_TOKEN}" } } } },`;
  return [
    '// openclaw config',
    'mcp: { servers: { overdeck: {',
    `  url: "${url}",`,
    '  transport: "streamable-http",   // the default is "sse", which Overdeck does not serve',
    `  headers: { Authorization: "Bearer ${headerToken}" },`,
    '} } },',
    pluginsLine,
  ].join('\n');
}

/** W-INT3 step 2; the plugin's `run-mcp.sh` picks the connector when paired, else `pan mcp serve`. */
export function grokBuildMcpJson(): string {
  return JSON.stringify(
    { mcpServers: { overdeck: { command: '${GROK_PLUGIN_ROOT}/scripts/run-mcp.sh', env: {} } } },
    null,
    2,
  );
}

/**
 * PAN-6236: Grok Bot's connector steps, from the live run of 2026-12-06 (#5602), with `url` and
 * `name` filled in. The last entry is the approval step.
 */
export function grokBotSteps({ url, name }: { url: string; name: string }): string[] {
  return [
    'In the Grok Bot app, open Connect apps, then select Add a custom connector.',
    `Enter the name ${name} and choose the type Remote HTTPS.`,
    `Paste the address ${url}.`,
    'Select Add plugin, then Connect.',
    HOSTED_APP_APPROVAL_STEP,
  ];
}

export function xaiExample({ url }: { url: string }): string {
  const allowedTools = XAI_ALLOWED_TOOLS.map((tool) => `"${tool}"`).join(', ');
  return [
    'const response = await fetch("https://api.x.ai/v1/responses", {',
    '  method: "POST",',
    '  headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.XAI_API_KEY}` },',
    '  body: JSON.stringify({',
    `    model: "${XAI_DEFAULT_MODEL}",`,
    '    input: "List my Overdeck conversations.",',
    '    tools: [{',
    '      type: "mcp",',
    `      server_url: "${url}",`,
    `      server_label: "${XAI_SERVER_LABEL}",`,
    '      authorization: process.env.OVERDECK_MCP_TOKEN,',
    `      allowed_tools: [${allowedTools}],`,
    '    }],',
    '  }),',
    '});',
    'console.log(await response.json());',
  ].join('\n');
}

export function oauthIssueCommand({ name, level }: { name: string; level: OauthLevel }): string {
  return [
    `pan mcp oauth issue --name ${shellQuote(name)} --level ${level}`,
    '# Put the access token it prints in OVERDECK_MCP_TOKEN for the script.',
  ].join('\n');
}

/** D-8: the xAI OAuth level implied by the dialog's ticked bot scopes. */
export function oauthLevelForScopes(scopes: readonly string[]): OauthLevel {
  if (scopes.includes('approve')) return 'approve';
  if (scopes.includes('operate')) return 'operate';
  if (scopes.includes('tell')) return 'message';
  return 'read';
}

export function connectorCommands({ version, pairingString, serve }: {
  version: string;
  pairingString: string;
  serve: boolean;
}): string {
  const lines = [
    `npx -y @overdeck/core@${version} mcp connector login`,
    `npx -y @overdeck/core@${version} mcp connector pair ${shellQuote(pairingString)}`,
  ];
  if (serve) {
    lines.push(
      `npx -y @overdeck/core@${version} mcp connector serve`,
      'export OVERDECK_CONNECTOR_LOCAL_TOKEN="$(cat "${OVERDECK_CONNECTOR_HOME:-$HOME/.overdeck-connector}/local-token")"',
    );
  }
  return lines.join('\n');
}

/** The only function that emits token text. */
export function tokenSetup({ platform, reach, token, origin }: {
  platform: BotPlatform;
  reach: 'tailscale' | 'this-computer';
  token: string;
  origin: string;
}): string {
  if (reach === 'this-computer') {
    return [
      `umask 077 && printf '%s' '${token}' > "$HOME/.overdeck/grok-build-mcp-token"`,
      'export OVERDECK_MCP_TOKEN_FILE="$HOME/.overdeck/grok-build-mcp-token"',
    ].join('\n');
  }
  if (platform === 'grok-build') {
    return [
      `umask 077 && printf '%s' '${token}' > "$HOME/.overdeck-mcp-token"`,
      'export OVERDECK_MCP_TOKEN_FILE="$HOME/.overdeck-mcp-token"',
      `export OVERDECK_DASHBOARD_URL="${origin}"`,
      '# Needs Overdeck on that computer: npm i -g @overdeck/core',
    ].join('\n');
  }
  return [
    "# Add to the bot's environment (Hermes: ~/.hermes/.env)",
    `OVERDECK_MCP_TOKEN=${token}`,
  ].join('\n');
}
