import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const contractsSource = await readFile(new URL('../../../packages/contracts/src/update.ts', import.meta.url), 'utf8');
const dashboardProtocol = contractsSource.match(/OVERDECK_DASHBOARD_PROTOCOL_VERSION = (\d+)/)?.[1];
const agentProtocol = contractsSource.match(/OVERDECK_AGENT_PROTOCOL_VERSION = (\d+)/)?.[1];
if (!dashboardProtocol || !agentProtocol) throw new Error('Unable to read updater protocol constants from @overdeck/contracts');

// The oldest macOS this app starts on: the updater in installed apps compares this with
// os.release(), so it is the Darwin number (22.0.0 is macOS 13), not the macOS version.
const MINIMUM_DARWIN_VERSION = '22.0.0';

const distDir = fileURLToPath(new URL('../dist/', import.meta.url));
const entries = await readdir(distDir);
const manifests = entries.filter((name) => /^(latest|beta)(-(mac|linux))?\.yml$/.test(name));

if (manifests.length === 0) {
  throw new Error('electron-builder produced no update manifest');
}

for (const name of manifests) {
  const path = join(distDir, name);
  const source = await readFile(path, 'utf8');
  const withoutOldStamp = source
    .replace(/^overdeckDashboardProtocol:.*\n?/m, '')
    .replace(/^overdeckAgentProtocol:.*\n?/m, '')
    .replace(/^minimumSystemVersion:.*\n?/m, '');
  const minimumSystem = name.endsWith('-mac.yml') ? `minimumSystemVersion: ${MINIMUM_DARWIN_VERSION}\n` : '';
  await writeFile(path, `${withoutOldStamp.trimEnd()}\noverdeckDashboardProtocol: ${dashboardProtocol}\noverdeckAgentProtocol: ${agentProtocol}\n${minimumSystem}`);
}

console.log(`Stamped ${manifests.join(', ')} with Overdeck runtime protocols (mac: and the minimum system).`);
