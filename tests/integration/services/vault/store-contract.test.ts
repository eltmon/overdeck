/** The `overdeck://vault` backend passes the shared store contract against the real Worker (PAN-4297 FR-1). */
import { rmSync } from 'node:fs';
import { afterAll, beforeAll } from 'vitest';
import { hostedMachine, type TestMachine } from '../../../helpers/vault/hosted-machine.ts';
import { startVaultWorker, type VaultWorker } from '../../../helpers/vault/vault-worker.ts';
import { runVaultStoreContract } from '../../../unit/lib/vault/store/contract.js';

let worker: VaultWorker;
let users = 0;
const machines: TestMachine[] = [];
beforeAll(async () => {
  worker = await startVaultWorker();
}, 60_000);
afterAll(async () => {
  for (const { root } of machines) rmSync(root, { recursive: true, force: true });
  await worker?.dispose();
});

runVaultStoreContract('hosted', async () => {
  const machine = hostedMachine(worker, await worker.setUser(++users));
  machines.push(machine);
  return machine.open();
});
