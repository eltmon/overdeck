/**
 * The stringless `connect`: ask a machine for access (PAN-5799, machine side PAN-5686).
 *
 * Without a pairing string the connector has no one-time code, so it asks the machine instead. It
 * keeps one request in `pending-request.json` (a request id and a fresh link key), dials the
 * machine through the overdeck.ai directory in channel mode `connector-request` (direct, then
 * relay), and posts `POST /api/connectors/access-request` once per run. The machine shows the
 * request in Needs you; root approves or denies it there. A later run of the same command posts
 * again and collects the `connector` token once root approved.
 *
 * Security model (PAN-5686, binding here):
 *  1. No token without root's approval: `pairing.json` is written only from a `200` answer, and
 *     the machine answers `200` only after root approved. Nothing overdeck.ai says can stand in.
 *  2. The code is the man-in-the-middle check: the connector prints the code of the channel that
 *     created the request, the one the Needs-you card shows, and tells the user to approve only
 *     on a match. Every channel computes a new code, so a later `202` shows the stored one.
 *  3. The machine key does not change silently: after the first channel the record keeps the key
 *     that channel proved, and a channel that proves another key stops the run before any POST.
 *
 * Rotation (a new request id and link key, code cleared) happens at most once per call, on `202`
 * with no stored code and on `409 key-mismatch` / `409 link-key-in-use`. Every end of the call is
 * a status: nothing throws. Nothing here prints a token or a link secret key.
 */
import { ChannelOpenError } from '@overdeck/anywhere-channel';

import type { ChannelSocket } from '../../anywhere/channel/channel-socket.js';
import { setRtcDialer } from '../../anywhere/channel/open.js';
import { isNoRelayCandidate } from '../../anywhere/channel/rtc-transport.js';
import type { ConnectorIo } from './account.js';
import { noDirectPathMessage } from './channel-api.js';
import { type ConnectCode, type ConnectPlatform, type ConnectStatus, failureStatus } from './connect-output.js';
import type { ConnectorRtc } from './dial.js';
import { machineInDirectory, waitDirectoryOnline } from './directory.js';
import {
  type ConnectorAccount,
  type ConnectorIdentity,
  type ConnectorPairing,
  type ConnectorPendingRequest,
  ensureIdentity,
  ensureLocalToken,
  newPendingRequest,
  readPendingRequest,
  removePendingRequest,
  replaceLinkKey,
  rotatePendingRequest,
  writePairing,
  writePendingRequest,
} from './home.js';
import { connectorLabel, type ConnectorDeps, PAIR_CHANNEL_TIMEOUT_MS, parseExchangeAnswer, postOverChannel } from './pair.js';

/** The scopes a stringless connector asks for: the bot defaults (PAN-5686 AD-7). */
export const CONNECTOR_REQUEST_SCOPES = ['read:state', 'read:conversations', 'tell'] as const;

export const ACCESS_REQUEST_PATH = '/api/connectors/access-request';

/** The machine counts the name in UTF-16 units; it refuses more than this. */
const MAX_NAME_UNITS = 64;
const SAS_RE = /^\d{3} \d{3}$/;

export type RequestOutcome =
  /** `pairing.json` written, `pending-request.json` deleted. */
  | { kind: 'approved'; pairing: ConnectorPairing }
  /** Every other end, already a status line. */
  | { kind: 'stopped'; status: ConnectStatus };

export interface RequestInput {
  home: string;
  /** `--name`; the host name when absent. */
  name?: string;
  platform: ConnectPlatform;
  appVersion: string;
  account: ConnectorAccount;
  /** The machine of a pairing that needs repair (PAN-5799 AD-6 step 4), or null. */
  repairTarget: { environmentId: string; label: string } | null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stopped(code: ConnectCode, detail?: string): RequestOutcome {
  return { kind: 'stopped', status: failureStatus(code, detail) };
}

/** `connectorLabel` keeps 64 code points; cut whole code points until it fits in 64 UTF-16 units. */
export function requestName(label: string): string {
  const points = Array.from(label);
  while (points.join('').length > MAX_NAME_UNITS) points.pop();
  return points.join('');
}

function channelOpenCode(error: unknown): string | null {
  return error instanceof ChannelOpenError ? error.code : null;
}

/** The status a failed dial ends with when the error itself decides it. */
function dialRefusal(error: unknown): RequestOutcome | null {
  const code = channelOpenCode(error);
  if (code === 'unsupported') return stopped('machine-update-needed', errorText(error));
  if (code === 'pairing-refused') return stopped('machine-busy', errorText(error));
  return null;
}

type Dialed = { ok: true; channel: ChannelSocket } | { ok: false; outcome: RequestOutcome };

/** Direct, then relay, as `pairWithMachine` dials, in channel mode `connector-request`. */
async function dialMachine(stored: ConnectorPendingRequest, machineLabel: string, rtc: ConnectorRtc, deps: ConnectorDeps): Promise<Dialed> {
  const opts = {
    mode: 'connector-request' as const,
    requestId: stored.requestId,
    localKey: { publicKey: Buffer.from(stored.linkPublicKey, 'hex'), secretKey: Buffer.from(stored.linkSecretKey, 'hex') },
    timeoutMs: PAIR_CHANNEL_TIMEOUT_MS,
  };
  try {
    return { ok: true, channel: await deps.openPairingChannel(`rtc://${stored.environmentId}`, opts) };
  } catch (directError) {
    const refused = dialRefusal(directError);
    if (refused) return { ok: false, outcome: refused };
    if (rtc.relayRefusal() !== null) return { ok: false, outcome: stopped('relay-plan-needed', noDirectPathMessage(machineLabel)) };
    try {
      return { ok: true, channel: await deps.openPairingChannel(`rtc+turn://${stored.environmentId}`, opts) };
    } catch (relayError) {
      const relayRefused = dialRefusal(relayError);
      if (relayRefused) return { ok: false, outcome: relayRefused };
      const detail = `Could not reach ${machineLabel}. relay: ${errorText(relayError)}; direct: ${errorText(directError)}`;
      return { ok: false, outcome: stopped(isNoRelayCandidate(relayError) ? 'no-webrtc-egress' : 'machine-unreachable', detail) };
    }
  }
}

/** The machine named by AD-6 when no request is stored yet, or the status that ends the run. */
function chooseTarget(
  input: RequestInput,
  machines: ReadonlyArray<{ environmentId: string; label: string }>,
): { ok: true; target: { environmentId: string; label: string } } | { ok: false; outcome: RequestOutcome } {
  const only = machines.length === 1 ? { environmentId: machines[0]!.environmentId, label: machines[0]!.label } : null;
  const target = input.account.target ?? input.repairTarget ?? only;
  if (target) return { ok: true, target };
  if (machines.length === 0) return { ok: false, outcome: stopped('machine-not-in-account', 'This overdeck.ai account has no machine in its directory.') };
  const labels = machines.map((machine) => machine.label).join(', ');
  return { ok: false, outcome: stopped('machine-choice-needed', `The account has ${machines.length} machines: ${labels}`) };
}

function errorField(json: unknown): string {
  const error = (typeof json === 'object' && json !== null ? json : {}) as { error?: unknown };
  return typeof error.error === 'string' ? error.error : '';
}

function codeField(json: unknown): unknown {
  return typeof json === 'object' && json !== null ? (json as { code?: unknown }).code : undefined;
}

/** Ask the chosen machine for access; see the module header. */
export async function requestMachineAccess(input: RequestInput, io: ConnectorIo, deps: ConnectorDeps): Promise<RequestOutcome> {
  const { home } = input;
  let identity: ConnectorIdentity;
  let stored: ConnectorPendingRequest | null;
  try {
    identity = await ensureIdentity(home);
    stored = await readPendingRequest(home);
  } catch (error) {
    return stopped('home-unreadable', errorText(error));
  }

  const name = requestName(connectorLabel(input.name, identity.clientId));
  const directory = deps.createDirectory({ account: input.account, identity, label: name, appVersion: input.appVersion });
  let rtc: ConnectorRtc | null = null;
  let channel: ChannelSocket | null = null;
  try {
    try {
      await directory.start();
      await waitDirectoryOnline(directory);
    } catch (error) {
      return stopped(directory.state === 'refused' ? 'directory-refused' : 'network', errorText(error));
    }

    if (!stored) {
      const chosen = chooseTarget(input, directory.machines);
      if (!chosen.ok) return chosen.outcome;
      stored = newPendingRequest(chosen.target, deps.now());
      await writePendingRequest(home, stored);
    }

    const found = machineInDirectory(directory, stored.environmentId);
    if (!found.ok) {
      const listed = directory.machines.some((machine) => machine.environmentId === stored?.environmentId);
      return stopped(listed ? 'machine-offline' : 'machine-not-in-account', found.error);
    }
    rtc = deps.createRtc(directory);
    setRtcDialer(rtc.dialer);

    let rotated = false;
    for (;;) {
      const dialed = await dialMachine(stored, found.machine.label, rtc, deps);
      if (!dialed.ok) return dialed.outcome;
      channel = dialed.channel;
      const channelKey = channel.channel.remoteKeyHex;
      // Security point 3: a different key than this request saw before stops the run, before any POST.
      if (stored.machineKeyHex !== null && stored.machineKeyHex !== channelKey) {
        return stopped('machine-key-changed', `${stored.machineLabel} proved key ${channelKey}; this request saw ${stored.machineKeyHex}.`);
      }

      let answer: { status: number; json: unknown };
      try {
        answer = await postOverChannel(channel, ACCESS_REQUEST_PATH, {
          v: 1,
          clientId: identity.clientId,
          name,
          platform: input.platform,
          scopes: [...CONNECTOR_REQUEST_SCOPES],
        });
      } catch (error) {
        return stopped('machine-unreachable', errorText(error));
      }

      const pending = (record: ConnectorPendingRequest): RequestOutcome => {
        io.out(`Asked ${record.machineLabel} for access. Code: ${record.code}.`);
        return stopped('machine-approval-pending', `Approve "${name}" on ${record.machineLabel} in Needs you only if it shows code ${record.code}.`);
      };

      // Every answer returns here except the two that rotate: 202 with no stored code, and 409.
      if (answer.status === 201) {
        const sas = channel.channel.approvalSas;
        if (typeof sas !== 'string' || !SAS_RE.test(sas)) return stopped('machine-request-failed', 'The machine created the request but the channel carried no code.');
        // H-2: a machine that restarted made a new request; its code replaces the stored one.
        stored = { ...stored, machineKeyHex: channelKey, code: sas };
        await writePendingRequest(home, stored);
        return pending(stored);
      } else if (answer.status === 202) {
        if (stored.code !== null) {
          if (stored.machineKeyHex === null) {
            stored = { ...stored, machineKeyHex: channelKey };
            await writePendingRequest(home, stored);
          }
          return pending(stored);
        }
        // H-3: no code to show, so rotate.
      } else if (answer.status === 200) {
        const approved = parseExchangeAnswer(answer.json);
        if (!approved) return stopped('machine-request-failed', 'The machine approved the request but sent an unexpected answer.');
        if (approved.descriptor.machineKey !== undefined && approved.descriptor.machineKey !== channelKey) {
          return stopped('machine-key-changed', `${stored.machineLabel}'s approval names key ${approved.descriptor.machineKey}; the channel proved ${channelKey}.`);
        }
        await replaceLinkKey(home, identity, {
          publicKey: Buffer.from(stored.linkPublicKey, 'hex'),
          secretKey: Buffer.from(stored.linkSecretKey, 'hex'),
        });
        const pairing: ConnectorPairing = {
          v: 1,
          environmentId: stored.environmentId,
          machineKeyHex: channelKey,
          machineLabel: approved.descriptor.label,
          token: approved.token,
          tokenId: approved.tokenId,
          scopes: approved.scopes,
          pairedAt: deps.now().toISOString(),
        };
        await writePairing(home, pairing);
        await ensureLocalToken(home);
        await removePendingRequest(home);
        return { kind: 'approved', pairing };
      } else if (answer.status === 403) {
        await removePendingRequest(home);
        return stopped('machine-denied', `${stored.machineLabel} denied "${name}".`);
      } else if (answer.status === 409 && (codeField(answer.json) === 'key-mismatch' || codeField(answer.json) === 'link-key-in-use')) {
        // AD-7: the machine no longer takes this request's key; a new request with a new key.
      } else if (answer.status === 429) {
        return stopped('machine-busy', `${stored.machineLabel} has too many waiting requests.`);
      } else if (answer.status >= 500) {
        return stopped('machine-unreachable', `HTTP ${answer.status} ${errorField(answer.json)}`.trimEnd());
      } else {
        return stopped('machine-request-failed', `HTTP ${answer.status} ${errorField(answer.json) || String(codeField(answer.json) ?? '')}`.trimEnd());
      }

      if (rotated) return stopped('machine-request-failed', `The machine refused the request again after a new request was made (HTTP ${answer.status}).`);
      rotated = true;
      channel.destroy();
      channel = null;
      stored = rotatePendingRequest(stored);
      await writePendingRequest(home, stored);
    }
  } catch (error) {
    return stopped('machine-request-failed', errorText(error));
  } finally {
    channel?.destroy();
    setRtcDialer(null);
    rtc?.stop();
    directory.stop();
  }
}
