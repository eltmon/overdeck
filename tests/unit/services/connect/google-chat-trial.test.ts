/** TRIAL ONLY (PAN-8250): what a note about an answer of Google may hold. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { ChatRest } from '../../../../services/connect/src/integrations/google-chat-rest.ts';
import { askAboutSpace, maskedSentence, watchGoogle } from '../../../../services/connect/src/integrations/google-chat-trial.ts';
import { CHAT_TOKEN, chatServiceAccount, SPACE } from './google-chat-harness.ts';

let account: ChatRest['account'];
beforeAll(async () => {
  const { client_email: clientEmail, private_key: privateKey } = JSON.parse(await chatServiceAccount()) as Record<string, string>;
  account = { clientEmail, privateKey } as unknown as ChatRest['account'];
});

async function notes(answer: () => Response, token = () => Response.json({ access_token: CHAT_TOKEN, expires_in: 3600 })): Promise<unknown> {
  const fetch = (async (url: string) => (url.includes('oauth2') ? token() : answer())) as unknown as typeof globalThis.fetch;
  const watched = watchGoogle({ deps: { now: () => 1_000, randomBytes: (n) => new Uint8Array(n), fetch }, account, publicBaseUrl: 'https://connect.test', workspaceId: '1001' }, [SPACE]);
  await askAboutSpace(watched.rest, SPACE);
  return watched.finish(null);
}
const with_ = (...trial: string[]) => ({ ok: false, error: 'upstream_unavailable', retryAfterSeconds: null, trial });

describe('a note about an answer of Google', () => {
  it('says when the fault is in our own project, and why', async () => {
    const details = [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com', metadata: { consumer: 'projects/123' } }];
    const answer = () => Response.json({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Google Chat API has not been used in project 123 before. Visit https://x.test/?p=123 then retry.', details } }, { status: 403 });
    expect(await notes(answer)).toEqual(with_('token: 200', 'space: 403 PERMISSION_DENIED SERVICE_DISABLED our-project (Google Chat API has not been used in project … before. Visit … then retry.)'));
    expect(await notes(answer, () => Response.json({ error: 'invalid_grant', error_description: 'Invalid JWT for chat@test' }, { status: 400 }))).toEqual(with_('token: 400 invalid_grant our-project'));
  });

  it('says so when Google answers without JSON, or not at all', async () => {
    expect(await notes(() => new Response('<html>Not Found</html>', { status: 404 }))).toEqual(with_('token: 200', 'space: 404 no-json'));
    expect(await notes(() => { throw new Error('down'); })).toEqual(with_('token: 200', 'space: 0 no answer'));
  });

  it('takes no word of Google that is not fixed', async () => {
    const answer = () => Response.json({ error: { status: 'a name', details: [{ reason: 'Ada Lovelace', domain: 'chat.googleapis.com' }] } }, { status: 403 });
    expect(await notes(answer)).toEqual(with_('token: 200', 'space: 403'));
  });
});

it('keeps the words of a sentence and nothing that can be an id, a name in quotes, an address or a number', () => {
  expect(maskedSentence(`The app can't use "Payroll" in spaces/XyZ or ${SPACE}, asked by ada@example.test (id 42)\nat https://chat.test/a.`, [SPACE]))
    .toBe("The app can't use … in … or … asked by … (id … at …");
  expect(maskedSentence('word '.repeat(200), [])).toHaveLength(300);
});
