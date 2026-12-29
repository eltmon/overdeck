/**
 * PAN-7872: the account Worker stores its log, and the stored log holds no request URL. Both settings that
 * keep URLs out must stay (docs/ACCOUNT-SERVICE.md "Sign-in log"; docs/legal/privacy.md P163).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';
import { describe, expect, it } from 'vitest';

interface Observability {
  enabled?: boolean;
  redact_query_string?: boolean;
  logs?: { enabled?: boolean; invocation_logs?: boolean };
  traces?: { enabled?: boolean };
}

const path = join(__dirname, '../../../../services/account/wrangler.jsonc');
const { observability } = parse(readFileSync(path, 'utf8')) as { observability?: Observability };

describe('account Worker logs (PAN-7872)', () => {
  it('turns Workers Logs on', () => {
    expect(observability?.enabled).toBe(true);
    expect(observability?.logs?.enabled).toBe(true);
  });

  it('keeps no invocation log, no query string and no trace', () => {
    expect(observability?.logs?.invocation_logs).toBe(false);
    expect(observability?.redact_query_string).toBe(true);
    expect(observability?.traces?.enabled ?? false).toBe(false);
  });
});
