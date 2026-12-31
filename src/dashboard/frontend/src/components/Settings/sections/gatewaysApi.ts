/** GET and PUT /api/settings/custom-gateways (PAN-8204). No answer holds a key. */
import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';

export interface GatewayModel {
  id: string;
  inputPricePer1M?: number;
  outputPricePer1M?: number;
  contextWindow?: number;
}

export interface Gateway {
  name: string;
  baseUrl: string;
  keyRef?: string;
  headers?: Record<string, string>;
  models?: GatewayModel[];
  hasKey?: boolean;
  status: { source: 'configured' | 'discovered'; modelCount: number; rejected: number; error?: string };
}

export interface GatewaysAnswer {
  gateways: Gateway[];
  /** Entries of config.yaml that did not load. */
  problems: Array<{ name: string; reason: string }>;
  allowedHeaders: string[];
}

/** What a save sends; an absent key keeps the stored one. */
export interface GatewayInput {
  baseUrl: string;
  keyRef?: string;
  headers?: Record<string, string>;
  models?: GatewayModel[];
  key?: string;
}

const PATH = '/api/settings/custom-gateways';
export const GATEWAYS_QUERY_KEY = ['custom-gateways'];

async function answer(response: Response): Promise<GatewaysAnswer> {
  const body = await response.json().catch(() => null) as (GatewaysAnswer & { error?: string }) | null;
  if (!response.ok || !body) throw new Error(body?.error ?? `The dashboard answered HTTP ${response.status}.`);
  if (!Array.isArray(body.gateways)) throw new Error('The dashboard gave an answer without gateways.');
  return body;
}

export async function fetchGateways(check = false): Promise<GatewaysAnswer> {
  return answer(await fetch(check ? `${PATH}?check=1` : PATH));
}

/** `gateway: null` removes it and its stored key. */
export async function saveGateway({ name, gateway }: { name: string; gateway: GatewayInput | null }): Promise<GatewaysAnswer> {
  return answer(await fetch(PATH, {
    method: 'PUT',
    credentials: 'include',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify({ name, gateway }),
  }));
}
