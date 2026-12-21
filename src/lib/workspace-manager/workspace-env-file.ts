/**
 * The workspace `.env` writer (PAN-5743), shared by home workspace creation
 * (`create.ts`) and member provisioning (`member-attach.ts`, PAN-6944).
 */
import { chmodSync, writeFileSync } from 'fs';
import { join } from 'path';

/**
 * Write the workspace `.env` owner-only (PAN-5743): it can hold credentials. The `mode`
 * option applies only when the file is created, so an existing file is chmodded too.
 */
export function writeWorkspaceEnvFile(workspacePath: string, content: string): void {
  const envPath = join(workspacePath, '.env');
  writeFileSync(envPath, content, { mode: 0o600 });
  chmodSync(envPath, 0o600);
}
