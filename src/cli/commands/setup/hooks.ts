import { exitCli } from '../../exit.js';
import { Effect } from 'effect';
import chalk from 'chalk';
import {
  writeFileSync,
  existsSync,
  mkdirSync,
  chmodSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from 'fs';
import { join } from 'path';
import { execFileSync } from 'child_process';
import { arch as osArch, homedir, platform as osPlatform, tmpdir } from 'os';
import { createHash } from 'crypto';
import { readSettingsOrAbort, diffJson } from './safe-settings.js';
import { provisionClaudeHooks } from '../../../lib/claude-hooks-provision.js';
import { applyOverdeckHookRegistrations, type ClaudeSettings } from '../../../lib/claude-hooks-registration.js';
import { BUILT_HOOKS_DIR, getOverdeckHome } from '../../../lib/paths.js';
import { ensureJqInstalled, jqUsable } from '../../../lib/prereqs/jq.js';

const RTK_VERSION = '0.41.0';
const RTK_RELEASE_TAG = `v${RTK_VERSION}`;
const RTK_RELEASE_BASE_URL = `https://github.com/rtk-ai/rtk/releases/download/${RTK_RELEASE_TAG}`;

interface RtkReleaseAsset {
  assetName: string;
  sha256: string;
}

const RTK_ASSETS: Record<string, RtkReleaseAsset> = {
  'linux-x64': {
    assetName: 'rtk-x86_64-unknown-linux-musl.tar.gz',
    sha256: '90ae10f5c76de9bacaec5eeeefb6012f74dd47f4e280ec614295555b64da6b57',
  },
  'linux-arm64': {
    assetName: 'rtk-aarch64-unknown-linux-gnu.tar.gz',
    sha256: '68d6fedfd76f16437eb79cb659169ef8bc3994124486cc71d9479a1b241b7812',
  },
  'darwin-arm64': {
    assetName: 'rtk-aarch64-apple-darwin.tar.gz',
    sha256: '8b9751f927da4fb433be23f24f205bf1c22f9dd6949790c0980d2cc91b14658c',
  },
  'darwin-x64': {
    assetName: 'rtk-x86_64-apple-darwin.tar.gz',
    sha256: 'b2729d9983b38af77824a5c7a3c23de415533be9fb022a5e473904ecc9620db9',
  },
};

function getRtkReleaseAsset(): RtkReleaseAsset | null {
  const key = `${osPlatform()}-${osArch()}`;
  return RTK_ASSETS[key] ?? null;
}

function readInstalledRtkVersion(rtkPath: string): string | null {
  try {
    return execFileSync(rtkPath, ['--version'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

async function installRtk(binDir: string): Promise<boolean> {
  const asset = getRtkReleaseAsset();
  if (!asset) {
    console.log(
      chalk.yellow(`⚠ RTK prebuilt binary unavailable for ${osPlatform()}-${osArch()} — skipping`),
    );
    return false;
  }

  const rtkPath = join(binDir, 'rtk');
  const expectedVersion = `rtk ${RTK_VERSION}`;
  if (existsSync(rtkPath) && readInstalledRtkVersion(rtkPath) === expectedVersion) {
    console.log(chalk.cyan(`✓ RTK ${RTK_VERSION} already installed`));
    return true;
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'pan-rtk-'));
  try {
    const archiveUrl = `${RTK_RELEASE_BASE_URL}/${asset.assetName}`;
    const response = await fetch(archiveUrl);
    if (!response.ok) {
      throw new Error(`download failed: ${response.status} ${response.statusText}`);
    }

    const archiveBytes = Buffer.from(await response.arrayBuffer());
    const actualSha = createHash('sha256').update(archiveBytes).digest('hex');
    if (actualSha !== asset.sha256) {
      throw new Error(`checksum mismatch for ${asset.assetName}`);
    }

    const archivePath = join(tempDir, asset.assetName);
    writeFileSync(archivePath, archiveBytes);
    execFileSync('tar', ['-xzf', archivePath, '-C', tempDir], { stdio: 'pipe' });

    const extractedRtk = join(tempDir, 'rtk');
    if (!existsSync(extractedRtk)) {
      throw new Error(`archive did not contain rtk binary`);
    }

    chmodSync(extractedRtk, 0o755);
    renameSync(extractedRtk, rtkPath);
    const installedVersion = readInstalledRtkVersion(rtkPath);
    if (installedVersion !== expectedVersion) {
      throw new Error(`rtk --version returned ${installedVersion ?? 'no output'}`);
    }

    console.log(chalk.green(`✓ Installed RTK ${RTK_VERSION} to ~/.overdeck/bin/rtk`));
    return true;
  } catch (err: unknown) {
    console.log(
      chalk.yellow(`⚠ RTK install failed: ${err instanceof Error ? err.message : String(err)} (non-fatal)`),
    );
    return false;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}





export type HookHarness = 'claude-code' | 'pi' | 'codex' | 'both';

export interface SetupHooksOptions {
  /**
   * Preview the proposed settings.json diff and exit without writing.
   * Hook scripts and directories are still installed; only the
   * settings.json mutation is skipped. (PAN-1137)
   */
  dryRun?: boolean;
  harness?: HookHarness;
}

function commandExists(name: string): boolean {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function detectInstalledHookHarnesses(): { claudeCode: boolean; pi: boolean } {
  return { claudeCode: commandExists('claude'), pi: commandExists('pi') };
}

function resolveHookHarnessSelection(requested: HookHarness | undefined): HookHarness {
  if (requested) return requested;
  const detected = detectInstalledHookHarnesses();
  if (detected.claudeCode && detected.pi) return 'both';
  if (detected.pi) return 'pi';
  return 'claude-code';
}

function verifyPiExtensionBuilt(): boolean {
  const extensionPath = join(process.cwd(), 'packages', 'pi-extension', 'dist', 'index.js');
  if (existsSync(extensionPath)) {
    console.log(chalk.green('✓ Pi extension build found'));
    return true;
  }
  console.log(chalk.yellow('⚠ Pi extension build not found'));
  console.log(chalk.dim('  Run: cd packages/pi-extension && npm run build'));
  return false;
}

export function parseHookHarness(value: string | undefined): HookHarness | undefined {
  if (value === undefined) return undefined;
  if (value === 'claude-code' || value === 'pi' || value === 'codex' || value === 'both') return value;
  throw new Error(`Invalid harness "${value}". Expected claude-code, pi, codex, or both.`);
}

export function hooksStatusCommand(): void {
  const detected = detectInstalledHookHarnesses();
  console.log(chalk.bold('Overdeck hook harness status\n'));
  console.log(`${detected.claudeCode ? '✓' : '○'} Claude Code binary: ${detected.claudeCode ? 'installed' : 'not found'}`);
  console.log(`${detected.pi ? '✓' : '○'} Pi binary: ${detected.pi ? 'installed' : 'not found'}`);
  verifyPiExtensionBuilt();
}

/**
 * Setup Claude Code / Pi hooks for Overdeck heartbeat
 */
export async function setupHooksCommand(opts: SetupHooksOptions = {}): Promise<void> {
  const dryRun = opts.dryRun === true;
  const harness = resolveHookHarnessSelection(opts.harness);
  console.log(chalk.bold('Setting up Overdeck heartbeat hooks\n'));
  console.log(chalk.dim(`Harness target: ${harness}\n`));

  if (harness === 'pi' || harness === 'both') {
    verifyPiExtensionBuilt();
  }

  if (harness === 'pi') {
    console.log(chalk.green('\n✓ Pi hook extension check complete'));
    return;
  }

  if (dryRun) {
    console.log(chalk.cyan('— dry run: no settings.json write will be performed —\n'));
  }

  // 1. jq (PAN-6656): the shared installer (pinned binary into the shim dir; never sudo).
  const jq = await ensureJqInstalled();
  if (!jqUsable(jq)) {
    console.log(chalk.red(`\n✗ Setup failed: ${jq.message}`));
    if (jq.fix) console.log(chalk.dim(`  ${jq.fix}`));
    return exitCli(1);
  }
  console.log(chalk.green(`✓ ${jq.message}`));

  // 2. Ensure the runtime folders exist
  const overdeckHome = getOverdeckHome();
  const binDir = join(overdeckHome, 'bin');
  mkdirSync(join(overdeckHome, 'heartbeats'), { recursive: true });

  // 3. Copy the hook files and register them; src/lib/claude-hooks-provision.ts keeps the order that
  // is safe for running sessions. PAN-1137: an unreadable settings.json ends this here, unwritten.
  const settingsPath = join(homedir(), '.claude', 'settings.json');
  const before: ClaudeSettings = await readSettingsOrAbort(settingsPath);
  const provisioned = await provisionClaudeHooks({ settingsPath, binDir, bundlesDir: BUILT_HOOKS_DIR, dryRun });
  for (const name of provisioned.missingBundles) {
    console.log(chalk.yellow(`⚠ ${name} is not built (${BUILT_HOOKS_DIR}); run npm run build. Left ${join(binDir, name)} as it is.`));
  }
  if (!provisioned.ok) {
    console.log(chalk.red(`✗ Setup failed: ${provisioned.reason}`));
    return exitCli(1);
  }
  console.log(chalk.green(`✓ Installed the hook files in ${binDir}`));

  if (dryRun) {
    const after = structuredClone(before);
    applyOverdeckHookRegistrations(after, binDir);
    console.log(chalk.cyan('\nProposed settings.json diff:'));
    console.log(diffJson(before, after));
    console.log(chalk.cyan('\nDry run: settings.json was not written.'));
  } else if (provisioned.changed) {
    if (provisioned.pruned.length > 0) console.log(chalk.yellow(`✓ Removed ${provisioned.pruned.length} old hook entries`));
    console.log(chalk.green(`✓ Registered ${provisioned.registered.length} hook(s): ${provisioned.registered.join(', ')}`));
  } else {
    console.log(chalk.cyan('✓ All Overdeck hooks already registered'));
  }
  if (provisioned.retired.length > 0) console.log(chalk.green(`✓ Removed ${provisioned.retired.length} old hook files`));
  if (provisioned.warning) console.log(chalk.yellow(`⚠ ${provisioned.warning}`));

  // 4. Install caveman hook files and compress scripts to ~/.overdeck/hooks/caveman/
  try {
    const { setupCavemanHooks, setupCavemanCompressScripts } = await import('../../../lib/caveman/setup.js');
    const { Effect } = await import('effect');
    const cavemanOk = await Effect.runPromise(
      setupCavemanHooks().pipe(Effect.match({ onFailure: () => false, onSuccess: () => true })),
    );
    if (cavemanOk) {
      console.log(chalk.green('✓ Installed caveman hook files to ~/.overdeck/hooks/caveman/'));
    } else {
      console.log(chalk.yellow('⚠ Caveman hook files not found — skipping (non-fatal)'));
    }
    const compressOk = await Effect.runPromise(setupCavemanCompressScripts());
    if (compressOk) {
      console.log(chalk.green('✓ Installed caveman-compress scripts to ~/.overdeck/hooks/caveman-compress/'));
    }
  } catch (err: unknown) {
    console.log(chalk.yellow(`⚠ Caveman hook install failed: ${err instanceof Error ? err.message : String(err)} (non-fatal)`));
  }

  await installRtk(binDir);

  // 5. Success message
  console.log(chalk.green.bold('\n✓ Setup complete!\n'));
  console.log(chalk.dim('Claude Code hooks are now configured:'));
  console.log(chalk.dim('  • PreToolUse        - Records tool usage before tools run'));
  console.log(chalk.dim('  • PostToolUse       - Emits heartbeats and tool/permission events'));
  console.log(chalk.dim('  • Stop              - Records session stop and permission lifecycle events'));
  console.log(chalk.dim('  • SessionStart      - Bootstraps agent state, emits model_set'));
  console.log(chalk.dim('  • UserPromptSubmit  - Clears waiting state, restarts spinner'));
  console.log(chalk.dim('  • PreCompact/Post   - Tracks compaction lifecycle'));
  console.log(chalk.dim('  • Notification      - Emits agent.waiting_started events'));
  console.log(chalk.dim('  • PermissionRequest - Surfaces permission prompts to dashboard'));
  console.log(chalk.dim('  • Caveman           - Compressed output hooks (activate with agents.caveman.enabled: true)'));
  console.log('');
  console.log(chalk.dim('When you run agents via `pan start`, they will report'));
  console.log(chalk.dim('their status in real-time to the Overdeck dashboard.\n'));
}
