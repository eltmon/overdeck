/**
 * PAN-8197: the sign-in to Google for one connection, with the desktop client that the operator made (RFC 8252: the browser comes back to
 * a port of this computer that is open for this one sign-in, with a state and PKCE). Nothing is stored before the operator has
 * finished it, and what the browser brings back counts only for the connection that began it.
 *
 * For `files` the page of Google is its file picker. It asks for `drive.file` alone, which opens only the files that are chosen there.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { MANAGED_BOT_GOOGLE_ACCESS, type ManagedBotGoogleAccess } from '@overdeck/contracts';

import { createPkcePair } from '../../../../lib/account/pkce.js';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
/** How long the port stays open for the person. */
export const GOOGLE_SIGN_IN_MS = 10 * 60_000;
/** Google adds them to every sign-in that says who it is. */
const WHO = ['openid', 'email', 'https://www.googleapis.com/auth/userinfo.email'];

export interface SignInReturn {
  readonly code: string;
  readonly verifier: string;
  readonly redirectUri: string;
  /** Only from the file picker. */
  readonly picked: readonly string[];
}

interface Open {
  readonly state: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly server: Server;
  readonly timer: ReturnType<typeof setTimeout>;
  came: { readonly code: string; readonly picked: readonly string[] } | 'cancelled' | null;
}

const sameText = (a: string, b: string): boolean => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
const page = (said: string): string => `<!doctype html><html lang="en"><meta charset="utf-8"><title>Overdeck</title><body style="font:16px system-ui;margin:3rem"><h1 style="font-size:1.25rem">${said}</h1><p>Close this page and go back to your bot in Overdeck.</p></body></html>`;

/** Whether Google gave what was asked for, no less and no more. */
export function scopesFit(access: ManagedBotGoogleAccess, scope: unknown): 'fits' | 'less' | 'more' {
  const given = typeof scope === 'string' ? scope.split(' ').filter(Boolean) : [];
  const wanted: readonly string[] = MANAGED_BOT_GOOGLE_ACCESS[access].scopes;
  if (!wanted.every((name) => given.includes(name))) return 'less';
  return given.every((name) => wanted.includes(name) || WHO.includes(name)) ? 'fits' : 'more';
}

export class GoogleSignIns {
  private readonly open = new Map<string, Open>();

  /** Opens a port and answers the page of Google. An earlier sign-in of this connection is over. */
  async begin(appId: string, access: ManagedBotGoogleAccess, clientId: string, account: string | null): Promise<string> {
    this.end(appId);
    const { verifier, challenge } = createPkcePair();
    const state = randomBytes(24).toString('base64url');
    const server = createServer((request, response) => {
      const answer = (status: number, said: string): void => void response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' }).end(page(said));
      const entry = this.open.get(appId);
      if (!entry || entry.server !== server || request.method !== 'GET' || request.headers.host !== new URL(entry.redirectUri).host) return answer(404, 'This sign-in is over.');
      switch (this.take(entry, `${entry.redirectUri}${request.url ?? '/'}`)) {
        case 'taken': return answer(200, 'You are signed in.');
        case 'cancelled': return answer(200, 'Nothing was connected.');
        case 'foreign': return answer(404, 'This is not the sign-in that was started.');
      }
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const timer = setTimeout(() => this.end(appId), GOOGLE_SIGN_IN_MS);
    timer.unref?.();
    server.unref();
    this.open.set(appId, { state, verifier, redirectUri, server, timer, came: null });
    const isPicker = access === 'files';
    return `${AUTH_URL}?${new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', state, code_challenge: challenge, code_challenge_method: 'S256', access_type: 'offline',
      // The picker takes no other scope beside its own, and no second account question.
      scope: [...MANAGED_BOT_GOOGLE_ACCESS[access].scopes, ...(isPicker ? [] : ['openid', 'email'])].join(' '),
      ...(isPicker ? { prompt: 'consent', trigger_onepick: 'true', allow_multiple: 'true' } : { prompt: 'consent select_account' }),
      ...(account === null ? {} : { login_hint: account }),
    })}`;
  }

  /** Reads what the browser brought back, once. */
  private take(entry: Open, address: string): 'taken' | 'cancelled' | 'foreign' {
    const url = URL.canParse(address) ? new URL(address) : null;
    const state = url?.searchParams.get('state') ?? '';
    if (!url || url.origin !== entry.redirectUri || !sameText(state, entry.state)) return 'foreign';
    if (entry.came !== null) return entry.came === 'cancelled' ? 'cancelled' : 'taken';
    const code = url.searchParams.get('code');
    if (!code || code.length > 2_000) {
      entry.came = 'cancelled';
      return 'cancelled';
    }
    const picked = (url.searchParams.get('picked_file_ids') ?? '').split(',').filter((id) => /^[\w-]{10,200}$/.test(id));
    entry.came = { code, picked: [...new Set(picked)] };
    return 'taken';
  }

  /** What came back. `address` is where the browser of another computer ended. A result is given once. */
  finish(appId: string, address: string | null): SignInReturn | 'waiting' | 'cancelled' | 'foreign' | 'none' {
    const entry = this.open.get(appId);
    if (!entry) return 'none';
    if (address !== null && this.take(entry, address.trim()) === 'foreign') return 'foreign';
    const { came, verifier, redirectUri } = entry;
    if (came === null) return 'waiting';
    this.end(appId);
    return came === 'cancelled' ? 'cancelled' : { ...came, verifier, redirectUri };
  }

  end(appId: string): void {
    const entry = this.open.get(appId);
    if (!entry) return;
    this.open.delete(appId);
    clearTimeout(entry.timer);
    entry.server.close();
    entry.server.closeIdleConnections();
  }
}
