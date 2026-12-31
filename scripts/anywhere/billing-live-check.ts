/**
 * billing-live-check.ts: check Overdeck Anywhere's billing on the test deployment (PAN-8156 WI-6).
 *
 *   npx tsx scripts/anywhere/billing-live-check.ts seed   --home <dir> --users <n> | --founding <n>
 *   npx tsx scripts/anywhere/billing-live-check.ts agree  --home <dir> --user <n> --expect free|tester|anywhere|anywhere_relay
 *   npx tsx scripts/anywhere/billing-live-check.ts replay --home <dir> --file <event.json> [--times <n>]
 *   npx tsx scripts/anywhere/billing-live-check.ts shift  --home <dir> --user <n> --days <d>
 *
 * It works only on account-test.overdeck.ai, connect-test.overdeck.ai and test-api.creem.io, or on Workers on this
 * computer (--account and --connect with http://127.0.0.1:<port>). Each line is `ok     <place>` or `FAILED <place>`;
 * exit 1 when one failed. `replay` needs CREEM_API_KEY (a test key), or CREEM_WEBHOOK_SECRET for local Workers.
 * Tokens are only in <dir>, in files with mode 0600. The logic is in billing-live-check-lib.ts; the runbook is
 * docs/ACCOUNT-SERVICE.md "Test deployment".
 */
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runBillingCheck } from './billing-live-check-lib.ts';

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** Child processes get no Creem key and no webhook secret, and made-up buyers send no telemetry. */
const { CREEM_API_KEY: _key, CREEM_WEBHOOK_SECRET: _secret, ...ownEnv } = process.env;
const childEnv = { ...ownEnv, OVERDECK_TELEMETRY: '0' };

async function runSql(sql: string, local: boolean): Promise<string | null> {
  const dir = await mkdtemp(join(tmpdir(), 'billing-live-check-'));
  try {
    const file = join(dir, 'statements.sql');
    await writeFile(file, sql, { mode: 0o600 });
    // `--env test` always: without it Wrangler acts on the live database.
    await run('npx', ['wrangler', 'd1', 'execute', 'overdeck-account-test', '--env', 'test', local ? '--local' : '--remote', '--yes', '--file', file], {
      cwd: join(ROOT, 'services/account'), env: childEnv, maxBuffer: 16 * 1024 * 1024,
    });
    return null;
  } catch (error) {
    const { stderr, stdout, message } = error as { stderr?: string; stdout?: string; message: string };
    return (stderr || stdout || message).split('\n').filter((line) => /error/i.test(line)).join(' ').slice(0, 400) || 'wrangler failed';
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The CLI of this checkout. It exits 1 when the sign-in is refused, but still prints its JSON. */
async function panStatus(home: string): Promise<string> {
  const args = [join(ROOT, 'node_modules/.bin/tsx'), join(ROOT, 'src/cli/index.ts'), 'account', 'status', '--json'];
  const { stdout } = await run(process.execPath, args, { cwd: ROOT, env: { ...childEnv, OVERDECK_HOME: home } }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? '' }));
  return stdout;
}

process.exitCode = await runBillingCheck(process.argv.slice(2), {
  fetch, now: Date.now, print: (line) => console.log(line), runSql, panStatus, env: process.env,
});
