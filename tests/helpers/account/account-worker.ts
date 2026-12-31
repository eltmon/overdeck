/**
 * The bundled account Worker on real workerd, for account integration tests (PAN-4293, PAN-8155).
 *
 * `startAccountWorker` bundles `services/account` with `wrangler deploy --dry-run` (no credentials, no upload),
 * loads it into Miniflare with a local D1 and every migration applied, and stands in for GitHub through
 * outboundService. `identity` is who GitHub says is signing in.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = resolve(import.meta.dirname, '../../..');
const SERVICE_DIR = join(ROOT, 'services/account');

// miniflare and wrangler are devDependencies of the services/account workspace, not of the root,
// so resolve them from there (Bun installs workspace deps under the workspace's own node_modules).
const serviceRequire = createRequire(join(SERVICE_DIR, 'package.json'));
type MiniflareModule = typeof import('../../../services/account/node_modules/miniflare');
type Miniflare = InstanceType<MiniflareModule['Miniflare']>;

export const BASE = 'https://account.test';
/** The GitHub access token the stub hands out. */
export const STUB_TOKEN = 'gho_stubbed';
export const OWNER_ID = 1;
export const ENV_ID = '11111111-2222-4333-8444-555555555555';
export const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
export const LOOPBACK_REDIRECT = 'http://127.0.0.1:4567/cb';

export interface GitHubUser {
  id: number;
  login: string;
}

export interface PkceClient {
  readonly redirectUri: string;
  readonly platform: string;
}

/** A dashboard or CLI on this computer. */
const LOCAL_CLIENT: PkceClient = { redirectUri: LOOPBACK_REDIRECT, platform: 'linux-x64' };

export interface AccountWorker {
  readonly mf: Miniflare;
  /** The identity the GitHub stub returns for GET /user; tests switch it. */
  identity: GitHubUser;
  /** Outbound requests other than GitHub's two. */
  readonly unexpectedOutbound: string[];
  req(path: string, init?: RequestInit & { ip?: string }): Promise<Response>;
  githubCallback(state: string, ip?: string): Promise<Response>;
  pkceStart(ip?: string, client?: PkceClient): Promise<Response>;
  /** Start → GitHub callback → the Authorize step (confirmed same-origin) → the client redirect URL (PAN-6231). */
  pkceSignIn(ip?: string, client?: PkceClient): Promise<URL>;
  dispose(): Promise<void>;
}

export function formBody(fields: Record<string, string>): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() };
}

/** A form post from the account service's own page: carries the same-origin Origin header the /activate POSTs require. */
export function browserForm(fields: Record<string, string>): RequestInit {
  const init = formBody(fields);
  return { ...init, headers: { ...(init.headers as Record<string, string>), Origin: BASE } };
}

export function stateFrom(res: Response): string {
  return /__Host-od_state=([0-9a-f]{64});/.exec(res.headers.get('Set-Cookie') ?? '')?.[1] ?? '';
}

/** Applies every migrations/*.sql in name order, one statement at a time. */
async function applyMigrations(mf: Miniflare): Promise<void> {
  const db = await mf.getD1Database('DB');
  const files = (await readdir(join(SERVICE_DIR, 'migrations'))).filter((f) => f.endsWith('.sql')).sort();
  const sql = (await Promise.all(files.map((f) => readFile(join(SERVICE_DIR, 'migrations', f), 'utf8')))).join('\n');
  const statements = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(/;\s*\n/)
    .map((s) => s.replace(/--[^\n]*/g, '').trim())
    .filter((s) => s.length > 0);
  for (const statement of statements) await db.prepare(statement).run();
}

/** `vars` are extra text bindings, for example `SIGNUP_MODE`. */
export async function startAccountWorker(vars: Readonly<Record<string, string>> = {}): Promise<AccountWorker> {
  const dir = await mkdtemp(join(tmpdir(), 'overdeck-account-mf-'));
  try {
    const wrangler = join(SERVICE_DIR, 'node_modules/wrangler/bin/wrangler.js');
    await execFileAsync(wrangler, ['deploy', '--dry-run', '--outdir', dir], {
      cwd: SERVICE_DIR,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
      maxBuffer: 16 * 1024 * 1024,
    });
    // miniflare 5.x (the alpha wrangler 4.146 pins) takes `workers[].config` in the new Workers config shape
    // (manifest of module contents + env bindings) and `workers[].dev` for local-only knobs; the 3.x
    // single-worker shorthand (scriptPath, d1Databases, bindings, ...) is gone.
    const bundle = await readFile(join(dir, 'index.js'), 'utf8');
    const { Miniflare } = serviceRequire('miniflare') as MiniflareModule;
    const unexpectedOutbound: string[] = [];
    const mf = new Miniflare({
      workers: [
        {
          config: {
            name: 'overdeck-account',
            compatibilityDate: '2026-09-01',
            manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents: bundle } } },
            env: {
              DB: { type: 'd1', name: 'overdeck-account' },
              PUBLIC_BASE_URL: { type: 'text', value: BASE },
              GITHUB_CLIENT_ID: { type: 'text', value: 'test-id' },
              GITHUB_CLIENT_SECRET: { type: 'text', value: 'test-secret' },
              OWNER_GITHUB_ID: { type: 'text', value: String(OWNER_ID) },
              ...Object.fromEntries(Object.entries(vars).map(([name, value]) => [name, { type: 'text' as const, value }])),
            },
          },
          dev: {
            // Keep the CF-Connecting-IP header the tests send; production Cloudflare sets it itself.
            stripCfConnectingIp: false,
            outboundService: {
              type: 'fetcher',
              handler: async (request: Request) => {
                const url = new URL(request.url);
                if (url.href === 'https://github.com/login/oauth/access_token' && request.method === 'POST') {
                  return new Response(JSON.stringify({ access_token: STUB_TOKEN, token_type: 'bearer' }), { headers: { 'Content-Type': 'application/json' } });
                }
                if (url.href === 'https://api.github.com/user') {
                  if (request.headers.get('Authorization') !== `Bearer ${STUB_TOKEN}`) return new Response('{}', { status: 401 });
                  return new Response(JSON.stringify(worker.identity), { headers: { 'Content-Type': 'application/json' } });
                }
                unexpectedOutbound.push(`${request.method} ${url.href}`);
                return new Response('unexpected outbound request', { status: 599 });
              },
            },
          },
        },
      ],
    });
    const req: AccountWorker['req'] = (path, init = {}) => {
      const headers = new Headers(init.headers);
      headers.set('CF-Connecting-IP', init.ip ?? '192.0.2.1');
      const { ip: _ip, ...rest } = init;
      return mf.dispatchFetch(`${BASE}${path}`, { ...rest, headers, redirect: 'manual' });
    };
    const worker: AccountWorker = {
      mf,
      identity: { id: OWNER_ID, login: 'owner' },
      unexpectedOutbound,
      req,
      githubCallback: (state, ip) => req(`/auth/github/callback?code=gh-code&state=${state}`, { headers: { Cookie: `__Host-od_state=${state}` }, ip }),
      pkceStart(ip, client = LOCAL_CLIENT) {
        const q = new URLSearchParams({
          redirect_uri: client.redirectUri,
          state: 'client-state',
          code_challenge: CHALLENGE,
          code_challenge_method: 'S256',
          platform: client.platform,
          environment_id: ENV_ID,
        });
        return req(`/auth/start?${q.toString()}`, { ip });
      },
      async pkceSignIn(ip, client) {
        const cb = await worker.githubCallback(stateFrom(await worker.pkceStart(ip, client)), ip);
        if (cb.status === 302) return new URL(cb.headers.get('Location') ?? '');
        const token = /name="confirm_token" value="([0-9a-f]{64})"/.exec(await cb.text())?.[1] ?? '';
        const done = await req('/auth/confirm', { ...browserForm({ confirm_token: token }), ip });
        return new URL((/content="0; url=([^"]+)"/.exec(await done.text())?.[1] ?? '').replace(/&amp;/g, '&'));
      },
      async dispose() {
        try {
          await mf.dispose();
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    };
    await mf.ready;
    await applyMigrations(mf);
    return worker;
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
}
