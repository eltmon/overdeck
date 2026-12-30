/** PAN-6896 WI-10: a webhook secret that appears after the dashboard started works without a restart. */
import { createHmac } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

vi.mock('../../../../../src/lib/webhook-handlers.js', () => ({
  handleCheckSuite: vi.fn(),
  handleCheckRun: vi.fn(),
  handleIssueComment: vi.fn(),
  handlePullRequest: vi.fn(),
  handlePullRequestReview: vi.fn(),
  handlePullRequestReviewComment: vi.fn(),
  handlePullRequestReviewThread: vi.fn(),
  handleStatus: vi.fn(),
  isPolyrepoMemberRepository: vi.fn(async () => false),
}));
vi.mock('../../../../../src/dashboard/server/services/tracker-config.js', () => ({ webhookRepositoryRole: () => ({ code: true, tickets: true }) }));
vi.mock('../../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ resetPollCadence: vi.fn() }),
}));

const previous = { OVERDECK_HOME: process.env.OVERDECK_HOME, OVERDECK_DEV_WEBHOOKS: process.env.OVERDECK_DEV_WEBHOOKS };
let home: string;
let webhooks: typeof import('../../../../../src/dashboard/server/routes/webhooks.js');

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'webhook-secret-'));
  process.env.OVERDECK_HOME = home; // The route fixes its secret path when it is imported (PAN-7850).
  delete process.env.OVERDECK_DEV_WEBHOOKS;
  webhooks = await import('../../../../../src/dashboard/server/routes/webhooks.js');
}, 30_000);
afterAll(async () => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(home, { recursive: true, force: true });
});

const deliver = (secret: string, number: number) => {
  const body = JSON.stringify({ repository: { full_name: 'acme/web' }, number });
  return Effect.runPromise(webhooks.runWebhookHandler(body, {
    'x-github-event': 'push',
    'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body, 'utf-8').digest('hex')}`,
  }));
};
const bodyOf = (response: Awaited<ReturnType<typeof deliver>>) =>
  new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body);
const storeSecret = async (secret: string) => {
  await mkdir(join(home, 'github-app'), { recursive: true });
  await writeFile(join(home, 'github-app', 'webhook-secret'), secret);
};

it('answers 503 without a secret, then accepts a signed delivery once the file is there', async () => {
  const refused = await deliver('first-value', 1);
  expect(refused.status).toBe(503);
  expect(bodyOf(refused)).toContain('pan github connect');

  await storeSecret('first-value');
  expect((await deliver('first-value', 2)).status).toBe(200);
  expect((await deliver('wrong-value', 3)).status).toBe(401);

  await storeSecret('second-value');
  webhooks.forgetWebhookSecret();
  expect((await deliver('second-value', 4)).status).toBe(200);
});
