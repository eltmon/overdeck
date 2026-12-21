/**
 * The install link's state and the account Durable Object's state ops, for every provider (PAN-6957 WI-5).
 *
 * A state is `<doId>.<nonce>`: the account Durable Object's id and 32 hex of nonce. The DO stores only the
 * nonce's SHA-256, so only that hash travels in a state op. Every op names its provider, so a link of one
 * provider cannot finish in another provider's routes. A leaf module: the Linear, Slack and Jira routes
 * and the owner check share it, and it imports no `*-routes.ts` file.
 */
import type { IntegrationProvider } from '../../../../packages/contracts/src/connect.ts';
import { INTERNAL } from '../env.ts';
import { sha256Hex } from '../inbox.ts';
import type { RequestContext } from '../routes.ts';

export const STATE_RE = /^([0-9a-f]{64})\.([0-9a-f]{32})$/;

export interface InstallState {
  /** The state exactly as the provider echoes it back. */
  readonly raw: string;
  readonly accountDoId: string;
  readonly nonceHash: string;
  readonly stub: DurableObjectStub;
}

/** Reads `<doId>.<nonce>`; null when it is malformed. */
export async function stateOf(rc: RequestContext, url: URL): Promise<InstallState | null> {
  const raw = url.searchParams.get('state') ?? '';
  const match = STATE_RE.exec(raw);
  if (!match) return null;
  const [, accountDoId, nonce] = match as unknown as [string, string, string];
  let stub: DurableObjectStub;
  try {
    stub = rc.env.DIRECTORY.get(rc.env.DIRECTORY.idFromString(accountDoId));
  } catch {
    return null;
  }
  return { raw, accountDoId, nonceHash: await sha256Hex(nonce), stub };
}

/** One account DO state op, for any provider; the status is kept so a caller can tell 403 not_owner from 404. */
export async function integrationStateOp(
  state: InstallState,
  provider: IntegrationProvider,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await state.stub.fetch('https://directory' + INTERNAL.integrationState, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, provider, nonceHash: state.nonceHash }),
  });
  let answer: Record<string, unknown> = {};
  try {
    const value: unknown = await res.json();
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) answer = value as Record<string, unknown>;
  } catch {
    // Mapped by status.
  }
  return { status: res.status, body: answer };
}

export function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}
