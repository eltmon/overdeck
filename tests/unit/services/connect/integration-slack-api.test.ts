import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlackConfig } from '../../../../services/connect/src/env.ts';
import type { SlackApiContext } from '../../../../services/connect/src/integrations/slack-api.ts';
import {
  escapeSlack,
  exchangeSlackCode,
  isDeadToken,
  postSlackEphemeral,
  postSlackMessage,
  SLACK_API_BASE,
  SLACK_AUTHORIZE_URL,
  SLACK_BOT_EVENTS,
  SLACK_BOT_SCOPES,
  SLACK_PATHS,
  SlackApiError,
  slackTokenAlive,
  SlackUnavailable,
  slackUserName,
  uninstallSlackApp,
} from '../../../../services/connect/src/integrations/slack-api.ts';
import manifest from '../../../../services/connect/slack-app-manifest.json';

// Built at run time: GitHub push protection blocks a literal bot-token fixture.
const BOT_TOKEN = ['xoxb', 'test', '1'].join('-');
const CODE = 'oauth-code-value';

const CONFIG: SlackConfig = {
  clientId: 'slack-client-id-value',
  clientSecret: 'slack-client-secret-value',
  signingSecret: 'slack-signing-secret-value',
  tokenKeysRaw: 'k1:unused',
};

interface Sent {
  url: string;
  method: string;
  headers: Headers;
  body: string;
  signal: AbortSignal | null;
}

/** A stub fetch answering each request with the next response, recording what was sent. */
function stubFetch(...answers: Array<Response | Error>): { ctx: SlackApiContext; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    sent.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : '',
      signal: init?.signal ?? null,
    });
    const next = answers.shift();
    if (next === undefined) throw new Error('unexpected request');
    if (next instanceof Error) throw next;
    return next;
  };
  return { ctx: { fetch: fetchStub as typeof fetch, config: CONFIG }, sent };
}

function jsonAnswer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const GRANT = {
  ok: true,
  access_token: BOT_TOKEN,
  token_type: 'bot',
  scope: SLACK_BOT_SCOPES.join(','),
  bot_user_id: 'UBOT',
  app_id: 'A1',
  team: { id: 'T1', name: 'Acme' },
  enterprise: null,
  is_enterprise_install: false,
  authed_user: { id: 'U1' },
};

const form = (sent: Sent | undefined): Record<string, string> => Object.fromEntries(new URLSearchParams(sent?.body ?? ''));

describe('slack-api (PAN-6141 WI-4)', () => {
  it('exports the authorize URL, the thirteen scopes, the seven events and the four routes', () => {
    expect(SLACK_AUTHORIZE_URL).toBe('https://slack.com/oauth/v2/authorize');
    expect(SLACK_BOT_SCOPES).toHaveLength(13);
    // PAN-7891: the pictures and files of a message. PAN-8250: the files of an answer that the owner allowed.
    expect(SLACK_BOT_SCOPES).toContain('files:read');
    expect(SLACK_BOT_SCOPES).toContain('files:write');
    expect(manifest.oauth_config.scopes.bot).toContain('files:write');
    expect(SLACK_BOT_SCOPES).not.toContain('chat:write.public');
    // PAN-8485: 👀 and 👍 on a person's message.
    expect(SLACK_BOT_SCOPES).toContain('reactions:write');
    expect(manifest.oauth_config.scopes.bot).toEqual([...SLACK_BOT_SCOPES]);
    expect(SLACK_BOT_EVENTS).toHaveLength(7);
    expect(Object.values(SLACK_PATHS)).toEqual(['/i/slack/install', '/i/slack/callback', '/i/slack/events', '/i/slack/interactivity']);
  });

  it('exchangeSlackCode posts the code form-encoded and returns the workspace grant', async () => {
    const { ctx, sent } = stubFetch(jsonAnswer(GRANT));
    expect(await exchangeSlackCode(ctx, CODE, 'https://connect.test/i/slack/callback')).toEqual({
      kind: 'workspace',
      accessToken: BOT_TOKEN,
      botUserId: 'UBOT',
      teamId: 'T1',
      teamName: 'Acme',
      installerId: 'U1',
    });
    expect(sent[0]?.url).toBe(`${SLACK_API_BASE}oauth.v2.access`);
    expect(sent[0]?.method).toBe('POST');
    expect(sent[0]?.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(sent[0]?.headers.get('authorization')).toBeNull();
    expect(form(sent[0])).toEqual({
      code: CODE,
      redirect_uri: 'https://connect.test/i/slack/callback',
      client_id: 'slack-client-id-value',
      client_secret: 'slack-client-secret-value',
    });
  });

  it('exchangeSlackCode answers organization for an org-wide grant', async () => {
    for (const answer of [{ ...GRANT, team: null }, { ...GRANT, is_enterprise_install: true }]) {
      const { ctx } = stubFetch(jsonAnswer(answer));
      expect(await exchangeSlackCode(ctx, CODE, 'https://r')).toEqual({ kind: 'organization' });
    }
  });

  it('exchangeSlackCode throws SlackApiError with the code on ok false, and SlackUnavailable on an incomplete grant', async () => {
    const refused = stubFetch(jsonAnswer({ ok: false, error: 'invalid_code' }));
    const err = await exchangeSlackCode(refused.ctx, CODE, 'https://r').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SlackApiError);
    expect((err as SlackApiError).code).toBe('invalid_code');

    const odd = stubFetch(jsonAnswer({ ok: false, error: 'Not A Code <script>' }));
    expect(((await exchangeSlackCode(odd.ctx, CODE, 'https://r').catch((e: unknown) => e)) as SlackApiError).code).toBe('unknown');

    for (const missing of ['access_token', 'bot_user_id', 'authed_user', 'team']) {
      const { ctx } = stubFetch(jsonAnswer({ ...GRANT, [missing]: undefined }));
      await expect(exchangeSlackCode(ctx, CODE, 'https://r')).rejects.toBeInstanceOf(SlackUnavailable);
    }
    const noTeamId = stubFetch(jsonAnswer({ ...GRANT, team: { name: 'Acme' } }));
    await expect(exchangeSlackCode(noTeamId.ctx, CODE, 'https://r')).rejects.toBeInstanceOf(SlackUnavailable);
  });

  it('maps a non-200 status, a network error and a non-JSON body to SlackUnavailable', async () => {
    for (const answer of [jsonAnswer({ ok: true }, 500), jsonAnswer({ ok: true }, 429), new Error('offline'), new Response('<html>', { status: 200 })]) {
      const { ctx } = stubFetch(answer);
      await expect(postSlackMessage(ctx, BOT_TOKEN, { channel: 'C1', threadTs: null, text: 'hi' })).rejects.toBeInstanceOf(SlackUnavailable);
    }
  });

  it('slackUserName reads display_name, then real_name, then name, and answers null on any failure', async () => {
    const full = stubFetch(jsonAnswer({ ok: true, user: { name: 'ada', real_name: 'Ada L', profile: { display_name: 'Ada' } } }));
    expect(await slackUserName(full.ctx, BOT_TOKEN, 'U1')).toBe('Ada');
    expect(full.sent[0]?.url).toBe(`${SLACK_API_BASE}users.info`);
    expect(full.sent[0]?.headers.get('authorization')).toBe(`Bearer ${BOT_TOKEN}`);
    expect(form(full.sent[0])).toEqual({ user: 'U1' });

    const real = stubFetch(jsonAnswer({ ok: true, user: { name: 'ada', real_name: 'Ada L', profile: { display_name: ' ' } } }));
    expect(await slackUserName(real.ctx, BOT_TOKEN, 'U1')).toBe('Ada L');
    const handle = stubFetch(jsonAnswer({ ok: true, user: { name: 'ada' } }));
    expect(await slackUserName(handle.ctx, BOT_TOKEN, 'U1')).toBe('ada');

    for (const answer of [jsonAnswer({ ok: false, error: 'user_not_found' }), jsonAnswer({ ok: true, user: {} }), new Error('offline')]) {
      const { ctx } = stubFetch(answer);
      expect(await slackUserName(ctx, BOT_TOKEN, 'U1')).toBeNull();
    }
  });

  it('postSlackMessage sends JSON with the bearer token, no unfurls and thread_ts only for a thread', async () => {
    const { ctx, sent } = stubFetch(jsonAnswer({ ok: true }), jsonAnswer({ ok: true }));
    await postSlackMessage(ctx, BOT_TOKEN, { channel: 'C1', threadTs: '1700000000.000100', text: 'Starting on Studio.' });
    await postSlackMessage(ctx, BOT_TOKEN, { channel: 'D1', threadTs: null, text: 'hi' });
    expect(sent[0]?.url).toBe(`${SLACK_API_BASE}chat.postMessage`);
    expect(sent[0]?.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(sent[0]?.headers.get('authorization')).toBe(`Bearer ${BOT_TOKEN}`);
    expect(JSON.parse(sent[0]?.body ?? '')).toEqual({
      channel: 'C1',
      thread_ts: '1700000000.000100',
      text: 'Starting on Studio.',
      unfurl_links: false,
      unfurl_media: false,
    });
    expect(JSON.parse(sent[1]?.body ?? '')).not.toHaveProperty('thread_ts');
  });

  it('postSlackEphemeral sends thread_ts only when threadTs is not null', async () => {
    const { ctx, sent } = stubFetch(jsonAnswer({ ok: true }), jsonAnswer({ ok: true }));
    await postSlackEphemeral(ctx, BOT_TOKEN, { channel: 'C1', user: 'U9', threadTs: null, text: 'no' });
    await postSlackEphemeral(ctx, BOT_TOKEN, { channel: 'C1', user: 'U9', threadTs: '1700000000.000100', text: 'no' });
    expect(sent[0]?.url).toBe(`${SLACK_API_BASE}chat.postEphemeral`);
    expect(JSON.parse(sent[0]?.body ?? '')).toEqual({ channel: 'C1', user: 'U9', text: 'no', unfurl_links: false, unfurl_media: false });
    expect(JSON.parse(sent[1]?.body ?? '')).toMatchObject({ channel: 'C1', user: 'U9', thread_ts: '1700000000.000100' });
  });

  it('slackTokenAlive is true for a live token, false for a dead one, and throws SlackUnavailable otherwise', async () => {
    const live = stubFetch(jsonAnswer({ ok: true, team_id: 'T1', user_id: 'UBOT' }));
    expect(await slackTokenAlive(live.ctx, BOT_TOKEN)).toBe(true);
    expect(live.sent[0]?.url).toBe(`${SLACK_API_BASE}auth.test`);
    expect(live.sent[0]?.headers.get('authorization')).toBe(`Bearer ${BOT_TOKEN}`);
    for (const code of ['invalid_auth', 'account_inactive', 'token_revoked', 'token_expired', 'not_authed']) {
      expect(isDeadToken(code)).toBe(true);
      const { ctx } = stubFetch(jsonAnswer({ ok: false, error: code }));
      expect(await slackTokenAlive(ctx, BOT_TOKEN)).toBe(false);
    }
    expect(isDeadToken('ratelimited')).toBe(false);
    for (const answer of [jsonAnswer({ ok: false, error: 'ratelimited' }), jsonAnswer({}, 503), new Error('offline')]) {
      const { ctx } = stubFetch(answer);
      await expect(slackTokenAlive(ctx, BOT_TOKEN)).rejects.toBeInstanceOf(SlackUnavailable);
    }
  });

  it('uninstallSlackApp posts the client credentials with the bearer token and never throws', async () => {
    const { ctx, sent } = stubFetch(jsonAnswer({ ok: true }));
    await uninstallSlackApp(ctx, BOT_TOKEN);
    expect(sent[0]?.url).toBe(`${SLACK_API_BASE}apps.uninstall`);
    expect(sent[0]?.headers.get('authorization')).toBe(`Bearer ${BOT_TOKEN}`);
    expect(form(sent[0])).toEqual({ client_id: 'slack-client-id-value', client_secret: 'slack-client-secret-value' });
    for (const answer of [jsonAnswer({ ok: false, error: 'invalid_auth' }), jsonAnswer({}, 500), new Error('offline')]) {
      await expect(uninstallSlackApp(stubFetch(answer).ctx, BOT_TOKEN)).resolves.toBeUndefined();
    }
  });

  it('escapeSlack turns & < > into entities so a label cannot mention or link', () => {
    expect(escapeSlack('<!channel>')).toBe('&lt;!channel&gt;');
    expect(escapeSlack('A & B <@U1> <https://x|y>')).toBe('A &amp; B &lt;@U1&gt; &lt;https://x|y&gt;');
    expect(escapeSlack('Studio')).toBe('Studio');
  });

  it('never puts the token, the code or the client secret in an error message', async () => {
    const errors: unknown[] = [];
    const answers = [
      jsonAnswer({ ok: false, error: 'invalid_code', detail: CODE }),
      jsonAnswer({ ok: true, access_token: BOT_TOKEN }),
      jsonAnswer({ echo: BOT_TOKEN }, 500),
      new Response(`not json ${BOT_TOKEN} ${CONFIG.clientSecret}`, { status: 200 }),
      new Error(`network ${BOT_TOKEN}`),
    ];
    for (const answer of answers) errors.push(await exchangeSlackCode(stubFetch(answer).ctx, CODE, 'https://r').catch((e: unknown) => e));
    errors.push(await postSlackMessage(stubFetch(jsonAnswer({ ok: false, error: 'channel_not_found' })).ctx, BOT_TOKEN, { channel: 'C1', threadTs: null, text: 'x' }).catch((e: unknown) => e));
    errors.push(await slackTokenAlive(stubFetch(jsonAnswer({ ok: false, error: 'ratelimited' })).ctx, BOT_TOKEN).catch((e: unknown) => e));
    expect(errors).toHaveLength(7);
    for (const err of errors) {
      expect(err).toBeInstanceOf(Error);
      for (const secret of [BOT_TOKEN, CODE, CONFIG.clientSecret]) expect((err as Error).message).not.toContain(secret);
    }
  });

  describe('timeout', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** A fetch that never answers on its own, rejecting only when its signal aborts. */
    function hangingFetch(): { ctx: SlackApiContext; signals: AbortSignal[] } {
      const signals: AbortSignal[] = [];
      const fetchStub = (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return;
          signals.push(signal);
          signal.addEventListener('abort', () => reject(signal.reason));
        });
      return { ctx: { fetch: fetchStub as typeof fetch, config: CONFIG }, signals };
    }

    it('aborts a request that never answers after 5 s and clears the timer', async () => {
      const { ctx, signals } = hangingFetch();
      const outcome = exchangeSlackCode(ctx, CODE, 'https://r').then(() => 'resolved', (err: unknown) => err);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(signals[0]?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const err = await outcome;
      expect(signals[0]?.aborted).toBe(true);
      expect(err).toBeInstanceOf(SlackUnavailable);
      expect((err as Error).message).toBe('Slack request timed out');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('clears the timer when the request answers', async () => {
      await postSlackMessage(stubFetch(jsonAnswer({ ok: true })).ctx, BOT_TOKEN, { channel: 'C1', threadTs: null, text: 'x' });
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

const BASE = 'https://connect.overdeck.ai';

/** Every way the app manifest differs from the code's scopes, events, URLs and disabled features. */
function manifestMismatches(m: unknown): string[] {
  const out: string[] = [];
  const get = (path: string): unknown => path.split('.').reduce<unknown>((v, k) => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>)[k] : undefined), m);
  const same = (a: unknown, b: readonly unknown[]): boolean => JSON.stringify(a) === JSON.stringify(b);
  if (!same(get('oauth_config.scopes.bot'), SLACK_BOT_SCOPES)) out.push('scopes');
  if (!same(get('settings.event_subscriptions.bot_events'), SLACK_BOT_EVENTS)) out.push('events');
  if (!same(get('oauth_config.redirect_urls'), [BASE + SLACK_PATHS.callback])) out.push('redirect');
  if (get('settings.event_subscriptions.request_url') !== BASE + SLACK_PATHS.events) out.push('events_url');
  if (get('settings.interactivity.request_url') !== BASE + SLACK_PATHS.interactivity) out.push('interactivity_url');
  if (get('settings.interactivity.is_enabled') !== true) out.push('interactivity_off');
  for (const flag of ['org_deploy_enabled', 'socket_mode_enabled', 'token_rotation_enabled']) {
    if (get(`settings.${flag}`) !== false) out.push(flag);
  }
  return out;
}

describe('slack-app-manifest.json (PAN-6141 D-19)', () => {
  it('matches the code: scopes, events, request URLs, redirect URL and disabled features', () => {
    expect(manifestMismatches(manifest)).toEqual([]);
    expect(manifest.display_information.name).toBe('Overdeck');
    expect(manifest.features.bot_user.display_name).toBe('Overdeck');
    expect(manifest.features.app_home).toMatchObject({ messages_tab_enabled: true, messages_tab_read_only_enabled: false });
  });

  it('fails when any checked field drifts from the code', () => {
    const drift = (change: (m: Record<string, any>) => void): string[] => {
      const copy = JSON.parse(JSON.stringify(manifest)) as Record<string, any>;
      change(copy);
      return manifestMismatches(copy);
    };
    expect(drift((m) => m['oauth_config'].scopes.bot.push('chat:write.public'))).toContain('scopes');
    expect(drift((m) => m['settings'].event_subscriptions.bot_events.pop())).toContain('events');
    expect(drift((m) => (m['settings'].event_subscriptions.request_url = `${BASE}/i/slack/event`))).toContain('events_url');
    expect(drift((m) => (m['settings'].interactivity.request_url = `${BASE}/i/slack/actions`))).toContain('interactivity_url');
    expect(drift((m) => (m['oauth_config'].redirect_urls = [`${BASE}/i/linear/callback`]))).toContain('redirect');
    expect(drift((m) => (m['settings'].org_deploy_enabled = true))).toContain('org_deploy_enabled');
    expect(drift((m) => (m['settings'].socket_mode_enabled = true))).toContain('socket_mode_enabled');
    expect(drift((m) => delete m['settings'].token_rotation_enabled)).toContain('token_rotation_enabled');
  });
});
