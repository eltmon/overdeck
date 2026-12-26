/**
 * PAN-7396: the one place that makes a Linear SDK client. Each of its requests
 * passes the network door by itself, also the ones a lazy relation sends.
 */
import { LinearClient } from '@linear/sdk';

import { noteAnswered } from '../network/breaker.js';
import { outboundCall } from '../network/outbound.js';
import { withRequestLimit } from '../time-limit.js';

export const LINEAR_GRAPHQL_URL = 'https://api.linear.app/graphql';
export const LINEAR_API_HOST = 'api.linear.app';
export const LINEAR_READ_LIMIT_MS = 30_000;

/** Linear sends reads by POST too, so the document tells whether the request changes something. */
export function isLinearMutation(document: unknown): boolean {
  if (typeof document === 'string') return /^\s*mutation\b/.test(document);
  const definitions = (document as { definitions?: ReadonlyArray<{ operation?: string }> } | null)?.definitions ?? [];
  return definitions.some(({ operation }) => operation === 'mutation');
}

function answered(error: unknown): boolean {
  const { response, raw } = (error ?? {}) as { response?: unknown; raw?: { response?: unknown } };
  return response !== undefined || raw?.response !== undefined;
}

async function throughDoor<T>(document: unknown, send: () => Promise<T>): Promise<T> {
  const write = isLinearMutation(document);
  const run = async () => {
    try {
      return await send();
    } catch (error) {
      if (answered(error)) noteAnswered(LINEAR_API_HOST);
      throw error;
    }
  };
  // A change that is under way is never given up: nobody would know whether it was made.
  if (write) return outboundCall(LINEAR_GRAPHQL_URL, { write }, run);
  return withRequestLimit('Linear request', LINEAR_READ_LIMIT_MS, (signal) => outboundCall(LINEAR_GRAPHQL_URL, { signal }, run));
}

export function createLinearClient(apiKey: string): LinearClient {
  const client = new LinearClient({ apiKey });
  const graphql = client.client as unknown as Record<'request' | 'rawRequest', ((document: unknown, ...rest: unknown[]) => Promise<unknown>) | undefined> | undefined;
  for (const name of ['request', 'rawRequest'] as const) {
    const send = graphql?.[name]?.bind(graphql);
    if (graphql && send) graphql[name] = (document, ...rest) => throughDoor(document, () => send(document, ...rest));
  }
  return client;
}
