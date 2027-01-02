import { execFileSync } from 'child_process';
import { prompt } from '../prompt.js';

import { loadConfigSync } from '../../lib/config-yaml.js';
import {
  ensureManagedTool,
  managedToolUsable,
  planManagedTools,
  type ManagedToolDeps,
  type ManagedToolResult,
} from '../../lib/managed-tools/install.js';
import {
  DEFAULT_OLLAMA_AGENT_MODEL,
  ensureOllamaServeRunning,
  isOllamaInstalled,
  OLLAMA_SETTINGS_PATH,
} from '../../lib/ollama.js';

/** The slice of ora's Ora that this step uses, so tests can pass a plain object. */
export interface OllamaInstallSpinner {
  text: string;
  info(message: string): unknown;
  warn(message: string): unknown;
  start(message: string): unknown;
  succeed(message: string): unknown;
}

export interface SetupOllamaOptions {
  skip?: boolean;
  spinner: OllamaInstallSpinner;
  /** False in CI and in a piped `pan install`; a prompt there would hang the install. */
  isTty: boolean;
  /** How many bytes must be downloaded for a good Ollama; 0 when nothing must. */
  downloadSize?: () => Promise<number>;
  detectInstalled?: () => Promise<boolean>;
  confirmInstall?: (bytes: number) => Promise<boolean>;
  installOllama?: (deps: Pick<ManagedToolDeps, 'onProgress'>) => Promise<ManagedToolResult>;
  confirmPull?: (model: string) => Promise<boolean>;
  pullModel?: (model: string) => Promise<void>;
}

/**
 * Get Ollama during `pan install` after a yes (PAN-8471): the pinned file of `managed-tools/pins.ts`, without a
 * password. Then, on an interactive terminal, offer the tag the local-model docs are written against. That
 * offer defaults to No for two reasons: it is an
 * 8 GB download nobody asked for mid-install, and gemma4:12b is NOT a working work-agent
 * model — PAN-1641's live E2E got zero tool calls out of it. The wording here has to stay
 * in step with configuration/local-models.mdx and sync-sources/skills/pan-install/SKILL.md,
 * so an operator is never told a model works when the audit says it does not.
 *
 * Nothing here can fail the install: a failed download or pull is a warning.
 */
export async function setupOllamaForInstall(options: SetupOllamaOptions): Promise<void> {
  const { spinner } = options;
  if (options.skip) {
    spinner.info('Skipping Ollama local-model setup (--skip-ollama)');
    return;
  }
  if (!(await haveOllama(options))) return;

  if (!options.isTty) {
    spinner.info(
      `To experiment with local models, pull one with \`ollama pull ${DEFAULT_OLLAMA_AGENT_MODEL}\` or in ${OLLAMA_SETTINGS_PATH} `
      + '(no local model has completed a work-agent task yet — see configuration/local-models).',
    );
    return;
  }

  const confirmPull = options.confirmPull ?? defaultConfirmPull;
  if (!(await confirmPull(DEFAULT_OLLAMA_AGENT_MODEL))) {
    spinner.info(`Skipped the pull. Run \`ollama pull ${DEFAULT_OLLAMA_AGENT_MODEL}\` when you want it, or use ${OLLAMA_SETTINGS_PATH}.`);
    return;
  }

  spinner.start(`Pulling ${DEFAULT_OLLAMA_AGENT_MODEL} with Ollama...`);
  try {
    await (options.pullModel ?? pullWithOllama)(DEFAULT_OLLAMA_AGENT_MODEL);
    spinner.succeed(`Pulled ${DEFAULT_OLLAMA_AGENT_MODEL}`);
  } catch {
    spinner.warn(
      `Could not pull ${DEFAULT_OLLAMA_AGENT_MODEL}. Retry with \`ollama pull ${DEFAULT_OLLAMA_AGENT_MODEL}\`, or in ${OLLAMA_SETTINGS_PATH}.`,
    );
  }
}

/** Find Ollama, or download it after a yes. False when there is none afterwards; the reason is printed. */
async function haveOllama(options: SetupOllamaOptions): Promise<boolean> {
  const { spinner } = options;
  const bytes = await (options.downloadSize ?? ollamaDownloadSize)();
  if (bytes === 0 && await (options.detectInstalled ?? isOllamaInstalled)()) {
    spinner.succeed('Ollama is installed');
    return true;
  }
  if (bytes > 0) {
    if (!options.isTty || !(await (options.confirmInstall ?? defaultConfirmInstall)(bytes))) {
      spinner.info(`Skipped Ollama. You can install it later in ${OLLAMA_SETTINGS_PATH}.`);
      return false;
    }
    spinner.start('Downloading Ollama: 0 %');
  }
  // With nothing to download this links a copy that is not on the PATH, or says that there is no build.
  const result = await (options.installOllama ?? ((deps) => ensureManagedTool('ollama', deps)))({
    onProgress: (received, total) => {
      const percent = Math.floor((received / total) * 100);
      spinner.text = percent < 100 ? `Downloading Ollama: ${percent} %` : 'Unpacking Ollama...';
    },
  });
  if (managedToolUsable(result)) {
    spinner.succeed(result.message);
    return true;
  }
  spinner.warn(
    result.status === 'unsupported' ? result.message : `${result.message}. You can try again in ${OLLAMA_SETTINGS_PATH}.`,
  );
  return false;
}

const ollamaDownloadSize = async (): Promise<number> => (await planManagedTools(['ollama'])).bytes;

async function defaultConfirmInstall(bytes: number): Promise<boolean> {
  const answer = await prompt([{
    type: 'confirm',
    name: 'install',
    message: `Install Ollama for local models now? (${downloadSizeText(bytes)} download, no password needed)`,
    default: false,
  }]);
  return Boolean(answer.install);
}

/** `1.8 GB`, or `199 MB` for the small file of a Mac. */
function downloadSizeText(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

async function defaultConfirmPull(model: string): Promise<boolean> {
  const answer = await prompt([{
    type: 'confirm',
    name: 'pull',
    message: `Pull ${model} for local-model experiments now? (about 8 GB; not yet proven as a work agent)`,
    default: false,
  }]);
  return Boolean(answer.pull);
}

/**
 * `ollama pull` needs a server, and a copy that Overdeck just installed has none yet.
 *
 * CLI-only module, so a synchronous exec is allowed here; `inherit` lets the
 * operator watch Ollama's own download progress. 30 minutes covers a slow link.
 */
async function pullWithOllama(model: string): Promise<void> {
  const { baseUrl, contextLength } = loadConfigSync().config.ollama;
  await ensureOllamaServeRunning({ baseUrl, contextLength });
  execFileSync('ollama', ['pull', model], {
    stdio: 'inherit',
    timeout: 1_800_000,
    env: { ...process.env, OLLAMA_HOST: baseUrl },
  });
}
