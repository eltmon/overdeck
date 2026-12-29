/** PAN-7471: what the settings read gives inside a real `globalSetup`, after the admission. */
import { readQualityGateSettings } from '../../../src/lib/cloister/quality-gate-settings.js';

export default async function probe(): Promise<void> {
  process.stdout.write(`[gate-settings-probe] ${JSON.stringify(await readQualityGateSettings())}\n`);
}
