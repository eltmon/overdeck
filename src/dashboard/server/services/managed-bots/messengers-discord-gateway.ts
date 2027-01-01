/**
 * PAN-8195: one connection to the gateway of Discord, which brings the events of a bot. See docs/managed-bots/messengers.md.
 *
 * Events are taken one after the other, and the session names the last one that was done with. When the connection breaks, or an
 * event could not be stored, the next one resumes there and Discord brings everything after it again.
 */
import { MessengerError } from './messengers-door.js';
import { discordId, type DiscordObject, isDiscordObject, isGateway } from './messengers-discord-api.js';

/** The servers of the bot, messages there, and direct messages. None of them has to be allowed by Discord. */
const INTENTS = (1 << 0) | (1 << 9) | (1 << 12);
const HELLO_MS = 20_000;
/** Any other code than 1000 and 1001 keeps the session at Discord. */
const KEEP_SESSION = 4_000;

export interface DiscordSession {
  readonly id: string;
  readonly seq: number;
  readonly url: string;
}

/** The parts of a `WebSocket` of `ws` that are used here. */
export interface DiscordSocket {
  send(text: string): void;
  close(code: number): void;
  on(event: 'message', listener: (data: unknown) => void): unknown;
  on(event: 'close', listener: (code: number) => void): unknown;
  on(event: 'error', listener: () => void): unknown;
}

export interface DiscordGatewayOptions {
  readonly token: string;
  readonly url: string;
  /** Null begins a new one. */
  readonly session: DiscordSession | null;
  connect(url: string): DiscordSocket;
  readonly signal: AbortSignal;
  /** The session with this event done. Rejects when it has to come again. */
  onEvent(name: string, data: DiscordObject, session: DiscordSession): Promise<void>;
  /** Regularly while the connection is alive, with the last event that is done. False ends it. */
  onBeat(session: DiscordSession | null): boolean;
}

/**
 * Resolves when the connection is over after it was of use, with the session to go on with; null when Discord forgot it. Rejects with
 * a `MessengerError` when it was not, or with the error of `onEvent`.
 */
export function discordGateway({ token, url, session: resumed, connect, signal, onEvent, onBeat }: DiscordGatewayOptions): Promise<DiscordSession | null> {
  return new Promise((resolve, reject) => {
    let session = resumed;
    let heard = resumed?.seq ?? null;
    let wasReady = false;
    let isAnswered = true;
    let isForgotten = false;
    let isOver = false;
    let chain: Promise<void> = Promise.resolve();
    let beats: ReturnType<typeof setTimeout> | undefined;

    const socket = connect(`${url.replace(/\/$/, '')}/?v=10&encoding=json`);
    const patience = setTimeout(() => end(new MessengerError('offline', 'The gateway of Discord did not answer')), HELLO_MS);
    patience.unref?.();

    function end(error: unknown = null): void {
      if (isOver) return;
      isOver = true;
      clearTimeout(patience);
      clearTimeout(beats);
      signal.removeEventListener('abort', stop);
      try {
        socket.close(KEEP_SESSION);
      } catch {
        // It was closed already.
      }
      // An event that is being stored now is finished first.
      void chain.finally(() => (error === null ? resolve(isForgotten ? null : session) : reject(error)));
    }
    const stop = (): void => end();
    const lost = (): void => end(wasReady ? null : new MessengerError('offline', 'The connection to the gateway of Discord ended'));
    const say = (op: number, d: unknown): void => {
      try {
        socket.send(JSON.stringify({ op, d }));
      } catch {
        lost();
      }
    };

    function beat(everyMs: number): void {
      // Discord did not answer the last one, so nothing arrives any more.
      if (!isAnswered) return lost();
      if (wasReady && !onBeat(session)) return end();
      isAnswered = false;
      say(1, heard);
      beats = setTimeout(() => beat(everyMs), everyMs);
      beats.unref?.();
    }

    function hello(data: unknown): void {
      const everyMs = isDiscordObject(data) && typeof data['heartbeat_interval'] === 'number' ? data['heartbeat_interval'] : 41_250;
      beats = setTimeout(() => beat(everyMs), everyMs * Math.random());
      beats.unref?.();
      if (session === null) say(2, { token, intents: INTENTS, properties: { os: process.platform, browser: 'overdeck', device: 'overdeck' } });
      else say(6, { token, session_id: session.id, seq: session.seq });
    }

    async function take(name: string, data: DiscordObject, seq: number): Promise<void> {
      if (isOver) return;
      let next = session && { ...session, seq };
      if (name === 'READY') {
        const [id, resumeUrl] = [data['session_id'], data['resume_gateway_url']];
        if (typeof id !== 'string') throw new MessengerError('offline', 'Discord did not name the session');
        next = { id, seq, url: typeof resumeUrl === 'string' && isGateway(resumeUrl) ? resumeUrl : url };
      }
      if (next === null) return;
      if (name === 'READY' || name === 'RESUMED') wasReady = true;
      await onEvent(name, data, next);
      session = next;
    }

    socket.on('message', (raw) => {
      if (isOver) return;
      let frame: unknown;
      try {
        frame = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!isDiscordObject(frame)) return;
      const { op, d, s, t } = frame;
      switch (op) {
        case 0:
          if (typeof s !== 'number' || typeof t !== 'string') return;
          clearTimeout(patience);
          heard = s;
          chain = chain.then(() => take(t, isDiscordObject(d) ? d : {}, s)).catch((error: unknown) => end(error));
          return;
        case 1: return say(1, heard);
        case 7: return lost();
        case 9:
          isForgotten = d !== true;
          return end(d === true || resumed !== null ? null : new MessengerError('offline', 'Discord took no session'));
        case 10: return hello(d);
        case 11: isAnswered = true;
      }
    });
    socket.on('error', lost);
    socket.on('close', (code) => {
      if (code === 4_004) return end(new MessengerError('unauthorized', 'Discord does not accept the token of this bot'));
      if (code >= 4_010 && code <= 4_014) return end(new MessengerError('refused', 'Discord refused the connection of this bot'));
      if (code === 4_007 || code === 4_009) {
        isForgotten = true;
        return end(resumed !== null || wasReady ? null : new MessengerError('offline', 'Discord ended the session'));
      }
      lost();
    });
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

/** What the record keeps of it between two starts. */
export function readDiscordSession(cursor: string | null): DiscordSession | null {
  const kept: unknown = cursor === null ? null : JSON.parse(cursor);
  if (!isDiscordObject(kept)) return null;
  const { id, seq, url } = kept;
  return typeof id === 'string' && typeof seq === 'number' && typeof url === 'string' && isGateway(url) ? { id, seq, url } : null;
}

/** A channel or a role of a server, with its name; null for one that nobody can choose. */
export function namedInServer(entry: DiscordObject): { readonly id: string; readonly name: string } | null {
  const id = discordId(entry['id']);
  return id !== null && typeof entry['name'] === 'string' && entry['name'].trim() !== '' ? { id, name: entry['name'] } : null;
}
