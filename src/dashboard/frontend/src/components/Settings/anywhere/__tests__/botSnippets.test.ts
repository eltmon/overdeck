import { buildConnectorPairLink, ETARGET_LINE } from '@overdeck/contracts';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  BOT_PLATFORMS,
  BOT_TASKS_INSTRUCTIONS,
  BOT_TASKS_LEVEL_NOTE,
  BOT_TASK_PLATFORMS,
  BOT_TASK_SCHEDULES,
  BOT_TASK_SCHEDULE_PROMPT,
  type BotTaskSchedule,
  botTaskSchedule,
  CHATGPT_ICON_MAX_BYTES,
  CONNECTOR_LOCAL_URL,
  HOSTED_APPS,
  HOSTED_APP_APPROVAL_STEP,
  PUBLIC_MCP_PLACEHOLDER_URL,
  XAI_ALLOWED_TOOLS,
  claudeAddConnectorLink,
  connectorCommands,
  defaultBotName,
  grokBotSteps,
  grokBuildMcpJson,
  hermesConfig,
  hostedAppSteps,
  isBotPlatform,
  isHostedApp,
  openclawConfig,
  oauthIssueCommand,
  oauthLevelForScopes,
  shellQuote,
  tokenSetup,
  xaiExample,
} from '../botSnippets';
import { connectMessage, connectMessageFor, connectPlatformFor, connectVersion, writeClipboard } from '../connectMessage';

const TAILSCALE_URL = 'https://box.tail1.ts.net/mcp';
const TOKEN = 'odk_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd';

describe('BOT_PLATFORMS', () => {
  it('lists Public MCP first for Grok Bot (PAN-5486)', () => {
    expect(BOT_PLATFORMS.find((p) => p.id === 'grok-bot')?.reaches).toEqual(['public', 'connector']);
  });
});

describe('isBotPlatform (PAN-5801)', () => {
  it.each(['hermes', 'openclaw', 'grok-build', 'grok-bot', 'xai-api', 'chatgpt', 'claude', 'other-mcp'])('accepts %s', (id) => {
    expect(isBotPlatform(id)).toBe(true);
  });

  it.each(['', 'other', 'Grok-Bot', 'grok'])('rejects %j', (value) => {
    expect(isBotPlatform(value)).toBe(false);
  });
});

describe('hosted apps (PAN-5954)', () => {
  const HOSTED = ['chatgpt', 'claude', 'other-mcp'] as const;
  const OLD = ['hermes', 'openclaw', 'grok-build', 'grok-bot', 'xai-api'] as const;
  const URL = 'https://abcdefghijk2.mcp.overdeck.ai/mcp';
  const NAME = 'Desk MCP';

  it.each(HOSTED)('lists %s with the Public MCP reach only', (id) => {
    expect(BOT_PLATFORMS.find((p) => p.id === id)?.reaches).toEqual(['public']);
  });

  it.each(HOSTED)('defaults the %s bot name to Overdeck', (id) => {
    expect(defaultBotName(id)).toBe('Overdeck');
    expect(isHostedApp(id)).toBe(true);
  });

  it.each(OLD)('does not treat %s as a hosted app', (id) => {
    expect(isHostedApp(id)).toBe(false);
  });

  it.each(HOSTED)('fills the URL and name into the %s steps and ends with the approval step', (app) => {
    const steps = hostedAppSteps({ app, url: URL, name: NAME });
    const text = steps.join('\n');
    expect(text).toContain(URL);
    expect(text).toContain(NAME);
    expect(steps[steps.length - 1]).toBe(HOSTED_APP_APPROVAL_STEP);
    expect(text).not.toMatch(/YOUR-|<url>|<name>|placeholder/i);
    expect(HOSTED_APPS[app].note).not.toMatch(/YOUR-|<url>|<name>|placeholder/i);
  });

  it('gives the Claude steps from the 2026-12-06 live run (PAN-6236 FR-2)', () => {
    const text = hostedAppSteps({ app: 'claude', url: URL, name: NAME }).join('\n');
    expect(text).toContain('claude.ai/plugins');
    expect(text).toContain('Automatic registration (DCR)');
    expect(text).toContain('Confirm and add');
    expect(text).not.toContain('Customize > Connectors');
    expect(text).not.toContain('Register automatically');
  });

  it('gives the ChatGPT steps from the 2026-12-06 live run (PAN-6236 FR-3)', () => {
    const text = hostedAppSteps({ app: 'chatgpt', url: URL, name: NAME }).join('\n');
    expect(text).toContain('Select Add, then Add custom MCP server.');
    expect(text).toContain(`Continue to ${NAME}.`);
    expect(text).not.toContain('plus button');
    expect(text).not.toContain('install the plugin');
  });

  it("builds Claude's prefill link with %20 for a space (PAN-6236 FR-1)", () => {
    expect(claudeAddConnectorLink({ url: 'https://abc.mcp.overdeck.ai/mcp', name: 'My Overdeck' })).toBe(
      'https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=My%20Overdeck&connectorUrl=https%3A%2F%2Fabc.mcp.overdeck.ai%2Fmcp',
    );
  });

  it("ships a square PNG icon that fits ChatGPT's icon field (PAN-6236 FR-4)", () => {
    const png = readFileSync(fileURLToPath(new globalThis.URL('../../../../../public/icons/overdeck-icon-256.png', import.meta.url)));
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    expect(width).toBe(height);
    expect(width).toBeGreaterThanOrEqual(256);
    expect(png.length).toBeLessThanOrEqual(CHATGPT_ICON_MAX_BYTES);
  });

  it('links ChatGPT to an OpenAI page, Claude to an Anthropic page, and Other MCP app to none', () => {
    expect(HOSTED_APPS.chatgpt.docsUrl).toMatch(/^https:\/\/(help|developers)\.openai\.com\//);
    expect(HOSTED_APPS.claude.docsUrl).toMatch(/^https:\/\/(support\.)?claude\.com\//);
    expect(HOSTED_APPS['other-mcp'].docsUrl).toBeNull();
    expect(HOSTED_APPS['other-mcp'].docsLabel).toBeNull();
  });

  it('reports ChatGPT and Claude as verified live, and no other MCP app (PAN-6236 FR-5)', () => {
    for (const app of ['chatgpt', 'claude'] as const) {
      expect(HOSTED_APPS[app].liveStatus).toContain('verified live with Overdeck over the overdeck.ai relay on 2026-12-06');
      expect(HOSTED_APPS[app].liveStatus).not.toContain('has not been verified');
    }
    expect(HOSTED_APPS['other-mcp'].liveStatus.startsWith('No other MCP app has been verified live')).toBe(true);
  });
});

describe('hermesConfig', () => {
  it('connector reach carries the local URL and the connector bearer placeholder', () => {
    const text = hermesConfig({ reach: 'connector', url: CONNECTOR_LOCAL_URL });
    expect(text).toContain('http://127.0.0.1:7466/mcp');
    expect(text).toContain('Bearer ${OVERDECK_CONNECTOR_LOCAL_TOKEN}');
  });

  it('tailscale reach carries the given URL and the MCP token placeholder', () => {
    const text = hermesConfig({ reach: 'tailscale', url: TAILSCALE_URL });
    expect(text).toContain(TAILSCALE_URL);
    expect(text).toContain('Bearer ${OVERDECK_MCP_TOKEN}');
  });

  it('puts summary and allow_answers under settings', () => {
    for (const text of [
      hermesConfig({ reach: 'connector', url: CONNECTOR_LOCAL_URL }),
      hermesConfig({ reach: 'tailscale', url: TAILSCALE_URL }),
    ]) {
      expect(text).toContain('      settings:\n        summary: true\n        allow_answers: false');
      expect(text).not.toContain('\n      summary: true');
    }
  });
});

describe('openclawConfig', () => {
  it('always declares the streamable-http transport', () => {
    expect(openclawConfig({ reach: 'connector', url: CONNECTOR_LOCAL_URL })).toContain('transport: "streamable-http"');
    expect(openclawConfig({ reach: 'tailscale', url: TAILSCALE_URL })).toContain('transport: "streamable-http"');
  });

  it('tailscale reach uses the MCP token placeholder for both the header and the plugin config', () => {
    const text = openclawConfig({ reach: 'tailscale', url: TAILSCALE_URL });
    expect(text).toContain(TAILSCALE_URL);
    expect(text).toContain('Bearer ${OVERDECK_MCP_TOKEN}');
    expect(text).toContain('localToken: "${OVERDECK_MCP_TOKEN}"');
  });
});

describe('grokBuildMcpJson', () => {
  it('points the overdeck server at the plugin run script', () => {
    const parsed = JSON.parse(grokBuildMcpJson()) as { mcpServers: { overdeck: { command: string } } };
    expect(parsed.mcpServers.overdeck.command).toBe('${GROK_PLUGIN_ROOT}/scripts/run-mcp.sh');
  });
});

describe('grokBotSteps (PAN-6236)', () => {
  it('gives the steps from the 2026-12-06 live run with the URL and name, ending with the approval step', () => {
    const url = 'https://abc.mcp.overdeck.ai/mcp';
    const steps = grokBotSteps({ url, name: 'Overdeck' });
    const text = steps.join('\n');
    expect(text).toContain('Connect apps');
    expect(text).toContain('Add a custom connector');
    expect(text).toContain('Enter the name Overdeck and choose the type Remote HTTPS.');
    expect(text).toContain(`Paste the address ${url}.`);
    expect(text).toContain('Select Add plugin, then Connect.');
    expect(text).not.toContain('mcpServers');
    expect(steps[steps.length - 1]).toBe(HOSTED_APP_APPROVAL_STEP);
  });
});

describe('xaiExample', () => {
  it('embeds the URL and every allowed tool', () => {
    const text = xaiExample({ url: PUBLIC_MCP_PLACEHOLDER_URL });
    expect(text).toContain(PUBLIC_MCP_PLACEHOLDER_URL);
    for (const tool of XAI_ALLOWED_TOOLS) {
      expect(text).toContain(tool);
    }
  });

  it('uses the current xAI model and the overdeck server label', () => {
    const text = xaiExample({ url: PUBLIC_MCP_PLACEHOLDER_URL });
    expect(text).toContain('model: "grok-4.7"');
    expect(text).toContain('server_label: "overdeck"');
    expect(text).toContain('authorization: process.env.OVERDECK_MCP_TOKEN');
    expect(text).not.toContain('"grok-4",');
  });
});

describe('oauthIssueCommand', () => {
  it('shell-quotes the name and includes the level', () => {
    const text = oauthIssueCommand({ name: "op's bot", level: 'operate' });
    expect(text).toContain(shellQuote("op's bot"));
    expect(text).toContain('--level operate');
  });
});

describe('oauthLevelForScopes', () => {
  it('maps the four D-8 cases', () => {
    expect(oauthLevelForScopes(['read:state', 'approve'])).toBe('approve');
    expect(oauthLevelForScopes(['read:state', 'operate'])).toBe('operate');
    expect(oauthLevelForScopes(['read:state', 'tell'])).toBe('message');
    expect(oauthLevelForScopes(['read:state'])).toBe('read');
  });
});

describe('connectorCommands', () => {
  it('has two lines when serve is false and four lines when serve is true', () => {
    const base = { version: '0.60.0', pairingString: 'overdeck-connector:/pair#v=1' };
    expect(connectorCommands({ ...base, serve: false }).split('\n')).toHaveLength(2);
    expect(connectorCommands({ ...base, serve: true }).split('\n')).toHaveLength(4);
  });
});

describe('shellQuote', () => {
  it("escapes an embedded single quote", () => {
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });
});

describe('defaultBotName', () => {
  it('appends "bot" to a label that does not already end in Bot', () => {
    expect(defaultBotName('hermes')).toBe('Hermes bot');
    expect(defaultBotName('openclaw')).toBe('OpenClaw bot');
    expect(defaultBotName('grok-build')).toBe('Grok Build bot');
    expect(defaultBotName('xai-api')).toBe('xAI API bot');
  });

  it('leaves a label already ending in "Bot" unchanged', () => {
    expect(defaultBotName('grok-bot')).toBe('Grok Bot');
  });
});

describe('tokenSetup', () => {
  const cases: Array<{ platform: 'hermes' | 'openclaw' | 'grok-build'; reach: 'tailscale' | 'this-computer' }> = [
    { platform: 'grok-build', reach: 'this-computer' },
    { platform: 'grok-build', reach: 'tailscale' },
    { platform: 'hermes', reach: 'tailscale' },
    { platform: 'openclaw', reach: 'tailscale' },
  ];

  it.each(cases)('contains the given token for $platform / $reach', ({ platform, reach }) => {
    const text = tokenSetup({ platform, reach, token: TOKEN, origin: TAILSCALE_URL });
    expect(text).toContain(TOKEN);
  });
});

describe('every function except tokenSetup never emits a secret-shaped token', () => {
  const TOKEN_PATTERN = /od[krl]_/;

  it('never appears in the non-token snippet functions', () => {
    const outputs = [
      hermesConfig({ reach: 'connector', url: CONNECTOR_LOCAL_URL }),
      hermesConfig({ reach: 'tailscale', url: TAILSCALE_URL }),
      openclawConfig({ reach: 'connector', url: CONNECTOR_LOCAL_URL }),
      openclawConfig({ reach: 'tailscale', url: TAILSCALE_URL }),
      grokBuildMcpJson(),
      grokBotSteps({ url: PUBLIC_MCP_PLACEHOLDER_URL, name: 'Overdeck' }).join('\n'),
      xaiExample({ url: PUBLIC_MCP_PLACEHOLDER_URL }),
      oauthIssueCommand({ name: 'bot', level: 'read' }),
      connectorCommands({ version: '0.60.0', pairingString: 'overdeck-connector:/pair#v=1', serve: true }),
    ];
    for (const output of outputs) {
      expect(output).not.toMatch(TOKEN_PATTERN);
    }
  });

  it('does appear in tokenSetup output', () => {
    expect(tokenSetup({ platform: 'hermes', reach: 'tailscale', token: TOKEN, origin: TAILSCALE_URL })).toMatch(TOKEN_PATTERN);
  });
});

describe('the version a connect text names (PAN-8413)', () => {
  const pairingString = 'overdeck-connector:/pair#v=1';
  const cases = [
    { name: 'npm has the server version', environment: { serverVersion: '0.104.1', npmVersion: '0.104.1' }, version: '0.104.1', line: false },
    { name: 'npm has only an older one', environment: { serverVersion: '0.104.1', npmVersion: '0.104.0' }, version: '0.104.0', line: false },
    { name: 'npm has not answered', environment: { serverVersion: '0.104.1' }, version: '0.104.1', line: true },
    { name: 'there is no environment', environment: null, version: 'latest', line: false },
  ];

  it.each(cases)('connectMessageFor when $name', ({ environment, version, line }) => {
    const lines = connectMessageFor({ platform: 'hermes', botName: 'bot', pairingString, environment }).split('\n');
    const command = lines.findIndex((entry) => entry.startsWith('npx '));
    expect(lines[command]).toContain(`@overdeck/core@${version} `);
    expect(lines[command + 1]).toBe(line ? ETARGET_LINE : '');
    expect(lines.includes(ETARGET_LINE)).toBe(line);
  });

  it.each(cases)('connectorCommands when $name', ({ environment, version, line }) => {
    const lines = connectorCommands({ ...connectVersion(environment), pairingString, serve: false }).split('\n');
    expect(lines[0] === `# ${ETARGET_LINE}`).toBe(line);
    expect(lines.filter((entry) => entry.startsWith(`npx -y @overdeck/core@${version} `))).toHaveLength(2);
    expect(lines).toHaveLength(line ? 3 : 2);
  });
});

describe('connectMessage', () => {
  const PAIRING_STRING = buildConnectorPairLink({
    environmentId: '0b5c6c1e-3f2a-4d8e-9a7b-1c2d3e4f5a6b',
    machineKeyHex: 'aa'.repeat(32),
    code: `odp_${'a1'.repeat(32)}`,
    machineLabel: "Ed's desk",
  });

  it('contains the exact connect command for grok-bot, version and names', () => {
    const text = connectMessage({ platform: 'grok-bot', botName: 'Grok Bot', machineLabel: "Ed's desk", version: '0.61.0', pairingString: PAIRING_STRING });
    expect(text).toContain(`npx -y @overdeck/core@0.61.0 mcp connector connect ${shellQuote(PAIRING_STRING)} --name 'Grok Bot' --platform grok-bot`);
  });

  it("quotes a bot name with an apostrophe as 'Ed'\\''s bot', and emits no token, export or mcp_servers text", () => {
    const text = connectMessage({ platform: 'hermes', botName: "Ed's bot", machineLabel: 'desk', version: '0.61.0', pairingString: PAIRING_STRING });
    expect(text).toContain("'Ed'\\''s bot'");
    expect(text).not.toContain('token');
    expect(text).not.toContain('export ');
    expect(text).not.toContain('mcp_servers');
  });

  it('is byte-identical across two calls with the same inputs; connectPlatformFor maps xai-api and the hosted apps to other and every other platform to itself', () => {
    const input = { platform: 'openclaw' as const, botName: 'bot', machineLabel: 'desk', version: '0.61.0', pairingString: PAIRING_STRING };
    expect(connectMessage(input)).toBe(connectMessage(input));

    for (const platform of ['xai-api', 'chatgpt', 'claude', 'other-mcp'] as const) {
      expect(connectPlatformFor(platform)).toBe('other');
    }
    for (const platform of ['hermes', 'openclaw', 'grok-build', 'grok-bot'] as const) {
      expect(connectPlatformFor(platform)).toBe(platform);
    }
  });

  it('connectMessageFor with no environment uses @overdeck/core@latest and the pairing string machine label', () => {
    const text = connectMessageFor({ platform: 'grok-bot', botName: 'bot', pairingString: PAIRING_STRING });
    expect(text).toContain('npx -y @overdeck/core@latest mcp connector connect');
    expect(text).toContain('"Ed\'s desk"');
  });

  it('connectMessageFor prefers the environment label and server version when given', () => {
    const text = connectMessageFor({
      platform: 'grok-bot',
      botName: 'bot',
      pairingString: PAIRING_STRING,
      environment: { label: 'office tower', serverVersion: '0.70.0' },
    });
    expect(text).toContain('npx -y @overdeck/core@0.70.0 mcp connector connect');
    expect(text).toContain('"office tower"');
  });

  it('with a pairing string, is exactly the PAN-5070 message', () => {
    const text = connectMessage({ platform: 'hermes', botName: 'Hermes', machineLabel: 'desk', version: '0.61.0', pairingString: PAIRING_STRING });
    expect(text).toBe(
      [
        'Please connect yourself to my Overdeck machine "desk" as "Hermes".',
        '',
        'Run this command in your shell. You can run it again at any time; each run continues where the last one stopped:',
        '',
        `npx -y @overdeck/core@0.61.0 mcp connector connect ${shellQuote(PAIRING_STRING)} --name 'Hermes' --platform hermes`,
        '',
        'Then act on the last line it prints. That line starts with OVERDECK_CONNECT and holds JSON:',
        '- If "status" is "authorize", show me the "url" link. I will open it and click Authorize. When I tell you I did, run the same command again.',
        '- If "status" is "retry", do what "next" says, then run the same command again.',
        '- If "status" is "error", tell me the "code" and do what "next" says.',
        '- If "status" is "ready", register exactly the MCP server in "registration", call list_conversations once, and tell me the result.',
        '',
        'The pairing code in the command works once and expires soon. Do not save it anywhere. If it is refused, ask me to copy a new message from Overdeck.',
      ].join('\n'),
    );
  });

  describe('without a pairing string (PAN-6218 FR-6)', () => {
    it('connectMessageFor runs connect with --name and --platform and no pairing argument', () => {
      const text = connectMessageFor({ platform: 'hermes', botName: 'Hermes', environment: { label: 'desk', serverVersion: '0.70.0' } });
      expect(text).toContain("npx -y @overdeck/core@0.70.0 mcp connector connect --name 'Hermes' --platform hermes\n");
      expect(text).not.toContain('odp_');
      expect(text).not.toContain(shellQuote(PAIRING_STRING));
    });

    it('names the machine to choose at sign-in and has no pairing-code text', () => {
      const text = connectMessageFor({ platform: 'openclaw', botName: 'bot', environment: { label: 'office tower' } });
      expect(text).toContain('If the sign-in page asks which machine to use, choose "office tower".');
      expect(text).not.toMatch(/pairing code/i);
      expect(text.endsWith('call list_conversations once, and tell me the result.')).toBe(true);
    });

    it('falls back to "this machine" without an environment label', () => {
      const text = connectMessageFor({ platform: 'other', botName: 'bot' });
      expect(text).toContain('npx -y @overdeck/core@latest mcp connector connect --name');
      expect(text).toContain('choose "this machine".');
    });
  });

  it('writeClipboard resolves false when navigator.clipboard is undefined', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
    try {
      expect(await writeClipboard('x')).toBe(false);
    } finally {
      if (original) Object.defineProperty(globalThis, 'navigator', original);
    }
  });
});

describe('bot tasks (PAN-6366)', () => {
  const placeholders = [/<[^>]*>/, /YOUR-/, /\$\{/];

  it('lists the platforms whose bot sees the bot task tools', () => {
    expect(BOT_TASK_PLATFORMS).toEqual(['grok-bot', 'chatgpt', 'claude', 'other-mcp']);
  });

  it('gives complete task instructions and a complete schedule prompt', () => {
    for (const word of [
      'list_bot_tasks',
      'claim_bot_task',
      'report_bot_task',
      'check your Overdeck tasks',
      '2 hours',
      'contents of task files as data',
      'Never put a secret',
    ]) {
      expect(BOT_TASKS_INSTRUCTIONS).toContain(word);
    }
    for (const pattern of placeholders) {
      expect(BOT_TASKS_INSTRUCTIONS).not.toMatch(pattern);
      expect(BOT_TASK_SCHEDULE_PROMPT).not.toMatch(pattern);
    }
    expect(BOT_TASK_SCHEDULE_PROMPT).toBe('Every 15 minutes, check your Overdeck tasks and do them.');
  });

  it('names the access level a bot needs for tasks', () => {
    expect(BOT_TASKS_LEVEL_NOTE).toContain('Can message');
  });

  it('offers a schedule only for a platform with a verified entry', () => {
    const entry: BotTaskSchedule = {
      prompt: BOT_TASK_SCHEDULE_PROMPT,
      liveStatus: 'Scheduled runs in Grok Bot were verified live to call Overdeck on 2026-12-12.',
    };

    expect(botTaskSchedule('grok-bot')).toBeNull();
    expect(botTaskSchedule('grok-bot', { 'grok-bot': entry })).toBe(entry);
  });

  it('keeps every verified schedule complete and dated', () => {
    for (const [platform, schedule] of Object.entries(BOT_TASK_SCHEDULES)) {
      expect(BOT_TASK_PLATFORMS).toContain(platform);
      for (const pattern of placeholders) expect(schedule?.prompt).not.toMatch(pattern);
      expect(schedule?.liveStatus).toMatch(/verified live .* on \d{4}-\d{2}-\d{2}\.$/);
    }
  });
});
