/**
 * What Settings → Providers → Ollama shows and does besides the install of the program (PAN-8471): which of the
 * models that the settings name are on this computer, and the download of the missing ones.
 *
 * No caller can name a model: the tags come from the config.
 */
import { loadConfigSync } from './config-yaml.js';
import type { NormalizedConfig } from './config-yaml/schema.js';
import { planManagedTools } from './managed-tools/install.js';
import {
  checkOllamaHealth,
  DEFAULT_OLLAMA_AGENT_MODEL,
  ensureOllamaServeRunning,
  isOllamaInstalled,
  OLLAMA_SETTINGS_PATH,
  stripOllamaPrefix,
} from './ollama.js';
import { configuredOllamaModels } from './ollama-usage.js';
import { runPiped, setupOutputTracker } from './piped-run.js';

const PULL_LIMIT_MS = 2 * 60 * 60_000;

export interface OllamaSetup {
  /** A good enough Ollama is there, so nothing must be downloaded for it. */
  installed: boolean;
  /** What an install would download; null when nothing. */
  downloadBytes: number | null;
  reachable: boolean;
  version: string | null;
  /** All are `present: false` while the server does not answer. */
  models: { tag: string; present: boolean }[];
}

/** The tags that the config names, or the one of the docs when it names none. */
function wantedTags(config: NormalizedConfig): string[] {
  const tags = configuredOllamaModels(config).map(stripOllamaPrefix);
  return tags.length > 0 ? tags : [DEFAULT_OLLAMA_AGENT_MODEL];
}

export async function readOllamaSetup(): Promise<OllamaSetup> {
  const { config } = loadConfigSync();
  const tags = wantedTags(config);
  const [{ bytes }, answers] = await Promise.all([
    planManagedTools(['ollama']),
    Promise.all(tags.map((tag) => checkOllamaHealth(tag, config.ollama.baseUrl))),
  ]);
  return {
    installed: bytes === 0 && await isOllamaInstalled(),
    downloadBytes: bytes || null,
    reachable: answers.every(({ endpointReachable }) => endpointReachable),
    version: answers[0]!.version ?? null,
    models: tags.map((tag, index) => ({ tag, present: answers[index]!.modelPresent })),
  };
}

/** Start the server when none answers, then pull each wanted model that is not there. */
export async function downloadOllamaModels(onLine: (line: string) => void): Promise<void> {
  if (!(await isOllamaInstalled())) throw new Error(`Ollama is not installed. Install it in ${OLLAMA_SETTINGS_PATH}.`);
  const { config } = loadConfigSync();
  const { baseUrl, contextLength } = config.ollama;
  await ensureOllamaServeRunning({ baseUrl, contextLength });
  for (const tag of wantedTags(config)) {
    if (!(await checkOllamaHealth(tag, baseUrl)).modelPresent) await pullModel(tag, baseUrl, onLine);
  }
}

async function pullModel(tag: string, baseUrl: string, onLine: (line: string) => void): Promise<void> {
  const output = setupOutputTracker();
  onLine(tag);
  const code = await runPiped('ollama', ['pull', tag], {
    onLine: (line) => {
      output.line(line);
      // Ollama redraws a progress bar with cursor codes; of that, only the two sizes can be read.
      const sizes = line.match(/([\d.]+ [KMGT]?B)\/\s*([\d.]+ [KMGT]?B)/);
      if (sizes) onLine(`${tag}: ${sizes[1]} of ${sizes[2]}`);
    },
    timeoutMs: PULL_LIMIT_MS,
    timeoutLine: `The download of ${tag} took more than 2 hours.`,
    env: { ...process.env, OLLAMA_HOST: baseUrl },
  });
  if (code !== 0) throw new Error(output.failure() || `Ollama could not download ${tag}.`);
}
