import { exitCli } from '../exit.js';
import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import inquirer from 'inquirer';
import { execFileSync, execSync } from 'child_process';
import { existsSync, mkdirSync, copyFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import {
  OVERDECK_HOME,
  INIT_DIRS,
  CERTS_DIR,
  TRAEFIK_DIR,
  TRAEFIK_DYNAMIC_DIR,
  TRAEFIK_CERTS_DIR,
  SKILLS_DIR,
  SYNC_SOURCES,
} from '../../lib/paths.js';
import { getDefaultConfig, saveConfig, loadConfigSync } from '../../lib/config.js';
import { loadConfigSync as loadYamlConfig } from '../../lib/config-yaml.js';
import { ensureSemgrepInstalled, formatSemgrepInstallOutcome, SEMGREP_VERSION } from '../../lib/semgrep/install.js';
import { installIsolationPrerequisites } from '../../lib/isolation-prereqs/step.js';
import { ensureBrowserEngineStep } from '../../lib/browser/engine-install-step.js';
import { ensureAgentIsolationEnabledExplicit } from '../../lib/agent-isolation/explicit-default.js';
import { Effect } from 'effect';
import { detectPlatform } from '../../lib/platform.js';
import { detectDnsSyncMethod, ensureBaseDomain, syncDnsToWindows } from '../../lib/dns.js';
import { generateOverdeckTraefikConfig, cleanupTemplateFiles, ensureProjectCerts, generateTlsConfig, migrateTraefikCompose } from '../../lib/traefik.js';
import { refreshCache, syncStatusline } from '../../lib/sync.js';
import { ensureGlobalLayer } from '../../lib/context-layers/index.js';
import { setupHooksCommand } from './setup/hooks.js';
import { runJqAndHooksStep } from './install-jq.js';
import { describeJqState, probeJq, type JqState } from '../../lib/prereqs/jq.js';
import { installTtsDaemonDependencies } from '../../lib/tts-daemon.js';
import { ensureHerdr } from '../../lib/herdr-setup/ensure.js';
import { readHerdrVersion } from '../../lib/herdr-setup/binary.js';
import { hostTerminalBackendName, probeHerdrAvailability } from '../../lib/terminal-backends/select.js';
import type { TerminalBackendName } from '../../lib/terminal-backends/types.js';
import { renderHerdrReport } from '../herdr-report.js';
import { setupOllamaForInstall } from './install-ollama.js';
import { setupFileManagerIntegrationForInstall } from './install-file-manager.js';
import { setupGitHubForInstall } from './install-github.js';
import { codingAgentPrereq, evaluatePrereqGate, forgivenPrereqNames, type PrereqResult } from './install-prereqs.js';
import { checkCodingAgents } from '../../lib/coding-agent-readiness.js';
import { writePanCliShims } from '../../lib/pan-cli-shim.js';
import { ensurePanOnShellPath } from '../../lib/pan-shell-path.js';
import { logPanShellPath } from '../pan-path-step.js';

/** PAN-2630/PAN-7056: writes the pan/overdeck PATH shim, then adds it to the shell's own PATH. */
export async function installPanCliShimStep(deps: {
  write: typeof writePanCliShims;
  ensurePath: typeof ensurePanOnShellPath;
  log: (line: string) => void;
}): Promise<void> {
  const result = await deps.write();
  if (result.status === 'written') {
    deps.log(chalk.green(`✓ pan shim written to ${result.dir}`));
    try {
      logPanShellPath(await deps.ensurePath(), deps.log);
    } catch (err) {
      deps.log(chalk.yellow(`pan PATH setup failed: ${err instanceof Error ? err.message : String(err)}`));
    }
    return;
  }
  const reason = result.status === 'missing-bundle' ? `CLI bundle missing at ${result.bundle}` : result.message;
  deps.log(chalk.yellow(`pan shim not written: ${reason}`));
}

export function registerInstallCommand(program: Command): void {
  program
    .command('install')
    .description('Install Overdeck prerequisites')
    .option('--check', 'Check prerequisites only')
    .option('--minimal', 'Skip Traefik and mkcert (use port-based routing)')
    .option('--skip-mkcert', 'Skip mkcert/HTTPS setup')
    .option('--skip-docker', 'Skip Docker network setup')
    .option('--skip-moonshine', 'Skip Moonshine voice sidecar build (AutoPreso + Voice STT will not work without it)')
    .option('--skip-tts-daemon', 'Skip Qwen TTS daemon venv install (CUDA torch download is large)')
    .option('--skip-herdr', 'Skip Herdr terminal backend install/verify (tmux-only hosts)')
    .option('--skip-ollama', 'Skip Ollama local-model detection and optional gemma4:12b pull')
    .option('--file-manager-integration', 'Add "Open in Overdeck" to the file manager\'s right-click menu without asking')
    .option('--skip-file-manager-integration', 'Neither ask about nor add the file-manager integration')
    .option('--skip-github', 'Do not offer to connect GitHub')
    .action(installCommand);
}

interface InstallOptions {
  check?: boolean;
  minimal?: boolean;
  skipMkcert?: boolean;
  skipDocker?: boolean;
  skipMoonshine?: boolean;
  skipTtsDaemon?: boolean;
  skipHerdr?: boolean;
  skipOllama?: boolean;
  fileManagerIntegration?: boolean;
  skipFileManagerIntegration?: boolean;
  skipGithub?: boolean;
}

// Effect.runSync(detectPlatform()) is now in src/lib/platform.ts

/**
 * Recursively copy directory contents
 */
function copyDirectoryRecursive(source: string, dest: string): void {
  if (!existsSync(source)) {
    throw new Error(`Source directory not found: ${source}`);
  }

  mkdirSync(dest, { recursive: true });

  const entries = readdirSync(source);
  for (const entry of entries) {
    const sourcePath = join(source, entry);
    const destPath = join(dest, entry);
    const stat = statSync(sourcePath);

    if (stat.isDirectory()) {
      copyDirectoryRecursive(sourcePath, destPath);
    } else {
      copyFileSync(sourcePath, destPath);
    }
  }
}

function checkCommand(cmd: string): boolean {
  try {
    execSync(`which ${cmd}`, { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/** The `herdr` binary as the launch path's probe sees it (PAN-3956). */
interface HerdrPrereq {
  readonly binary: string | null;
  readonly version: string | null;
}

async function probeHerdrPrereq(): Promise<HerdrPrereq> {
  const { binary } = await probeHerdrAvailability();
  return { binary, version: binary ? await readHerdrVersion(binary) : null };
}

/** PAN-6202: a failed readiness check reports, never aborts install (the line is forgiven). */
function codingAgentPrereqSafe(): Promise<PrereqResult> {
  return checkCodingAgents().then(codingAgentPrereq, (error: unknown) => ({
    name: 'Coding agent',
    passed: false,
    message: `could not be checked (${error instanceof Error ? error.message : String(error)})`,
  }));
}

function checkPrerequisites(
  herdr: HerdrPrereq,
  backend: TerminalBackendName,
  codingAgent: PrereqResult,
  jq: JqState,
): { results: PrereqResult[]; allPassed: boolean; warnings: string[] } {
  const results: PrereqResult[] = [];

  // Node.js
  const nodeVersion = process.version;
  const nodeMajor = parseInt(nodeVersion.slice(1).split('.')[0]);
  results.push({
    name: 'Node.js',
    passed: nodeMajor >= 18,
    message: nodeMajor >= 18 ? `v${nodeVersion}` : `v${nodeVersion} (need v18+)`,
    fix: 'Install Node.js 18+ from https://nodejs.org',
  });

  // Git
  const hasGit = checkCommand('git');
  results.push({
    name: 'Git',
    passed: hasGit,
    message: hasGit ? 'installed' : 'not found',
    fix: 'Install git from your package manager',
  });

  // Docker
  const hasDocker = checkCommand('docker');
  let dockerRunning = false;
  if (hasDocker) {
    try {
      execSync('docker info', { stdio: 'pipe' });
      dockerRunning = true;
    } catch {}
  }
  results.push({
    name: 'Docker',
    passed: dockerRunning,
    message: dockerRunning ? 'running' : hasDocker ? 'not running' : 'not found',
    fix: hasDocker ? 'Start Docker Desktop or docker service' : 'Install Docker',
  });

  // tmux
  const hasTmux = checkCommand('tmux');
  results.push({
    name: 'tmux',
    passed: hasTmux,
    message: hasTmux ? 'installed' : 'not found',
    fix: 'apt install tmux / brew install tmux',
  });

  // mkcert (optional but recommended - will be auto-installed)
  const hasMkcert = checkCommand('mkcert');
  results.push({
    name: 'mkcert',
    passed: hasMkcert,
    message: hasMkcert ? 'installed' : 'not found (will auto-install)',
    fix: 'Download from https://github.com/FiloSottile/mkcert/releases',
  });

  // jq (PAN-6656): installed by the jq step below; same wording as pan doctor.
  const jqLine = describeJqState(jq);
  results.push({ name: 'jq', passed: jqLine.ok, message: jqLine.message, fix: jqLine.fix });

  // ttyd (web terminal for planning sessions)
  const hasTtyd = checkCommand('ttyd') || existsSync(join(homedir(), 'bin', 'ttyd'));
  results.push({
    name: 'ttyd',
    passed: hasTtyd,
    message: hasTtyd ? 'installed' : 'not found',
    fix: 'brew install ttyd / Download from https://github.com/tsl0922/ttyd/releases',
  });

  // ast-grep (AST-based code search)
  const hasAstGrep = checkCommand('sg');
  results.push({
    name: 'ast-grep',
    passed: hasAstGrep,
    message: hasAstGrep ? 'installed' : 'not found (will auto-install)',
    fix: 'npm install -g @ast-grep/cli',
  });

  // Herdr (default terminal backend — auto-installed by Step 5e, PAN-3956)
  results.push({
    name: 'Herdr',
    passed: herdr.binary !== null,
    message: herdr.binary ? (herdr.version ?? 'installed') : 'not found (will auto-install)',
    fix: 'curl -fsSL https://herdr.dev/install.sh | sh',
  });

  results.push(codingAgent); // PAN-6202: forgiven — warns, never fails the gate

  return { results, ...evaluatePrereqGate(results, backend) };
}

function printPrereqStatus(
  prereqs: { results: PrereqResult[]; allPassed: boolean; warnings: string[] },
  backend: TerminalBackendName,
): void {
  console.log(chalk.bold('Prerequisites:\n'));

  const forgiven = new Set(forgivenPrereqNames(backend));
  for (const result of prereqs.results) {
    const icon = result.passed ? chalk.green('✓') : forgiven.has(result.name) ? chalk.yellow('⚠') : chalk.red('✗');
    const msg = result.passed ? chalk.dim(result.message) : chalk.yellow(result.message);
    console.log(`  ${icon} ${result.name}: ${msg}`);
    if (!result.passed && result.fix) {
      console.log(`    ${chalk.dim('→ ' + result.fix)}`);
    }
  }
  console.log('');

  for (const warning of prereqs.warnings) {
    console.log(chalk.yellow(`  ⚠ ${warning}`));
  }
  if (prereqs.warnings.length > 0) console.log('');
}

async function installCommand(options: InstallOptions): Promise<void> {
  console.log(chalk.bold('\nOverdeck Installation\n'));

  const plat = await Effect.runPromise(detectPlatform());
  console.log(`Platform: ${chalk.cyan(plat)}\n`);

  // Step 1: Check prerequisites
  const backend = await hostTerminalBackendName();
  const prereqs = checkPrerequisites(await probeHerdrPrereq(), backend, await codingAgentPrereqSafe(), await probeJq());

  if (options.check) {
    printPrereqStatus(prereqs, backend);
    return exitCli(prereqs.allPassed ? 0 : 1);
  }

  printPrereqStatus(prereqs, backend);

  if (!prereqs.allPassed) {
    console.log(chalk.red('Fix prerequisites above before continuing.'));
    console.log(chalk.dim('Tip: Run with --minimal to skip optional components'));
    return exitCli(1);
  }

  // Step 2: Initialize directories
  const spinner = ora('Initializing Overdeck directories...').start();
  for (const dir of INIT_DIRS) {
    mkdirSync(dir, { recursive: true });
  }
  spinner.succeed('Directories initialized');

  // Step 2b: Refresh cache — copy all skills/agents/rules from repo to ~/.overdeck/
  spinner.start('Refreshing skill cache...');
  try {
    const cacheResult = refreshCache();
    const parts = [];
    if (cacheResult.skills.copied > 0) parts.push(`${cacheResult.skills.copied} skills`);
    if (cacheResult.agents.copied > 0) parts.push(`${cacheResult.agents.copied} agents`);
    if (cacheResult.rules.copied > 0) parts.push(`${cacheResult.rules.copied} rules`);
    spinner.succeed(`Cache refreshed: ${parts.length > 0 ? parts.join(', ') : 'up to date'}`);
  } catch (error) {
    spinner.warn(`Failed to refresh cache: ${error}`);
  }

  // Step 2c: Seed the global context layer (PAN-1201). `pan sync` renders it
  // into ~/.claude/CLAUDE.md; seed it here so it exists right after install.
  try {
    if (ensureGlobalLayer()) {
      console.log(chalk.dim('  Seeded ~/.overdeck/context/global.md (starter template)'));
    }
  } catch {
    // Non-fatal — `pan sync` / `pan context edit` will seed it later.
  }

  // Step 2d (PAN-6656): jq, then the Claude Code hooks only when jq is usable; never aborts install.
  await runJqAndHooksStep({ spinner, setupHooks: () => setupHooksCommand() });

  await installPanCliShimStep({
    write: writePanCliShims,
    ensurePath: ensurePanOnShellPath,
    log: (line) => console.log(line),
  });

  // Claude Code reads statusLine from ~/.claude/settings.json at conversation
  // launch. Provision it during install as well as sync so a first conversation
  // immediately shows model, context-window, cost, and subscription usage.
  spinner.start('Installing Claude Code statusline...');
  const statusline = syncStatusline();
  if (statusline.errors.length > 0) {
    spinner.warn(`Claude Code statusline installation had errors: ${statusline.errors.join('; ')}`);
  } else if (statusline.synced.includes('claude')) {
    spinner.succeed('Claude Code statusline installed (context and usage limits enabled)');
  } else {
    spinner.warn('Claude Code statusline source was unavailable; run pan sync after installation');
  }

  // Step 3: Docker network
  if (!options.skipDocker) {
    spinner.start('Creating Docker network...');
    try {
      execSync('docker network create overdeck 2>/dev/null || true', { stdio: 'pipe' });
      spinner.succeed('Docker network ready');
    } catch (error) {
      spinner.warn('Docker network setup failed (may already exist)');
    }
  }

  // Step 4: mkcert setup (auto-install if missing)
  if (!options.skipMkcert && !options.minimal) {
    let hasMkcert = checkCommand('mkcert');
    if (!hasMkcert) {
      spinner.start('Installing mkcert...');
      try {
        const plat = await Effect.runPromise(detectPlatform());
        if (plat === 'darwin') {
          execSync('brew install mkcert', { stdio: 'pipe', timeout: 120000 });
          spinner.succeed('mkcert installed via Homebrew');
        } else {
          const binDir = join(homedir(), '.local', 'bin');
          mkdirSync(binDir, { recursive: true });
          const mkcertPath = join(binDir, 'mkcert');
          const arch = process.arch === 'x64' ? 'amd64' : process.arch;
          execSync(`curl -sL "https://github.com/FiloSottile/mkcert/releases/latest/download/mkcert-v1.4.4-linux-${arch}" -o "${mkcertPath}" && chmod +x "${mkcertPath}"`, {
            stdio: 'pipe',
            timeout: 60000,
          });
          spinner.succeed(`mkcert installed to ${mkcertPath}`);
        }
        hasMkcert = checkCommand('mkcert');
      } catch {
        spinner.warn('mkcert auto-install failed - install manually from https://github.com/FiloSottile/mkcert/releases');
      }
    }
    if (hasMkcert) {
      spinner.start('Setting up mkcert CA...');
      try {
        execSync('mkcert -install', { stdio: 'pipe' });
        spinner.succeed('mkcert CA installed');

        // Generate wildcard certificates
        spinner.start('Generating wildcard certificates...');
        const traefikCertFile = join(TRAEFIK_CERTS_DIR, '_wildcard.overdeck.localhost.pem');
        const traefikKeyFile = join(TRAEFIK_CERTS_DIR, '_wildcard.overdeck.localhost-key.pem');

        execSync(
          `mkcert -cert-file "${traefikCertFile}" -key-file "${traefikKeyFile}" "overdeck.localhost" "*.overdeck.localhost" "*.localhost" localhost 127.0.0.1 ::1`,
          { stdio: 'pipe' }
        );

        // Also copy to legacy certs directory for backwards compatibility
        const legacyCertFile = join(CERTS_DIR, 'localhost.pem');
        const legacyKeyFile = join(CERTS_DIR, 'localhost-key.pem');
        copyFileSync(traefikCertFile, legacyCertFile);
        copyFileSync(traefikKeyFile, legacyKeyFile);

        spinner.succeed('Wildcard certificates generated (*.overdeck.localhost, *.localhost)');

        // Generate certs for registered projects and build tls.yml
        const generatedDomains = ensureProjectCerts();
        for (const domain of generatedDomains) {
          spinner.succeed(`Generated wildcard cert for *.${domain}`);
        }
        if (generateTlsConfig()) {
          spinner.succeed('TLS config generated (tls.yml)');
        }
      } catch (error) {
        spinner.warn('mkcert setup failed (HTTPS may not work)');
      }
    } else {
      spinner.info('Skipping mkcert (not installed)');
    }
  }

  // Step 5: Install ttyd (web terminal for planning sessions)
  const hasTtyd = checkCommand('ttyd') || existsSync(join(homedir(), 'bin', 'ttyd'));
  if (!hasTtyd) {
    spinner.start('Installing ttyd (web terminal)...');
    try {
      const binDir = join(homedir(), 'bin');
      mkdirSync(binDir, { recursive: true });
      const ttydPath = join(binDir, 'ttyd');

      // Determine platform and download appropriate binary
      const plat = await Effect.runPromise(detectPlatform());
      let downloadUrl = '';
      if (plat === 'darwin') {
        // macOS - try homebrew first
        try {
          execSync('brew install ttyd', { stdio: 'pipe' });
          spinner.succeed('ttyd installed via Homebrew');
        } catch {
          spinner.warn('ttyd installation failed - install manually: brew install ttyd');
        }
      } else {
        // Linux/WSL - download binary
        downloadUrl = 'https://github.com/tsl0922/ttyd/releases/latest/download/ttyd.x86_64';
        try {
          execSync(`curl -sL "${downloadUrl}" -o "${ttydPath}" && chmod +x "${ttydPath}"`, {
            stdio: 'pipe',
            timeout: 60000,
          });
          spinner.succeed(`ttyd installed to ${ttydPath}`);
        } catch (error) {
          spinner.warn('ttyd download failed - install manually from https://github.com/tsl0922/ttyd/releases');
        }
      }
    } catch (error) {
      spinner.warn('ttyd installation failed (planning sessions will not work)');
    }
  } else {
    spinner.info('ttyd already installed');
  }

  // Step 5c: Install ast-grep (AST-based code search)
  const hasAstGrepNow = checkCommand('sg');
  if (!hasAstGrepNow) {
    spinner.start('Installing ast-grep...');
    try {
      const plat = await Effect.runPromise(detectPlatform());
      if (plat === 'darwin') {
        try {
          execSync('brew install ast-grep', { stdio: 'pipe', timeout: 120000 });
          spinner.succeed('ast-grep installed via Homebrew');
        } catch {
          execSync('npm install -g @ast-grep/cli', { stdio: 'pipe', timeout: 120000 });
          spinner.succeed('ast-grep installed via npm');
        }
      } else {
        execSync('npm install -g @ast-grep/cli', { stdio: 'pipe', timeout: 120000 });
        spinner.succeed('ast-grep installed via npm');
      }
    } catch (error) {
      spinner.warn('ast-grep installation failed — install manually: npm install -g @ast-grep/cli');
    }
  } else {
    spinner.info('ast-grep already installed');
  }

  // Step 5d: Semgrep (opt-in, PAN-4585). Nothing runs, installs or prints when
  // security.semgrep.enabled is false.
  if (loadYamlConfig().config.security.semgrep.enabled) {
    spinner.start(`Verifying Semgrep ${SEMGREP_VERSION}...`);
    const { level, text } = formatSemgrepInstallOutcome(await ensureSemgrepInstalled());
    spinner[level](text);
  }

  // Step 5e: Herdr — the default terminal backend (PAN-3956). Binary from
  // herdr.dev, resume_agents_on_restore = false, the session server, and the
  // pilot integrations. Never restarts a running session server.
  spinner.start('Installing and verifying Herdr terminal backend...');
  try {
    renderHerdrReport(spinner, await ensureHerdr({ mode: 'install', skip: options.skipHerdr }));
  } catch (error) {
    spinner.fail(`Herdr setup failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Step 5f: Ollama — detection and guidance for local-GPU agents (PAN-1641).
  // Never fails the install; never runs an installer on the operator's behalf.
  await setupOllamaForInstall({
    skip: options.skipOllama,
    platform: await Effect.runPromise(detectPlatform()),
    spinner,
    isTty: Boolean(process.stdin.isTTY),
  });

  // Step 5g: right-click "Open in Overdeck" (PAN-5349). Opt-in; never fails the install.
  await setupFileManagerIntegrationForInstall({
    skip: options.skipFileManagerIntegration,
    force: options.fileManagerIntegration,
    isTty: Boolean(process.stdin.isTTY),
    spinner,
  });

  // Step 5d: Build Moonshine voice sidecar (AutoPreso + Voice STT)
  // Linux x64 only — the build script enforces this. Skip silently on other platforms.
  if (options.skipMoonshine) {
    spinner.info('Skipping Moonshine sidecar build (--skip-moonshine)');
  } else if (process.platform === 'linux' && process.arch === 'x64') {
    const repoRoot = process.cwd();
    const moonshineBin = join(repoRoot, 'packages', 'moonshine-linux-x64', 'bin', 'moonshine-sidecar');
    if (existsSync(moonshineBin)) {
      spinner.info('Moonshine sidecar already built (delete packages/moonshine-linux-x64/bin/moonshine-sidecar to rebuild)');
    } else {
      const hasPython = checkCommand('python3');
      if (!hasPython) {
        spinner.warn('python3 not found — skipping Moonshine sidecar build (install python3 then run `npm run build:sidecar`)');
      } else {
        spinner.start('Building Moonshine voice sidecar (creates venv + pyinstaller bundle, ~2-3 min on first run)...');
        try {
          execSync('npm run build:sidecar', { stdio: 'pipe', timeout: 600000, cwd: repoRoot });
          spinner.succeed('Moonshine sidecar built (AutoPreso + Voice STT ready)');
        } catch (error) {
          spinner.warn('Moonshine sidecar build failed — AutoPreso and Voice STT will not work. Re-run: npm run build:sidecar');
        }
      }
    }
  } else {
    spinner.info(`Skipping Moonshine sidecar build (platform=${process.platform}/${process.arch}, only linux/x64 supported)`);
  }

  if (options.skipTtsDaemon) {
    spinner.info('Skipping Qwen TTS daemon install (--skip-tts-daemon)');
  } else {
    spinner.start('Installing Qwen TTS daemon dependencies (creates venv, CUDA torch download is large)...');
    const result = await installTtsDaemonDependencies();
    if (result.status === 'installed') {
      spinner.succeed(result.message);
    } else if (result.status === 'skipped') {
      spinner.info(result.reason);
    } else {
      spinner.warn(`Qwen TTS daemon install failed: ${result.reason}`);
    }
  }

  // Step 6: Setup Traefik configuration
  if (!options.minimal) {
    spinner.start('Setting up Traefik configuration...');

    try {
      // Copy static Traefik files (docker-compose.yml, traefik.yml, certs)
      // Only copy if files don't already exist
      if (!existsSync(join(TRAEFIK_DIR, 'docker-compose.yml'))) {
        copyDirectoryRecursive(SYNC_SOURCES.traefikTemplates, TRAEFIK_DIR);
        // Remove .template files from runtime dir (they stay in source only)
        cleanupTemplateFiles();
        spinner.succeed('Traefik configuration created from templates');
      } else {
        spinner.info('Traefik static config already exists (skipping)');
      }

      // Always regenerate overdeck.yml from template to pick up config changes
      if (generateOverdeckTraefikConfig()) {
        spinner.succeed('Traefik dynamic config generated (overdeck.yml)');
      }

      // Always regenerate tls.yml from discovered certs
      if (generateTlsConfig()) {
        spinner.succeed('TLS config generated (tls.yml)');
      }

      if (migrateTraefikCompose()) {
        spinner.info('Migrated Traefik compose file (external network, ports on the configured bind address)');
      }
    } catch (error) {
      spinner.fail(`Failed to set up Traefik configuration: ${error}`);
      console.log(chalk.yellow('You can set up Traefik manually later'));
    }
  }

  // Step 7: Create or update config file
  const configFile = join(OVERDECK_HOME, 'config.toml');
  const configExists = existsSync(configFile);

  if (!configExists) {
    spinner.start('Creating default config...');
  } else {
    spinner.start('Updating config with new settings...');
  }

  // Load existing config (or defaults if none exists)
  const config = configExists ? loadConfigSync() : getDefaultConfig();

  // Configure Traefik based on minimal flag (always update this section)
  if (options.minimal) {
    config.traefik = {
      enabled: false,
    };
  } else {
    const dnsMethod = config.traefik?.dns_sync_method || detectDnsSyncMethod();
    // Only set traefik config if not already configured, or if it was disabled
    if (!config.traefik || !config.traefik.enabled) {
      config.traefik = {
        enabled: true,
        dashboard_port: 8080,
        domain: 'overdeck.localhost',
        dns_sync_method: dnsMethod,
      };
    } else if (!config.traefik.dns_sync_method) {
      // Backfill dns_sync_method on existing installs
      config.traefik.dns_sync_method = dnsMethod;
    }
  }

  // Step 7b: Shadow mode configuration
  spinner.stop();
  console.log('');
  console.log(chalk.bold('Shadow Mode Configuration'));
  console.log(chalk.dim('Shadow mode tracks issue status locally without modifying the tracker.'));
  console.log('');

  const { shadowModeChoice } = await inquirer.prompt([{
    type: 'list',
    name: 'shadowModeChoice',
    message: 'How should Overdeck interact with issue trackers?',
    choices: [
      { name: 'Normal - Update issue status in tracker (default)', value: 'normal' },
      { name: 'Shadow - Track status locally, don\'t modify tracker', value: 'shadow' },
      { name: 'Ask per-project - Configure each project separately', value: 'ask' },
    ],
    default: 'normal',
  }]);

  if (shadowModeChoice === 'shadow') {
    config.shadow.enabled = true;
    console.log(chalk.cyan('👻 Shadow mode enabled globally'));
  } else if (shadowModeChoice === 'normal') {
    config.shadow.enabled = false;
  }
  // For 'ask', we leave the default (false) and let projects configure it

  // Per-tracker shadow configuration
  if (shadowModeChoice !== 'shadow') {
    console.log('');
    const { configurePerTracker } = await inquirer.prompt([{
      type: 'confirm',
      name: 'configurePerTracker',
      message: 'Configure shadow mode per tracker?',
      default: false,
    }]);

    if (configurePerTracker) {
      const trackers = ['linear', 'github', 'gitlab', 'rally'];
      for (const tracker of trackers) {
        const { enableShadow } = await inquirer.prompt([{
          type: 'confirm',
          name: 'enableShadow',
          message: `Enable shadow mode for ${tracker}?`,
          default: false,
        }]);
        config.shadow.trackers[tracker as keyof typeof config.shadow.trackers] = enableShadow;
      }
    }
  }

  spinner.start('Saving configuration...');
  saveConfig(config);
  spinner.succeed(configExists ? 'Config updated' : 'Config created');

  // Regenerate Traefik dynamic config now that config is saved
  if (config.traefik?.enabled) {
    generateOverdeckTraefikConfig();
  }

  // Ensure base domain DNS entry
  if (config.traefik?.enabled) {
    const domain = config.traefik.domain || 'overdeck.localhost';
    const dnsMethod = config.traefik.dns_sync_method || detectDnsSyncMethod();
    spinner.start(`Setting up DNS for ${domain}...`);
    if (ensureBaseDomain(dnsMethod, domain)) {
      // If using wsl2hosts, also trigger a sync to Windows
      if (dnsMethod === 'wsl2hosts') {
        await syncDnsToWindows();
      }
      spinner.succeed(`DNS entry added: ${domain} (method: ${dnsMethod})`);
    } else {
      spinner.warn(`Could not add DNS entry for ${domain}. You may need to add it manually.`);
    }
  }

  // PAN-6196: Settings never shows an implicit default, so write agents.isolation.enabled when absent.
  await ensureAgentIsolationEnabledExplicit();
  await ensureBrowserEngineStep('install', spinner); // PAN-6336
  // Agent-isolation prerequisites on Linux (PAN-6073). It may ask for sudo, so it runs
  // after everything else; a declined or interrupted sudo leaves the rest of the install done.
  await installIsolationPrerequisites('install', spinner);
  // PAN-6896: optional, and it can wait for the user on GitHub, so it comes last. Never fails the install.
  await setupGitHubForInstall({ skip: options.skipGithub, isTty: Boolean(process.stdin.isTTY), spinner });

  // Done!
  console.log('');
  console.log(chalk.green.bold('Installation complete!'));
  console.log('');
  console.log(chalk.bold('Next steps:'));

  if (!options.minimal) {
    console.log(`  1. Run ${chalk.cyan('pan up')} to start Traefik and dashboard (auto-syncs skills)`);
    console.log(`  2. Access dashboard at ${chalk.cyan(`https://${config.traefik?.domain || 'overdeck.localhost'}`)}`);
  } else {
    console.log(`  1. Run ${chalk.cyan('pan up')} to start the dashboard (auto-syncs skills)`);
    console.log(`  2. Access dashboard at ${chalk.cyan(`http://localhost:${config.dashboard.port}`)}`);
  }

  console.log(`  4. Create a workspace with ${chalk.cyan('pan workspace create <issue-id>')}`);
  console.log(chalk.dim('  Knowledge viewer installs on first use via pan knowledge open.'));
  console.log('');
}
