/**
 * Host prerequisite detection for the dashboard setup checklist (PAN-774).
 *
 * Overdeck drives host tools — tmux sessions, coding-agent CLIs, git — that
 * no install flavor bundles (the desktop app ships only the dashboard). The
 * checks and harness launchers share one executable resolver so a GUI-started
 * dashboard with a minimal PATH cannot accept or reject a harness differently
 * from the process it later launches. Served by GET /api/prerequisites and
 * rendered by the frontend SetupChecklistBanner.
 *
 * Detection resolves an absolute executable path before running its version
 * probe. Install hints are copyable commands, not actions. The installs Overdeck
 * runs itself, for tools that need no elevated rights, are in
 * `setup-installer.ts` (PAN-6557).
 */

import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';

import { CODEX_CLI_INSTALL_COMMAND } from './codex/model-floors.js';
import {
  resolveExecutableDetailed,
  resolveHarnessBinaryDetailed,
  type ExecutableResolution,
} from './harness-binary.js';
import { hostTerminalBackendName } from './terminal-backends/select.js';
import type { TerminalBackendName } from './terminal-backends/types.js';

const execFileAsync = promisify(execFile);
const OVERDECK_GETS_IT = 'Overdeck gets this by itself. Restart Overdeck to try again.';
const PI_INSTALL_COMMAND = 'npm install -g @earendil-works/pi-coding-agent';

export interface PrerequisiteInstallHints {
  linux: string;
  mac: string;
  /** Null: Overdeck does not use the tool on Windows, so the report there has no row for it (PAN-8131). */
  win: string | null;
}

export interface PrerequisiteDefinition {
  id: string;
  name: string;
  required: boolean;
  purpose: string;
  versionArgs: string[];
  install: PrerequisiteInstallHints;
}

export interface PrerequisiteCheck extends Omit<PrerequisiteDefinition, 'versionArgs'> {
  found: boolean;
  version: string | null;
}

export interface PrerequisitesReport {
  platform: NodeJS.Platform;
  allRequiredFound: boolean;
  checks: PrerequisiteCheck[];
}

export interface SetupDiagnosticsReport {
  schemaVersion: 1;
  markdown: string;
}

export const PREREQUISITES: readonly PrerequisiteDefinition[] = [
  {
    id: 'opencode', name: 'OpenCode', required: false,
    purpose: 'Runs OpenCode agents and conversations with Go and Zen',
    versionArgs: ['--version'],
    install: {
      linux: 'npm install -g opencode-ai@latest',
      mac: 'brew install anomalyco/tap/opencode',
      win: 'npm install -g opencode-ai@latest',
    },
  },
  {
    id: 'tmux',
    name: 'tmux',
    required: true, // overridden per host backend by requiredFor()
    purpose: 'Plain terminals (the terminal drawer); hosts agents when terminal.backend is tmux',
    versionArgs: ['-V'],
    install: {
      linux: 'sudo apt install tmux',
      mac: 'brew install tmux',
      win: null,
    },
  },
  {
    id: 'herdr',
    name: 'Herdr',
    required: true, // overridden per host backend by requiredFor()
    purpose: 'Hosts agent and conversation terminal sessions (the default terminal backend)',
    versionArgs: ['--version'],
    install: {
      linux: 'pan install',
      mac: 'pan install',
      win: OVERDECK_GETS_IT,
    },
  },
  {
    id: 'git',
    name: 'git',
    required: true,
    purpose: 'Projects, workspaces, and branch operations',
    versionArgs: ['--version'],
    install: {
      linux: 'sudo apt install git',
      mac: 'xcode-select --install',
      win: OVERDECK_GETS_IT,
    },
  },
  {
    id: 'node',
    name: 'Node.js',
    required: true,
    purpose: 'Runs the Overdeck CLI, the dashboard and the PTY supervisor',
    versionArgs: ['--version'],
    install: {
      linux: 'Install Node 22+ from https://nodejs.org (or via nvm)',
      mac: 'brew install node@22',
      win: OVERDECK_GETS_IT,
    },
  },
  {
    id: 'claude',
    name: 'Claude Code',
    required: false,
    purpose: 'Claude Code coding agent — runs agents and conversations on Anthropic models',
    versionArgs: ['--version'],
    install: {
      linux: 'curl -fsSL https://claude.ai/install.sh | bash',
      mac: 'curl -fsSL https://claude.ai/install.sh | bash',
      win: 'npm install -g @anthropic-ai/claude-code',
    },
  },
  {
    id: 'jq',
    name: 'jq',
    required: false,
    purpose: "Powers Overdeck's Claude Code hooks (auto-approve, live status, cost tracking)",
    versionArgs: ['--version'],
    install: {
      // PAN-6656: pan install installs a checksum-verified jq into ~/.overdeck/cli-bin.
      linux: 'pan install',
      mac: 'pan install',
      win: null,
    },
  },
  {
    id: 'gh',
    name: 'GitHub CLI',
    required: false,
    purpose: 'GitHub issue tracking and PR/CI status integration',
    versionArgs: ['--version'],
    install: {
      linux: 'sudo apt install gh',
      mac: 'brew install gh',
      win: 'https://cli.github.com',
    },
  },
  {
    id: 'bun',
    name: 'Bun',
    required: false,
    purpose: 'Workspace installs for Bun-based projects (bun.lock / package_manager: bun)',
    versionArgs: ['--version'],
    install: {
      linux: 'curl -fsSL https://bun.sh/install | bash',
      mac: 'curl -fsSL https://bun.sh/install | bash',
      win: 'powershell -c "irm bun.sh/install.ps1 | iex"',
    },
  },
  {
    id: 'docker',
    name: 'Docker',
    required: false,
    // Traefik (the overdeck.localhost HTTPS proxy) runs as a Docker container,
    // so it needs no host install of its own — Docker is its prerequisite.
    purpose: 'Isolated workspace containers and the overdeck.localhost HTTPS proxy (Traefik)',
    versionArgs: ['--version'],
    install: {
      linux: 'https://docs.docker.com/engine/install/',
      mac: 'Install Docker Desktop — https://docker.com/products/docker-desktop',
      win: 'Install Docker Desktop — https://docker.com/products/docker-desktop',
    },
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    required: false,
    purpose: 'OpenAI Codex harness — needed only for GPT-model agents',
    versionArgs: ['--version'],
    install: {
      linux: CODEX_CLI_INSTALL_COMMAND,
      mac: CODEX_CLI_INSTALL_COMMAND,
      win: CODEX_CLI_INSTALL_COMMAND,
    },
  },
  {
    // PAN-5212: the default harness for non-Anthropic, non-OpenAI providers.
    id: 'pi',
    name: 'Pi Coding Agent',
    required: false,
    purpose: 'Pi harness — default for Google, xAI, MiniMax, Z.AI, MiMo, OpenRouter, Nous, DashScope, Groq, Cerebras and Mistral models',
    versionArgs: ['--version'],
    install: {
      linux: PI_INSTALL_COMMAND,
      mac: PI_INSTALL_COMMAND,
      win: PI_INSTALL_COMMAND,
    },
  },
  {
    id: 'prime-agent',
    name: 'Prime Agent',
    required: false,
    purpose: 'Prime Agent harness (RPC)',
    versionArgs: ['--version'],
    install: {
      linux: 'npm install -g prime-agent@0.8',
      mac: 'npm install -g prime-agent@0.8',
      win: 'npm install -g prime-agent@0.8',
    },
  },
  {
    id: 'kimi',
    name: 'Kimi Code CLI',
    required: false,
    purpose: 'Kimi Code agents — native (kimi-code) and ACP (acp) harnesses',
    versionArgs: ['--version'],
    install: {
      linux: 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html',
      mac: 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html',
      win: 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html',
    },
  },
  {
    id: 'grok',
    name: 'Grok Build CLI',
    required: false,
    purpose: 'Grok Build agents (grok harness, ACP)',
    versionArgs: ['--version'],
    install: {
      linux: 'curl -fsSL https://x.ai/cli/install.sh | bash',
      mac: 'curl -fsSL https://x.ai/cli/install.sh | bash',
      win: 'https://x.ai/cli',
    },
  },
  {
    // The id is the binary name: this probes the agy CLI, never the Antigravity desktop app.
    id: 'agy',
    name: 'Antigravity CLI',
    required: false,
    purpose: 'Antigravity agents (antigravity harness, ACP; Gemini models)',
    versionArgs: ['--version'],
    install: {
      linux: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
      mac: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
      win: 'irm https://antigravity.google/cli/install.ps1 | iex',
    },
  },
];

/** The prerequisites that count on `platform`. */
function prerequisitesFor(platform: NodeJS.Platform): readonly PrerequisiteDefinition[] {
  return platform === 'win32' ? PREREQUISITES.filter(({ install }) => install.win !== null) : PREREQUISITES;
}

export type PrerequisiteProbe = (cmd: string, args: string[]) => Promise<string>;
/**
 * Resolves a prerequisite to its executable path. May return the detailed
 * resolution so diagnostics can explain a miss (e.g. a harness that is only
 * installed on the Windows side of WSL); a bare path or null is normalized.
 */
export type PrerequisiteResolver = (
  command: string,
  options?: { acpHarness?: boolean; pathValue?: string },
) => Promise<string | null | ExecutableResolution>;

function normalizeResolution(result: string | null | ExecutableResolution): ExecutableResolution {
  return typeof result === 'string' || result === null
    ? { path: result, windowsInterop: [] }
    : result;
}

const defaultProbe: PrerequisiteProbe = async (cmd, args) => {
  const { stdout, stderr } = await execFileAsync(cmd, args, { encoding: 'utf-8', timeout: 10_000 });
  // Some tools (prime-agent 0.8.0) print `--version` on stderr.
  return stdout.trim() ? stdout : stderr;
};

const defaultResolver: PrerequisiteResolver = async (command, options) => {
  const resolutionOptions = options?.pathValue !== undefined
    ? { pathValue: options.pathValue }
    : undefined;
  return options?.acpHarness
    ? resolveHarnessBinaryDetailed('acp', resolutionOptions)
    : resolveExecutableDetailed(command, resolutionOptions);
};

async function resolvePrerequisiteExecutable(
  id: string,
  resolver: PrerequisiteResolver,
  pathValue?: string,
): Promise<ExecutableResolution> {
  const options = {
    ...(id === 'kimi' ? { acpHarness: true } : {}),
    ...(pathValue !== undefined ? { pathValue } : {}),
  };
  return normalizeResolution(
    Object.keys(options).length > 0
      ? await resolver(id, options)
      : await resolver(id),
  );
}

function firstLine(output: string): string | null {
  const line = output.split('\n')[0]?.trim();
  return line || null;
}

function redactHome(value: string, home = homedir()): string {
  return home && value.includes(home) ? value.replaceAll(home, '~') : value;
}

function failureKind(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : '';
  if (code === 'ENOENT') return 'command not found';
  if (code === 'EACCES') return 'permission denied';
  if (code === 'ETIMEDOUT') return 'probe timed out';
  return 'probe failed';
}

/** Build a bounded, secret-free support report from the dashboard process environment. */
export async function collectSetupDiagnostics(
  overdeckVersion: string,
  probe: PrerequisiteProbe = defaultProbe,
  resolver: PrerequisiteResolver = defaultResolver,
): Promise<SetupDiagnosticsReport> {
  const pathValue = process.env['PATH'] ?? '';
  const toolLines = await Promise.all(prerequisitesFor(process.platform).map(async ({ id, versionArgs }) => {
    const { path: resolvedPath, windowsInterop } = await resolvePrerequisiteExecutable(id, resolver, pathValue);
    if (!resolvedPath) {
      return windowsInterop.length > 0
        ? `✗ ${id}: only the Windows install is reachable through WSL interop (${redactHome(windowsInterop[0]!)}) — install it inside the distro`
        : `✗ ${id}: command not found`;
    }
    try {
      const output = await probe(resolvedPath, versionArgs);
      return `✓ ${id}: ${firstLine(output) ?? 'version unavailable'} — ${redactHome(resolvedPath)}`;
    } catch (error) {
      return `✗ ${id}: ${failureKind(error)} — ${redactHome(resolvedPath)}`;
    }
  }));

  const { path: claudePath, windowsInterop: claudeWindowsInterop } =
    await resolvePrerequisiteExecutable('claude', resolver, pathValue);
  const likelyCause = claudePath
    ? 'Claude resolved to an executable path; conversation and agent launchers will prepend that directory to PATH.'
    : claudeWindowsInterop.length > 0
      ? `Claude is installed on Windows (${redactHome(claudeWindowsInterop[0]!)}) but not inside this WSL distro. A Windows binary launched from WSL writes its transcripts to the Windows user profile, where Overdeck cannot read them, so it is not used. Install Claude Code inside WSL.`
      : 'Claude was not found on the server PATH, in common user install locations, under the global npm prefix, or through the login shell.';

  const markdown = [
    '## Overdeck setup diagnostics',
    '',
    `Generated: ${new Date().toISOString()}`,
    `Overdeck: ${overdeckVersion}`,
    `Platform: ${process.platform} ${process.arch}`,
    `Node: ${process.version}`,
    `Shell: ${redactHome(process.env['SHELL'] ?? 'unknown')}`,
    `Server PATH: ${redactHome(pathValue) || 'empty'}`,
    '',
    '### Prerequisites',
    ...toolLines,
    '',
    '### Claude lookup',
    `Shared resolver: ${claudePath ? redactHome(claudePath) : 'not found'}`,
    'Lookup order: server PATH → ~/.local/bin → ~/.claude/local → ~/.npm-global/bin → global npm prefix/bin → ~/.bun/bin → login shell',
    '',
    `Likely cause: ${likelyCause}`,
    '',
    '_Secrets, environment variable values other than PATH, credentials, project data, and raw error output are omitted._',
  ].join('\n');

  return { schemaVersion: 1, markdown: markdown.slice(0, 16_384) };
}

/**
 * Whether `definition` is required for `backend` (PAN-4282 D2): `tmux` is
 * required only under the tmux backend, `herdr` only under Herdr, and every
 * other prerequisite keeps its static catalog `required` flag.
 */
export function requiredFor(definition: PrerequisiteDefinition, backend: TerminalBackendName): boolean {
  if (definition.id === 'tmux') return backend === 'tmux';
  if (definition.id === 'herdr') return backend === 'herdr';
  return definition.required;
}

export async function checkSystemPrerequisite(
  id: string,
  probe: PrerequisiteProbe = defaultProbe,
  resolver: PrerequisiteResolver = defaultResolver,
  options?: { backend?: TerminalBackendName },
): Promise<PrerequisiteCheck> {
  const definition = PREREQUISITES.find((candidate) => candidate.id === id);
  if (!definition) {
    throw new Error(`Unknown system prerequisite: ${id}`);
  }

  const backend = options?.backend ?? (await hostTerminalBackendName());
  const required = requiredFor(definition, backend);
  const { versionArgs, ...checkDefinition } = definition;
  try {
    const { path: executable } = await resolvePrerequisiteExecutable(id, resolver);
    if (!executable) return { ...checkDefinition, required, found: false, version: null };
    const output = await probe(executable, versionArgs);
    return { ...checkDefinition, required, found: true, version: firstLine(output) };
  } catch {
    return { ...checkDefinition, required, found: false, version: null };
  }
}

export async function checkSystemPrerequisites(
  probe: PrerequisiteProbe = defaultProbe,
  resolver: PrerequisiteResolver = defaultResolver,
  options?: { backend?: TerminalBackendName; platform?: NodeJS.Platform },
): Promise<PrerequisitesReport> {
  const platform = options?.platform ?? process.platform;
  const backend = options?.backend ?? (await hostTerminalBackendName());
  const checks = await Promise.all(
    prerequisitesFor(platform).map(({ id }) => checkSystemPrerequisite(id, probe, resolver, { backend })),
  );
  return {
    platform,
    allRequiredFound: checks.every((check) => check.found || !check.required),
    checks,
  };
}
