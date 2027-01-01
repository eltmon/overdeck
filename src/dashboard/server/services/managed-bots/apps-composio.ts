/**
 * PAN-8197: Composio as the door to an app of a managed bot. See docs/managed-bots/apps.md.
 *
 * - The operator gives Overdeck the key of their own Composio project. Each connection of each bot is a user of its own there, named by a
 *   random id, and every call names exactly one connected account. So no bot reaches the account of another one.
 * - Only the tools of the one toolkit are offered. The tools of Composio itself, which run other tools, commands and requests, are
 *   never offered, and the raw relay of Composio (`/tools/execute/proxy`) is never called.
 * - A tool can change something unless Composio marks it `readOnlyHint`, and then it asks each time.
 * - An event counts only with the signature of the one webhook that Overdeck made, and for the connection whose trigger it names.
 *
 * Built from the API reference (v3.1) and tested against a stand-in. No live project was used.
 */
import { createHash } from 'node:crypto';

import { MANAGED_BOT_COMPOSIO_HOST, type ManagedBotOperationOffer } from '@overdeck/contracts';

import { isOpenEndedTool } from '../../../../lib/mcp/open-ended-tools.js';
import type { RemoteToolList, RemoteToolResult } from '../../../../lib/mcp/remote-tools.js';
import { redactSensitiveText } from '../../../../lib/secret-redaction.js';
import { messengerRequest } from './messengers-http.js';
import { MessengerError } from './messengers-door.js';

const BASE = `https://${MANAGED_BOT_COMPOSIO_HOST}/api/v3.1`;
const LIMIT_MS = 30_000;
const MAX_TOOLS = 300;
const PAGE = 100;
const DESCRIPTION_MAX = 4_000;
const SCHEMA_MAX = 20_000;
const RESULT_MAX = 40_000;

/** `signed-out`: the key of the project was refused. `missing`: there is no such thing there. */
export class ComposioError extends Error {
  override readonly name = 'ComposioError';
  constructor(readonly code: 'signed-out' | 'missing' | 'refused' | 'busy' | 'unreachable' | 'unsure') {
    super(`composio: ${code}`);
  }
}

/** One word of small letters, as Composio writes its toolkits. Its own ones are not for a bot. */
export const isComposioToolkit = (slug: string): boolean => /^[a-z][a-z0-9_-]{1,59}$/.test(slug) && !/^(?:composio|codeinterpreter|code_interpreter)/.test(slug);

interface ToolItem {
  slug?: unknown; description?: unknown; input_parameters?: unknown; tags?: unknown; version?: unknown; is_deprecated?: unknown; toolkit?: { slug?: unknown };
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export interface ComposioAccount {
  readonly id: string;
  readonly toolkit: string;
  readonly isActive: boolean;
}

/** One event that the operator named: `GITHUB_COMMIT_EVENT owner=acme repo=site`. */
export interface ComposioEvent {
  readonly name: string;
  readonly settings: Readonly<Record<string, string>>;
}
const EVENT_LINE = /^[A-Z][A-Z0-9_]{2,127}(?:\s+[A-Za-z_][\w.-]{0,63}=(?:"[^"]*"|[^\s"]+))*$/;

/** Null when it is not written so. */
export function readComposioEvent(line: unknown): ComposioEvent | null {
  if (typeof line !== 'string' || line.length > 500 || !EVENT_LINE.test(line.trim())) return null;
  const settings = [...line.matchAll(/\s([\w.-]+)=(?:"([^"]*)"|([^\s"]+))/g)].map(([, name, quoted, bare]) => [name!, quoted ?? bare ?? ''] as const);
  return new Set(settings.map(([name]) => name)).size === settings.length ? { name: /^\S+/.exec(line.trim())![0], settings: Object.fromEntries(settings) } : null;
}
/** The one way in which Overdeck keeps it. */
export const composioEventLine = ({ name, settings }: ComposioEvent): string => [name, ...Object.entries(settings).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, value]) => `${key}=${/^[^\s"]+$/.test(value) ? value : `"${value}"`}`)].join(' ');

/** A setting in the type that Composio asks for; undefined when a line cannot hold it. */
function settingOf(value: string, type: unknown): string | number | boolean | undefined {
  switch (type) {
    case 'integer': return /^-?\d{1,15}$/.test(value) ? Number(value) : undefined;
    case 'number': return value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : undefined;
    case 'boolean': return value === 'true' ? true : value === 'false' ? false : undefined;
    case 'array': case 'object': return undefined;
    default: return value;
  }
}
const recordOf = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});

export class ComposioClient {
  constructor(private readonly apiKey: string, private readonly fetchFn: typeof fetch = fetch) {}

  private async request(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown, isWrite = method !== 'GET'): Promise<Record<string, unknown>> {
    let answer;
    try {
      answer = await messengerRequest(this.fetchFn, `${BASE}${path}`, {
        label: 'Composio', method, limitMs: LIMIT_MS, isWrite,
        headers: { 'x-api-key': this.apiKey, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new ComposioError(error instanceof MessengerError && error.code === 'unsure' ? 'unsure' : 'unreachable');
    }
    const { status } = answer;
    // For one tool, 403 is about that tool and not about the key.
    if (status === 401 || (status === 403 && !path.startsWith('/tools/execute/'))) throw new ComposioError('signed-out');
    if (status === 404 || status === 410) throw new ComposioError('missing');
    if (status === 429) throw new ComposioError('busy');
    if (status === 408 || status >= 500) throw new ComposioError(isWrite ? 'unsure' : 'unreachable');
    if (status >= 400) throw new ComposioError('refused');
    if (answer.bytes.length === 0) return {};
    try {
      return JSON.parse(answer.bytes.toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new ComposioError(isWrite ? 'unsure' : 'unreachable');
    }
  }

  /** Whether the key opens a project. Changes nothing. */
  async check(): Promise<void> {
    await this.request('GET', '/auth_configs?limit=1');
  }

  /**
   * The page on which the person signs in to the toolkit, and the connection it will make. Uses the sign-in that the project has for the
   * toolkit already, and otherwise the one that Composio manages.
   */
  async connect(toolkit: string, user: string): Promise<{ readonly account: string; readonly url: string }> {
    const known = list((await this.request('GET', `/auth_configs?${new URLSearchParams({ toolkit_slug: toolkit, limit: '20' })}`))['items']) as Array<{ id?: unknown; status?: unknown }>;
    let config = text(known.find(({ status }) => status === 'ENABLED')?.id);
    if (config === '') {
      const made = await this.request('POST', '/auth_configs', { toolkit: { slug: toolkit }, auth_config: { type: 'use_composio_managed_auth' } });
      config = text((made['auth_config'] as { id?: unknown } | undefined)?.id);
    }
    if (config === '') throw new ComposioError('refused');
    const link = await this.request('POST', '/connected_accounts/link', { auth_config_id: config, user_id: user });
    const [account, url] = [text(link['connected_account_id']), text(link['redirect_url'])];
    // The page is opened in the browser of the operator, so it has to be one of Composio.
    if (!/^ca_[\w-]{1,100}$/.test(account) || !URL.canParse(url) || new URL(url).protocol !== 'https:' || !/(?:^|\.)composio\.dev$/.test(new URL(url).hostname)) throw new ComposioError('refused');
    return { account, url };
  }

  /** The connection, when it belongs to this user. Composio is asked; nothing that the browser brings back counts. */
  async account(id: string, user: string): Promise<ComposioAccount | null> {
    const { items } = await this.request('GET', `/connected_accounts?${new URLSearchParams({ user_ids: user, connected_account_ids: id, limit: '10' })}`);
    const found = (list(items) as Array<{ id?: unknown; status?: unknown; is_disabled?: unknown; toolkit?: { slug?: unknown } }>).find((item) => item.id === id);
    return found ? { id, toolkit: text(found.toolkit?.slug), isActive: found.status === 'ACTIVE' && found.is_disabled !== true } : null;
  }

  async forget(id: string): Promise<void> {
    await this.request('DELETE', `/connected_accounts/${encodeURIComponent(id)}`).catch((error: unknown) => {
      if (!(error instanceof ComposioError && error.code === 'missing')) throw error;
    });
  }

  private async offers(toolkit: string, only?: string): Promise<Array<ManagedBotOperationOffer & { readonly version: string }>> {
    const found: Array<ManagedBotOperationOffer & { readonly version: string }> = [];
    let cursor: string | null = null;
    for (let page = 0; page * PAGE < MAX_TOOLS; page += 1) {
      const answer = await this.request('GET', `/tools?${new URLSearchParams({ toolkit_slug: toolkit, toolkit_versions: 'latest', limit: String(PAGE), ...(only === undefined ? {} : { tool_slugs: only }), ...(cursor === null ? {} : { cursor }) })}`);
      for (const item of list(answer['items']) as ToolItem[]) {
        const [name, description, version] = [text(item.slug), text(item.description), text(item.version)];
        const schema = JSON.stringify(item.input_parameters ?? {});
        // The list is asked for one toolkit. A tool of another one in it would be a way to another app.
        if (!/^[A-Z][A-Z0-9_]{1,127}$/.test(name) || text(item.toolkit?.slug).toLowerCase() !== toolkit || version === '' || schema.length > SCHEMA_MAX || item.is_deprecated === true || isOpenEndedTool(name)) continue;
        const readOnly = list(item.tags).includes('readOnlyHint') && !list(item.tags).includes('destructiveHint');
        found.push({
          name, readOnly, version, description: redactSensitiveText(description.slice(0, DESCRIPTION_MAX)), inputSchema: JSON.parse(schema) as Record<string, unknown>,
          definition: createHash('sha256').update(JSON.stringify([name, description, schema, readOnly, version])).digest('hex'),
        });
      }
      cursor = text(answer['next_cursor']) || null;
      if (cursor === null) break;
    }
    return found.slice(0, MAX_TOOLS);
  }

  async tools(toolkit: string): Promise<RemoteToolList> {
    try {
      return { kind: 'tools', tools: (await this.offers(toolkit)).map(({ version: _version, ...offer }) => offer) };
    } catch (error) {
      if (!(error instanceof ComposioError)) throw error;
      return { kind: error.code === 'signed-out' ? 'signed-out' : 'unreachable' };
    }
  }

  /** Calls the tool in the version that was allowed, when Composio still describes it so. */
  async execute(toolkit: string, account: string, user: string, name: string, definition: string, args: Readonly<Record<string, unknown>>): Promise<RemoteToolResult> {
    try {
      const offer = (await this.offers(toolkit, name)).find((tool) => tool.name === name);
      if (offer?.definition !== definition) return { kind: 'changed' };
      const answer = await this.request('POST', `/tools/execute/${encodeURIComponent(name)}`, { connected_account_id: account, user_id: user, version: offer.version, arguments: args });
      const isError = answer['successful'] !== true;
      const said = redactSensitiveText((isError ? text(answer['error']) || 'It did not say why.' : JSON.stringify(answer['data'] ?? {}, null, 2)).replaceAll(this.apiKey, '[removed]'));
      return { kind: 'done', isError, text: said.length > RESULT_MAX ? `${said.slice(0, RESULT_MAX)}\n(The rest is not shown.)` : said };
    } catch (error) {
      if (!(error instanceof ComposioError)) throw error;
      switch (error.code) {
        case 'signed-out': return { kind: 'signed-out' };
        case 'unsure': return { kind: 'unknown' };
        case 'unreachable': case 'busy': return { kind: 'unreachable' };
        case 'missing': case 'refused': return { kind: 'done', isError: true, text: 'Composio refused the call.' };
      }
    }
  }

  /** Composio has one webhook for a project. Answers its signing secret. */
  async subscribe(url: string): Promise<{ readonly id: string; readonly secret: string }> {
    const known = list((await this.request('GET', '/webhook_subscriptions'))['items']) as Array<{ id?: unknown }>;
    // Somebody set it up for another program, and a change here would take its events away.
    if (known.length > 0) throw new ComposioError('refused');
    const made = await this.request('POST', '/webhook_subscriptions', { webhook_url: url, enabled_events: ['composio.trigger.message'], version: 'V3' });
    const [id, secret] = [text(made['id']), text(made['secret'])];
    if (id === '' || secret === '') throw new ComposioError('unsure');
    return { id, secret };
  }

  async unsubscribe(id: string): Promise<void> {
    await this.request('DELETE', `/webhook_subscriptions/${encodeURIComponent(id)}`);
  }

  /** What the trigger of this event is made with, or why it cannot be made, in words for the operator. */
  async eventSettings(toolkit: string, { name, settings }: ComposioEvent): Promise<{ readonly settings: Readonly<Record<string, unknown>> } | { readonly problem: string }> {
    const { toolkit: owner, config } = await this.request('GET', `/triggers_types/${encodeURIComponent(name)}?toolkit_versions=latest`);
    if (text(recordOf(owner)['slug']).toLowerCase() !== toolkit) return { problem: `${name} is not an event of ${toolkit}.` };
    const { properties, required } = recordOf(config);
    const known = recordOf(properties);
    const typeOf = (key: string): Record<string, unknown> => (Object.hasOwn(known, key) ? recordOf(known[key]) : {});
    const needed = list(required).filter((key): key is string => typeof key === 'string');
    const unknown = Object.keys(settings).filter((key) => !Object.hasOwn(known, key) && !needed.includes(key));
    if (unknown.length > 0) return { problem: `${name} has no setting ${unknown.join(', ')}.` };
    const values = new Map<string, unknown>();
    for (const [key, value] of Object.entries(settings)) {
      const { type } = typeOf(key);
      const read = settingOf(value, type);
      if (read === undefined) return { problem: type === 'array' || type === 'object' ? `${name} takes a list or a structure as ${key}, and that cannot be written here.` : `The setting ${key} of ${name} has to be ${type === 'boolean' ? 'true or false' : 'a number'}.` };
      values.set(key, read);
    }
    for (const key of needed) if (!values.has(key) && typeOf(key)['default'] !== undefined) values.set(key, typeOf(key)['default']);
    const missing = needed.filter((key) => !values.has(key));
    return missing.length > 0
      ? { problem: `${name} needs ${missing.length === 1 ? 'the setting' : 'the settings'} ${missing.join(', ')}. Write ${missing.length === 1 ? 'it' : 'them'} behind the name: ${[composioEventLine({ name, settings }), ...missing.map((key) => `${key}=…`)].join(' ')}` }
      : { settings: Object.fromEntries(values) };
  }

  async addTrigger(event: string, account: string, user: string, settings: Readonly<Record<string, unknown>>): Promise<string> {
    const made = await this.request('POST', `/trigger_instances/${encodeURIComponent(event)}/upsert`, { connected_account_id: account, user_id: user, trigger_config: settings });
    const id = text(made['trigger_id']);
    if (id === '') throw new ComposioError('unsure');
    return id;
  }

  async removeTrigger(id: string): Promise<void> {
    await this.request('DELETE', `/trigger_instances/manage/${encodeURIComponent(id)}`).catch((error: unknown) => {
      if (!(error instanceof ComposioError && (error.code === 'missing' || error.code === 'refused'))) throw error;
    });
  }
}
