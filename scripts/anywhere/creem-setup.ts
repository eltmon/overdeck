/**
 * creem-setup.ts: create or check Overdeck Anywhere's six products and the webhook at Creem (PAN-8156 WI-2).
 *
 *   CREEM_API_KEY=... npx tsx scripts/anywhere/creem-setup.ts --mode test|live [--check] [--daily] [--install-secret]
 *
 * --check           reads and compares only; exit 1 when something is missing or different
 * --daily           test mode only: also a product that renews every day, for the failed-renewal case
 * --install-secret  stores the webhook's secret in the account Worker with `wrangler secret put`
 *
 * It is safe to run twice. It exits 1 without a single write when a product or the webhook differs from
 * services/account/src/billing/catalog.ts. The key comes from the environment only; neither the key nor the webhook
 * secret is printed. The logic is in creem-setup-lib.ts; the runbook is docs/ACCOUNT-SERVICE.md.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs, runCreemSetup, USAGE, type Mode } from './creem-setup-lib.ts';

const ACCOUNT_DIR = fileURLToPath(new URL('../../services/account/', import.meta.url));

/** The secret goes in over stdin, so it is in no argument list. Wrangler's environment does not get the Creem key. */
function putSecret(secret: string, mode: Mode): Promise<{ ok: boolean; output: string }> {
  const { CREEM_API_KEY: _key, ...env } = process.env;
  const args = ['wrangler', 'secret', 'put', 'CREEM_WEBHOOK_SECRET', ...(mode === 'test' ? ['--env', 'test'] : [])];
  return new Promise((resolve) => {
    const child = spawn('npx', args, { cwd: ACCOUNT_DIR, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += String(chunk); });
    child.stderr.on('data', (chunk) => { output += String(chunk); });
    child.on('error', (error) => resolve({ ok: false, output: error.message }));
    child.on('close', (code) => resolve({ ok: code === 0, output }));
    // Wrangler can end before it reads the secret (not signed in); its exit code reports that.
    child.stdin.on('error', () => undefined);
    child.stdin.end(secret);
  });
}

const options = parseArgs(process.argv.slice(2));
if (options === null) {
  console.error(`Usage: ${USAGE}`);
  process.exitCode = 1;
} else {
  process.exitCode = await runCreemSetup(options, { apiKey: process.env.CREEM_API_KEY, fetch, print: (line) => console.log(line), putSecret });
}
