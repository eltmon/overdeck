// Preload that makes the CLI entry's import of its telemetry chunk fail, as it does
// when a command rebuilds dist/ while it runs (PAN-6849). Each hidden specifier is
// appended to the file named by PAN_HIDDEN_CHUNK_LOG, so a test can prove it happened.
import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

const log = process.env.PAN_HIDDEN_CHUNK_LOG;
if (log) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (/\/telemetry(-[\w-]+)?\.js$/.test(specifier) && context.parentURL?.endsWith('/dist/cli/index.js')) {
        appendFileSync(log, `${specifier}\n`);
        throw Object.assign(new Error(`Cannot find module '${specifier}'`), { code: 'ERR_MODULE_NOT_FOUND' });
      }
      return nextResolve(specifier, context);
    },
  });
}
