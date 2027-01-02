/** PAN-8501: a bot gets a tool's result with the values it needs for its next call. */
import { describe, expect, it } from 'vitest';

import { ComposioClient } from '../apps-composio.js';

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

describe('ComposioClient.execute', () => {
  it('keeps the paging tokens of a result', async () => {
    const data = { nextPageToken: '0987654321'.repeat(2), next_page_token: 'n1234567', syncToken: 's1234567' };
    const client = new ComposioClient('key', (async (url: string | URL) => json(String(url).includes('/tools/execute/')
      ? { successful: true, data }
      : { items: [{ slug: 'GMAIL_LIST', description: 'Lists mail.', version: '1', toolkit: { slug: 'gmail' } }] })) as typeof fetch);
    const listed = await client.tools('gmail');
    const definition = listed.kind === 'tools' ? listed.tools[0]!.definition : '';

    const result = await client.execute('gmail', 'account', 'user', 'GMAIL_LIST', definition, {});

    expect(result).toEqual({ kind: 'done', isError: false, text: JSON.stringify(data, null, 2) });
  });
});
