// PAN-5455 WI-9: the admin Block form, the Blocked accounts table and Unblock.
import { describe, expect, it } from 'vitest';
import { BLOCK_SEMANTICS_MESSAGE, NOT_BLOCKED_MESSAGE, OWNER_NOT_BLOCKABLE_MESSAGE } from '../../../../services/account/src/admin/blocks.ts';
import { USER_NOT_FOUND_MESSAGE } from '../../../../services/account/src/admin/screen.ts';
import { mintDevice, verifyDeviceToken } from '../../../../services/account/src/devices.ts';
import { addGrant, getActiveGrant, isBlocked } from '../../../../services/account/src/grants.ts';
import { makeAdminClient } from './helpers/admin.ts';
import { githubMock, type GitHubMockOptions } from './helpers/github-mock.ts';
import { dbOf, makeDeps, makeEnv, makeRc, TEST_OWNER_GITHUB_ID } from './helpers/harness.ts';

const NOW = Date.UTC(2026, 9, 1, 12);
const ENV_ID = '11111111-2222-4333-8444-555555555555';
const OCTOCAT = { octocat: { status: 200, body: { id: 583231, login: 'octocat' } } };

async function setup(users: GitHubMockOptions['users'] = OCTOCAT) {
  const env = makeEnv();
  const deps = makeDeps({ now: NOW, fetch: githubMock({ users }).fetch });
  const rc = makeRc({ env, deps });
  const admin = await makeAdminClient(env, deps);
  return { env, deps, rc, admin, db: dbOf(env) };
}

/** The HTML of the Blocked accounts section, up to the end of its table. */
function blockedSection(page: string): string {
  const start = page.indexOf('<h2>Blocked accounts</h2>');
  expect(start).toBeGreaterThan(-1);
  return page.slice(start, page.indexOf('</table>', start));
}

describe('admin blocks (PAN-5455)', () => {
  it('renders the Block form and an empty Blocked accounts table', async () => {
    const { admin } = await setup();
    const page = await (await admin.get()).text();
    expect(page).toContain('<h2>Block an account</h2>');
    expect(page).toContain('<form method="post" action="/admin/blocks">');
    expect(page).toContain(BLOCK_SEMANTICS_MESSAGE);
    expect(blockedSection(page)).toContain('No blocked accounts.');
  });

  it('Block by username writes a block row, deletes the grant, revokes devices and lists the account', async () => {
    const { rc, admin, db } = await setup();
    await addGrant(rc, 583231, 'octocat', {}, 'admin-add');
    await db.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind('u-octo', 583231, 'octocat', NOW).run();
    const device = await mintDevice(rc, 'u-octo', 'linux-x64', ENV_ID);

    const res = await admin.post('/admin/blocks', { username: 'octocat' });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/admin');
    expect(await isBlocked(rc, 583231)).toBe(true);
    expect(await getActiveGrant(rc, 583231)).toBeNull();
    expect(await verifyDeviceToken(rc, device.token)).toEqual({ ok: false, error: 'device_revoked' });

    const section = blockedSection(await (await admin.get()).text());
    expect(section).toContain('<a href="https://github.com/octocat">octocat</a>');
    expect(section).toContain('<td>583231</td>');
    expect(section).toContain('action="/admin/blocks/583231/unblock"');
  });

  it('blocking the owner is 400 and writes no row', async () => {
    const { admin, db } = await setup({ boss: { status: 200, body: { id: TEST_OWNER_GITHUB_ID, login: 'boss' } } });
    const res = await admin.post('/admin/blocks', { username: 'boss' });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(OWNER_NOT_BLOCKABLE_MESSAGE);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM blocked_accounts').first<number>('n')).toBe(0);
  });

  it('an unknown username is 404 and an invalid one is 400', async () => {
    const { admin, db } = await setup();
    const missing = await admin.post('/admin/blocks', { username: 'nobody-here' });
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain(USER_NOT_FOUND_MESSAGE);
    expect((await admin.post('/admin/blocks', { username: '-bad' })).status).toBe(400);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM blocked_accounts').first<number>('n')).toBe(0);
  });

  it('Unblock removes the row, and a second Unblock is 404', async () => {
    const { admin, rc } = await setup();
    expect((await admin.post('/admin/blocks', { username: 'octocat' })).status).toBe(303);
    const res = await admin.post('/admin/blocks/583231/unblock');
    expect(res.status).toBe(303);
    expect(await isBlocked(rc, 583231)).toBe(false);
    const again = await admin.post('/admin/blocks/583231/unblock');
    expect(again.status).toBe(404);
    expect(await again.text()).toContain(NOT_BLOCKED_MESSAGE);
    expect((await admin.post('/admin/blocks/not-a-number/unblock')).status).toBe(404);
    expect(blockedSection(await (await admin.get()).text())).toContain('No blocked accounts.');
  });

  it('Revoke from the accounts table lists the account under Blocked accounts', async () => {
    const { rc, admin } = await setup();
    await addGrant(rc, 100, 'alice', {}, 'admin-add');
    expect((await admin.post('/admin/grants/100/revoke')).status).toBe(303);
    expect(blockedSection(await (await admin.get()).text())).toContain('<a href="https://github.com/alice">alice</a>');
  });

  it('Add an account for a blocked id removes it from Blocked accounts', async () => {
    const { rc, admin } = await setup();
    expect((await admin.post('/admin/blocks', { username: 'octocat' })).status).toBe(303);
    expect((await admin.post('/admin/grants', { username: 'octocat' })).status).toBe(303);
    expect(await isBlocked(rc, 583231)).toBe(false);
    expect(await getActiveGrant(rc, 583231)).not.toBeNull();
    expect(blockedSection(await (await admin.get()).text())).toContain('No blocked accounts.');
  });

  it('a POST without csrf is 403 and changes nothing', async () => {
    const { rc, admin } = await setup();
    expect((await admin.post('/admin/blocks', { username: 'octocat' }, { csrf: null })).status).toBe(403);
    expect(await isBlocked(rc, 583231)).toBe(false);
    await admin.post('/admin/blocks', { username: 'octocat' });
    expect((await admin.post('/admin/blocks/583231/unblock', {}, { csrf: null })).status).toBe(403);
    expect(await isBlocked(rc, 583231)).toBe(true);
  });

  it('a login containing <script> renders escaped', async () => {
    const { db, admin } = await setup();
    await db.prepare('INSERT INTO blocked_accounts (github_id, github_login, blocked_at) VALUES (?, ?, ?)').bind(9, '<script>x</script>', NOW).run();
    const page = await (await admin.get()).text();
    expect(page).not.toContain('<script>');
    expect(blockedSection(page)).toContain('&lt;script&gt;x&lt;/script&gt;');
  });
});
