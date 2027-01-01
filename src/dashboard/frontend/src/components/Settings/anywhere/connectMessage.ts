/**
 * PAN-5070 W-6: the one message "Connect a bot" copies for the operator to paste into a bot's
 * chat. It carries the `mcp connector connect` command and tells the bot what to do with the
 * status line that command ends with (see src/lib/mcp/connector/connect-output.ts).
 */
import { ETARGET_LINE, parseConnectorPairLink } from '@overdeck/contracts';

import { isHostedApp, shellQuote, type BotPlatform } from './botSnippets';

/** Mirrors CONNECT_PLATFORMS in src/lib/mcp/connector/connect-output.ts (the `--platform` values). */
export const CONNECT_PLATFORM_IDS = ['grok-bot', 'grok-build', 'hermes', 'openclaw', 'other'] as const;
export type ConnectPlatformId = (typeof CONNECT_PLATFORM_IDS)[number];
export const CONNECT_PLATFORM_LABELS: Record<ConnectPlatformId, string> = {
  'grok-bot': 'Grok Bot',
  'grok-build': 'Grok Build',
  hermes: 'Hermes',
  openclaw: 'OpenClaw',
  other: 'your bot',
};

/** The dialog's platform as a `--platform` id; xai-api and the hosted apps (public reach only) map to 'other'. */
export function connectPlatformFor(platform: BotPlatform): ConnectPlatformId {
  if (platform === 'xai-api' || isHostedApp(platform)) return 'other';
  return platform;
}

/**
 * With a pairing string the command pairs with that one-time code. Without one (PAN-6218 FR-6)
 * the command asks this machine for access, and the bot signs in and picks the machine itself:
 * the message names the machine to choose and has no pairing-code paragraph.
 */
export function connectMessage(input: {
  platform: ConnectPlatformId;
  botName: string;
  machineLabel: string;
  version: string;
  /** PAN-8413: nothing is known about whether npm has `version`, so the message says what to do on `ETARGET`. */
  mayBeMissing?: boolean;
  pairingString?: string;
}): string {
  const { platform, botName, machineLabel, version, mayBeMissing, pairingString } = input;
  const pairingArg = pairingString === undefined ? '' : ` ${shellQuote(pairingString)}`;
  return [
    `Please connect yourself to my Overdeck machine "${machineLabel}" as "${botName}".`,
    '',
    'Run this command in your shell. You can run it again at any time; each run continues where the last one stopped:',
    '',
    `npx -y @overdeck/core@${version} mcp connector connect${pairingArg} --name ${shellQuote(botName)} --platform ${platform}`,
    ...(mayBeMissing ? [ETARGET_LINE] : []),
    '',
    ...(pairingString === undefined ? [`If the sign-in page asks which machine to use, choose "${machineLabel}".`, ''] : []),
    'Then act on the last line it prints. That line starts with OVERDECK_CONNECT and holds JSON:',
    '- If "status" is "authorize", show me the "url" link. I will open it and click Authorize. When I tell you I did, run the same command again.',
    '- If "status" is "retry", do what "next" says, then run the same command again.',
    '- If "status" is "error", tell me the "code" and do what "next" says.',
    '- If "status" is "ready", register exactly the MCP server in "registration", call list_conversations once, and tell me the result.',
    ...(pairingString === undefined
      ? []
      : ['', 'The pairing code in the command works once and expires soon. Do not save it anywhere. If it is refused, ask me to copy a new message from Overdeck.']),
  ].join('\n');
}

/**
 * PAN-8413: the version a command may name. `npmVersion` is published; without it the server's own
 * version may not be on npm yet (also on a server older than the field); without either, `latest`.
 */
export function connectVersion(environment: { serverVersion?: string; npmVersion?: string } | null | undefined): {
  version: string;
  mayBeMissing: boolean;
} {
  if (environment?.npmVersion) return { version: environment.npmVersion, mayBeMissing: false };
  if (environment?.serverVersion) return { version: environment.serverVersion, mayBeMissing: true };
  return { version: 'latest', mayBeMissing: false };
}

/**
 * Resolves version (`connectVersion`) and machine label (environment label, else the
 * pairing string's machineLabel, else 'this machine'), then calls connectMessage. Without a
 * pairing string the message is the stringless one (PAN-6218 FR-6).
 */
export function connectMessageFor(input: {
  platform: ConnectPlatformId;
  botName: string;
  pairingString?: string;
  environment?: { label?: string; serverVersion?: string; npmVersion?: string } | null;
}): string {
  const fromPairing = input.pairingString === undefined ? undefined : parseConnectorPairLink(input.pairingString)?.machineLabel;
  const machineLabel = input.environment?.label ?? fromPairing ?? 'this machine';
  return connectMessage({
    platform: input.platform,
    botName: input.botName,
    machineLabel,
    ...connectVersion(input.environment),
    ...(input.pairingString === undefined ? {} : { pairingString: input.pairingString }),
  });
}

/** `navigator.clipboard.writeText`; resolves false (never throws) when there is no clipboard or it refuses. */
export async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
