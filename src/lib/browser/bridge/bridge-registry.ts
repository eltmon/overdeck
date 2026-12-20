/**
 * The bridges home machines opened to this machine (PAN-6047 WI-19, §5.9, D-18).
 *
 * One bridge per home environment: a second from the same environment replaces the first, which
 * closes with 4409. `call` sends a request frame and waits for its answer; a call that is not
 * answered within 70 s answers 504 `browser_bridge_timeout`, and a bridge that closes fails its
 * pending calls with 503 `browser_bridge_lost`.
 */
import { callerConversationName, type AgentBrowserCaller } from '../agent-caller.js';
import {
  BRIDGE_CALL_TIMEOUT_MS,
  BRIDGE_REPLACED_CLOSE_CODE,
  parseBridgeResponse,
  type BridgeRequest,
} from './bridge-protocol.js';

/** The part of a WebSocket the registry uses. */
export interface BridgeSocket {
  send(text: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (data: unknown, isBinary: boolean) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
}

export interface BridgeAnswer {
  readonly status: number;
  readonly body: unknown;
}

interface Pending {
  readonly resolve: (answer: BridgeAnswer) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface Bridge {
  readonly socket: BridgeSocket;
  readonly pending: Map<string, Pending>;
}

const lost = (): BridgeAnswer => ({ status: 503, body: { error: 'browser_bridge_lost', message: 'The home machine disconnected its browser before it answered.' } });

export class BridgeRegistry {
  private readonly bridges = new Map<string, Bridge>();

  /** Registers home's bridge; an older bridge from the same environment closes with 4409. */
  register(environmentId: string, socket: BridgeSocket): void {
    const older = this.bridges.get(environmentId);
    const bridge: Bridge = { socket, pending: new Map() };
    this.bridges.set(environmentId, bridge);
    if (older) {
      this.failPending(older);
      older.socket.close(BRIDGE_REPLACED_CLOSE_CODE, 'Replaced by a newer bridge');
    }
    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      const answer = parseBridgeResponse(String(data));
      if (!answer) return;
      const pending = bridge.pending.get(answer.id);
      if (!pending) return;
      bridge.pending.delete(answer.id);
      clearTimeout(pending.timer);
      pending.resolve({ status: answer.status, body: answer.body });
    });
    socket.on('close', () => {
      if (this.bridges.get(environmentId) === bridge) this.bridges.delete(environmentId);
      this.failPending(bridge);
    });
  }

  has(environmentId: string): boolean {
    return this.bridges.has(environmentId);
  }

  /** The connected home environments. */
  environments(): string[] {
    return [...this.bridges.keys()];
  }

  /** Sends `request` to `environmentId`'s bridge and answers its status and body. */
  call(environmentId: string, request: BridgeRequest): Promise<BridgeAnswer> {
    const bridge = this.bridges.get(environmentId);
    if (!bridge) return Promise.resolve(lost());
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        bridge.pending.delete(request.id);
        resolve({ status: 504, body: { error: 'browser_bridge_timeout', message: 'The home machine did not answer the browser command within 70 s.' } });
      }, BRIDGE_CALL_TIMEOUT_MS);
      bridge.pending.set(request.id, { resolve, timer });
      try {
        bridge.socket.send(JSON.stringify(request));
      } catch {
        bridge.pending.delete(request.id);
        clearTimeout(timer);
        resolve(lost());
      }
    });
  }

  private failPending(bridge: Bridge): void {
    for (const [id, pending] of bridge.pending) {
      clearTimeout(pending.timer);
      bridge.pending.delete(id);
      pending.resolve(lost());
    }
  }
}

let shared: BridgeRegistry | null = null;

/** The server's one bridge registry. */
export function sharedBridgeRegistry(): BridgeRegistry {
  shared ??= new BridgeRegistry();
  return shared;
}

export interface BridgeChoiceDeps {
  readonly environments: () => readonly string[];
  /** The environment that started a conversation through a work door, or null. */
  readonly startedBy: (conversationName: string) => string | null;
  /** `OVERDECK_PUBLIC_LINK_ONLY=1`: this server is a Fly machine. */
  readonly publicLinkOnly: () => boolean;
}

/**
 * D-18: the home environment whose bridge an agent's browser call goes down, or null to run it on
 * this machine's own browser. A conversation started by a connected home goes to that home; a
 * caller without provenance goes to the one bridge of a Fly machine (and nowhere when two or more
 * are connected). The operator never goes down a bridge.
 */
export function chooseBridge(
  caller: { readonly kind: 'operator' } | Pick<AgentBrowserCaller, 'kind' | 'agentId' | 'agentKind' | 'scopes'>,
  deps: BridgeChoiceDeps,
): string | null {
  if (caller.kind !== 'agent') return null;
  const environments = deps.environments();
  if (environments.length === 0) return null;
  const conversation = callerConversationName(caller);
  const startedBy = conversation === null ? null : deps.startedBy(conversation);
  if (startedBy !== null) return environments.includes(startedBy) ? startedBy : null;
  return deps.publicLinkOnly() && environments.length === 1 ? environments[0]! : null;
}
