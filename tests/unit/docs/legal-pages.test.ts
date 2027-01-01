/**
 * PAN-7694: docs/legal/privacy.md and docs/legal/terms.md say what the hosted services do. These cases
 * fail when a table, a time limit or a proof changes without the text.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  APPROVAL_TTL_MS,
  INBOX_HOLD_MS,
  INTEGRATION_ALLOWLIST_MAX,
  INTEGRATION_HOLD_MS,
} from '../../../packages/contracts/src/connect.ts';
import { MANAGED_BOT_APP_KINDS, type ManagedBotAppKind } from '../../../packages/contracts/src/managed-bot-apps.ts';
import { MANAGED_BOT_MESSENGER_PROVIDERS, type ManagedBotMessengerProvider } from '../../../packages/contracts/src/managed-bot-messengers.ts';
import { AUTOMATIC_SECONDS } from '../../../packages/contracts/src/to-approve.ts';
import { DRAFT_LINE, checkLegal, parseLegal, renderLegal } from '../../../scripts/render-legal.mjs';
import { KEPT_AFTER_END_MS } from '../../../src/dashboard/server/services/approval-gate.ts';
import { EARLIER_MAX } from '../../../src/dashboard/server/services/chat-ties.ts';
import { ACCOUNT_SESSION_TTL_MS } from '../../../services/account/src/account-page/session.ts';
import { DEVICE_GRANT_TTL_MS } from '../../../services/account/src/device-flow.ts';
import { RETENTION } from '../../../services/account/src/maintenance.ts';
import { GATEWAY_CODE_TTL_MS } from '../../../services/account/src/mcp-gateway.ts';
import { AUTH_CODE_TTL_MS } from '../../../services/account/src/pkce.ts';
import { LIMITS } from '../../../services/account/src/rate-limit.ts';
import { SCHEMA } from '../../../services/connect/src/directory-store.ts';
import { INBOX_SCHEMA } from '../../../services/connect/src/inbox.ts';
import { INTEGRATION_SCHEMA, INTEGRATION_STATE_TTL_MS } from '../../../services/connect/src/integrations/account-store.ts';
import { GOOGLE_CHAT_ROUTE_SCHEMA, GOOGLE_CHAT_SCHEMA } from '../../../services/connect/src/integrations/google-chat-install.ts';
import { SHARED_FILE_KEPT_MS, SHARED_FILE_SCHEMA } from '../../../services/connect/src/integrations/google-chat-shared-file.ts';
import { INSTALL_SCHEMA } from '../../../services/connect/src/integrations/install-base.ts';
import { JIRA_META_SCHEMA } from '../../../services/connect/src/integrations/jira-install.ts';
import { RECONNECT_TTL_MS, SLACK_THREAD_TTL_MS } from '../../../services/connect/src/integrations/install-expiry.ts';
import { SLACK_THREADS_MAX, SLACK_THREADS_SCHEMA } from '../../../services/connect/src/integrations/slack-install.ts';
import { TURN_MINT_WINDOW_MS } from '../../../services/connect/src/turn-mints.ts';
import { FLOW_TTL_MS } from '../../../services/mcp-relay/src/gateway/flows.ts';
import { HOST_RECONNECT_WINDOW_MS } from '../../../services/share/src/room-state.ts';
import { ENV_MAX_AGE_S, SESSION_MAX_AGE_S } from '../../../services/share/src/web-auth.ts';
import { VAULT_SCHEMA } from '../../../services/vault/src/schema.ts';

const root = join(__dirname, '../../..');
const read = (path: string): string => readFileSync(join(root, path), 'utf8');
const privacy = read('docs/legal/privacy.md');
const terms = read('docs/legal/terms.md');
const evidence = read('docs/legal/EVIDENCE.md');

const cells = (line: string): string[] => line.split('|').slice(1, -1).map((cell) => cell.trim());
const proofRows = evidence.split('\n').filter((line) => /^\| [PT]\d+ \|/.test(line)).map(cells);
const tableRows = new Map(evidence.split('\n').filter((line) => /^\| `\w+` \|/.test(line)).map(cells).map(([name, , blocks]) => [name!.slice(1, -1), blocks!]));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

afterEach(() => vi.unstubAllGlobals());

describe('docs/legal', () => {
  it('every block has one id and every id has one proof row', () => {
    const blocks = [...parseLegal(privacy), ...parseLegal(terms)].filter((block) => block.kind !== 'heading' && block.text !== DRAFT_LINE);
    expect(blocks.filter((block) => block.id === null).map((block) => block.text), 'blocks without an id').toEqual([]);
    const ids = blocks.map((block) => block.id!);
    const rows = proofRows.map(([id]) => id!);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i), 'ids used twice').toEqual([]);
    expect(rows.filter((id, i) => rows.indexOf(id) !== i), 'proof rows used twice').toEqual([]);
    expect(ids.filter((id) => !rows.includes(id)), 'ids without a proof row').toEqual([]);
    expect(rows.filter((id) => !ids.includes(id)), 'proof rows without a block').toEqual([]);
    expect(proofRows.filter(([, kind, where, removal]) => !['code', 'provider', 'operator'].includes(kind!) || !where || !removal).map(([id]) => id), 'incomplete proof rows').toEqual([]);
  });

  it('every file named in the proof table exists', () => {
    const missing: string[] = [];
    for (const row of [...proofRows, ...evidence.split('\n').filter((line) => /^\| `\w+` \|/.test(line)).map(cells)]) {
      for (const [, path] of row.slice(1).join(' ').matchAll(/`([\w.-]+(?:\/[\w.-]+)+\/?)`/g)) {
        if (!existsSync(join(root, path!))) missing.push(`${row[0]}: ${path}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('every change since the last release has an answer', () => {
    const section = evidence.split('\n## What changed since ')[1]?.split('\n## ')[0] ?? '';
    const rows = section.split('\n').filter((line) => line.startsWith('| ')).slice(2).map(cells);
    expect(rows.length).toBeGreaterThan(0);
    const known = new Set(parseLegal(privacy).map((block) => block.id));
    const wrong = rows.flatMap(([change, answer, blocks, proof]) => {
      const paths = [...(proof ?? '').matchAll(/`([\w.-]+(?:\/[\w.-]+)+\/?)`/g)].map(([, path]) => path!);
      return [
        ...(/^(yes|no)\b/.test(answer ?? '') ? [] : [`${change}: neither yes nor no`]),
        ...[...(blocks ?? '').matchAll(/\bP\d+\b/g)].filter(([id]) => !known.has(id)).map(([id]) => `${change}: unknown block ${id}`),
        ...(paths.length > 0 ? [] : [`${change}: no proof path`]),
        ...paths.filter((path) => !existsSync(join(root, path))).map((path) => `${change}: ${path} does not exist`),
      ];
    });
    expect(wrong).toEqual([]);
  });

  it('every stored table has a proof row', () => {
    const migrations = readdirSync(join(root, 'services/account/migrations')).filter((name) => name.endsWith('.sql')).map((name) => read(`services/account/migrations/${name}`));
    const sql = [...migrations, ...SCHEMA, ...INBOX_SCHEMA, ...INTEGRATION_SCHEMA, ...INSTALL_SCHEMA, SLACK_THREADS_SCHEMA, JIRA_META_SCHEMA, ...GOOGLE_CHAT_SCHEMA, GOOGLE_CHAT_ROUTE_SCHEMA, ...SHARED_FILE_SCHEMA, ...VAULT_SCHEMA].join('\n');
    const tables = [...new Set([...sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)/g)].map((m) => m[1]!))].filter((name) => !name.endsWith('_new'));
    expect(tables.length).toBeGreaterThan(40);
    expect(tables.filter((name) => !tableRows.has(name)), 'tables without a row in docs/legal/EVIDENCE.md').toEqual([]);
    const known = new Set(proofRows.map(([id]) => id));
    const unknown = [...tableRows].flatMap(([name, blocks]) => [...blocks.matchAll(/\b[PT]\d+\b/g)].filter(([id]) => !known.has(id)).map(([id]) => `${name}: ${id}`));
    expect(unknown, 'table rows that name an unknown block').toEqual([]);
  });

  it('the time limits in the text equal the constants', () => {
    const minutes = (ms: number): string => `${ms / MINUTE} minutes`;
    const hours = (ms: number): string => `${ms / HOUR} hours`;
    const days = (ms: number): string => `${ms / DAY} days`;
    const longestWindow = Math.max(...Object.values(LIMITS).map((limit) => limit.windowMs));
    const phrases: Record<string, string> = {
      'RETENTION.revokedDevicesMs': `A device that you removed: ${days(RETENTION.revokedDevicesMs)} after its removal.`,
      'RETENTION.pendingAttemptsMs': `A refused sign-in: ${days(RETENTION.pendingAttemptsMs)} after the last attempt.`,
      DEVICE_GRANT_TTL_MS: `The sign-in of a new device: valid for ${minutes(DEVICE_GRANT_TTL_MS)}`,
      'RETENTION.deviceGrantsAfterExpiryMs': `it is deleted ${RETENTION.deviceGrantsAfterExpiryMs / HOUR} to ${RETENTION.deviceGrantsAfterExpiryMs / HOUR + 1} hours after it expired`,
      AUTH_CODE_TTL_MS: `valid for ${minutes(AUTH_CODE_TTL_MS)} to ${hours(ACCOUNT_SESSION_TTL_MS)}`,
      ACCOUNT_SESSION_TTL_MS: `The one of the account page works for ${hours(ACCOUNT_SESSION_TTL_MS)}.`,
      LIMITS: `at the latest about ${longestWindow / HOUR + 1} hours after the counting began`, // the cleanup runs hourly
      TURN_MINT_WINDOW_MS: `at the next such request after ${minutes(TURN_MINT_WINDOW_MS)}`,
      ENV_MAX_AGE_S: `which stays for ${days(ENV_MAX_AGE_S * 1000)}.`,
      'RETENTION.checkoutsAfterExpiryMs': `A checkout that was not paid: ${days(RETENTION.checkoutsAfterExpiryMs)} after it expired.`,
      'RETENTION.billingEventsMs': `The ids of messages from Creem: ${days(RETENTION.billingEventsMs)}.`,
      'RETENTION.completedDeletionJobsMs': `a record that the account was deleted, for ${days(RETENTION.completedDeletionJobsMs)};`,
      GATEWAY_CODE_TTL_MS: `The code works for ${minutes(GATEWAY_CODE_TTL_MS)}`,
      FLOW_TTL_MS: `about ${minutes(FLOW_TTL_MS)} after an unfinished sign-in began`,
      APPROVAL_TTL_MS: `Requests to link two machines are valid for ${minutes(APPROVAL_TTL_MS)}`,
      INBOX_HOLD_MS: `Webhook events for a machine that is offline are deleted after ${hours(INBOX_HOLD_MS)} at the latest.`,
      'INTEGRATION_HOLD_MS (Linear)': `A waiting request is deleted after ${hours(INTEGRATION_HOLD_MS)} at the latest.`,
      'INTEGRATION_HOLD_MS (Slack)': `A waiting message is deleted after ${hours(INTEGRATION_HOLD_MS)} at the latest.`,
      'RECONNECT_TTL_MS (Linear)': `When Linear refuses our access, the connection needs a new sign-in. If nobody signs in again, we delete the record after ${days(RECONNECT_TTL_MS)}.`,
      'RECONNECT_TTL_MS (Linear, removed there)': `If Linear had already refused our access, the record goes after the ${days(RECONNECT_TTL_MS)} above.`,
      'RECONNECT_TTL_MS (Slack)': `When Slack refuses our access, the connection needs a new sign-in. If nobody signs in again, we delete the record after ${days(RECONNECT_TTL_MS)}.`,
      'RECONNECT_TTL_MS (Jira)': `When Atlassian refuses to renew the sign-in and nobody signs in again, we delete the record after ${days(RECONNECT_TTL_MS)}.`,
      INTEGRATION_STATE_TTL_MS: `did not finish is valid for ${minutes(INTEGRATION_STATE_TTL_MS)}`,
      INTEGRATION_ALLOWLIST_MAX: `(at most ${INTEGRATION_ALLOWLIST_MAX})`,
      SLACK_THREAD_TTL_MS: `A thread counts for ${days(SLACK_THREAD_TTL_MS)}`,
      SLACK_THREADS_MAX: `(at most ${SLACK_THREADS_MAX.toLocaleString('en-US')})`,
      SHARED_FILE_KEPT_MS: `The copy of a file that you send to a space is deleted after ${days(SHARED_FILE_KEPT_MS)}, or when you press Disconnect.`,
      HOST_RECONNECT_WINDOW_MS: `or ${minutes(HOST_RECONNECT_WINDOW_MS)} after the host is gone`,
      AUTOMATIC_SECONDS: `a countdown of ${AUTOMATIC_SECONDS.min} seconds to ${AUTOMATIC_SECONDS.max * 1000 / HOUR} hour`,
      EARLIER_MAX: `the last ${EARLIER_MAX} messages that a connected conversation answered`,
      'KEPT_AFTER_END_MS (waiting)': `where and when, for ${days(KEPT_AFTER_END_MS)}`,
      'KEPT_AFTER_END_MS (decided)': `keeps its words until ${days(KEPT_AFTER_END_MS)} after its end`,
      SESSION_MAX_AGE_S: `joining a shared session in the browser works for ${days(SESSION_MAX_AGE_S * 1000)}.`,
    };
    expect(RETENTION.billingUnresolvedMs, 'the text gives one time for both kinds of message ids').toBe(RETENTION.billingEventsMs);
    const wrong = Object.entries(phrases).filter(([, phrase]) => !privacy.includes(phrase)).map(([name, phrase]) => `${name}: ${phrase}`);
    expect(wrong, 'limits that docs/legal/privacy.md does not state').toEqual([]);
  });

  it('every chat app and app service of a bot is named', () => {
    // A new one has no name here, so this case fails until the policy says what it receives.
    const chatApps: Record<ManagedBotMessengerProvider, string> = { telegram: 'Telegram', discord: 'Discord', feishu: 'Feishu', lark: 'Lark', imessage: 'Messages app' };
    const appServices: Record<ManagedBotAppKind, string> = { google: 'Google account', composio: 'Composio', host: 'tool server' };
    const names = [...MANAGED_BOT_MESSENGER_PROVIDERS.map((id) => chatApps[id]), ...MANAGED_BOT_APP_KINDS.map((id) => appServices[id])];
    expect(names.filter((name) => !privacy.includes(name)), 'not named in docs/legal/privacy.md').toEqual([]);
  });

  it('no placeholder or draft line is left', () => {
    for (const [name, text] of Object.entries({ privacy, terms })) {
      expect(text, name).not.toContain(DRAFT_LINE);
      expect(text, name).not.toMatch(/\{\{|\}\}/);
      expect(() => renderLegal(text), name).not.toThrow();
    }
  });

  it('terms has at most 40 blocks', () => {
    expect(parseLegal(terms).filter((block) => block.kind !== 'heading').length).toBeLessThanOrEqual(40);
  });
});

describe('scripts/render-legal.mjs', () => {
  it('renders headings, paragraphs, lists, links and bold, without the title and the ids', () => {
    const markdown = '# Title\n\n## A & B\n\n**Bold.** See [the page](https://overdeck.ai/x). <!-- P1 -->\n\n- one <!-- P2 -->\n- <two> <!-- P3 -->\n';
    expect(renderLegal(markdown)).toBe(
      '<h2>A &amp; B</h2>\n<p><strong>Bold.</strong> See <a href="https://overdeck.ai/x">the page</a>.</p>\n<ul>\n<li>one</li>\n<li>&lt;two&gt;</li>\n</ul>\n',
    );
  });

  it('the renderer refuses a placeholder, a dash and unknown Markdown', () => {
    expect(() => renderLegal('Contact: {{CONTACT}} <!-- P1 -->')).toThrow(/not ready to publish/);
    expect(() => renderLegal(DRAFT_LINE)).toThrow(/not ready to publish/);
    expect(renderLegal(`${DRAFT_LINE}\n\nContact: {{CONTACT}} <!-- P1 -->`, { draft: true })).toContain('{{CONTACT}}');
    expect(() => renderLegal('one \u2014 two', { draft: true })).toThrow(/dash/);
    expect(() => renderLegal('one \u2013 two', { draft: true })).toThrow(/dash/);
    for (const text of ['### Deep', '1. first', '> quote', '| a | b |', 'some `code`', 'an *emphasis*', '[x](http://insecure.example)', 'two\nlines', '```']) {
      expect(() => renderLegal(text), text).toThrow(/line \d+/);
    }
  });

  it('the check reports the first missing block', async () => {
    const markdown = '## One\n\nFirst. <!-- P1 -->\n\nSecond. <!-- P2 -->\n\nThird. <!-- P3 -->\n';
    const serve = (body: string, status = 200) => vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status })));
    serve(`<html><main>\n  ${renderLegal(markdown).replace(/\n/g, '\n    ')}</main></html>`);
    expect(await checkLegal('https://site.example/', markdown)).toBeNull();
    serve('<h2>One</h2><p>First.</p>');
    expect(await checkLegal('https://site.example/', markdown)).toBe('missing on https://site.example/: <p>Second.</p>');
    serve('<h2>One</h2><p>First.</p><p>Extra.</p><p>Second.</p><p>Third.</p>');
    expect(await checkLegal('https://site.example/', markdown)).toMatch(/other text between the blocks/);
    const whole = renderLegal(markdown).replace(/\n/g, '');
    serve(`<main><h1>Title</h1><div class="body">${whole}</div></main>`);
    expect(await checkLegal('https://site.example/', markdown)).toBeNull();
    for (const inner of [`${whole}<p>Old promise.</p>`, `<p>Old promise.</p>${whole}`]) {
      serve(`<main><div class="body">${inner}</div></main>`);
      expect(await checkLegal('https://site.example/', markdown)).toBe('https://site.example/ has other text before or after the legal text');
    }
    serve('gone', 404);
    expect(await checkLegal('https://site.example/', markdown)).toBe('https://site.example/ answered 404');
  });
});
