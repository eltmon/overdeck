/**
 * Codex command-line construction for the launcher generator (PAN-3300).
 *
 * Extracted from launcher-generator.ts (file-size ceiling): every `codex` and
 * codex-app-server invocation shape lives here. The generator passes the
 * LauncherConfig fields these shapes read plus its own PTY-supervisor wrapper,
 * so this module stays a leaf — it never imports back into the generator.
 */
import { join } from 'node:path';
import { toCodexSandboxValue } from './runtimes/codex.js';
import { shellQuoteModelId } from './model-validation.js';
import { packageRoot } from './paths.js';
import { shellQuote } from './shell-quote.js';
import { codexAddDirTokens, type MemberLaunchOption } from './agents/member-harness.js';
import {
  codexAvailableSkillsFileFor,
  codexSkillOverrideLines,
  type SkillOverrideLaunchConfig,
} from './skill-overrides/launcher-lines.js';

/** LauncherConfig extends this so the generator file does not grow (PAN-3835). */
export interface CodexNativeEndpointOption {
  /**
   * App-server hosts expose a private native endpoint so the Codex TUI can
   * attach to the same thread (`--native-endpoint`). Conversation launches
   * only; work and review agents never set it.
   */
  codexNativeEndpoint?: boolean;
}

/** The LauncherConfig subset the Codex command shapes read. */
export interface CodexCommandConfig extends CodexNativeEndpointOption, SkillOverrideLaunchConfig, MemberLaunchOption {
  codexMode?: 'exec' | 'tui' | 'work-tui' | 'app-server';
  codexEffort?: string;
  codexSandboxMode?: string;
  resumeSessionId?: string;
  model?: string;
  promptFile?: string;
  promptInline?: string;
  appendSystemPromptFile?: string;
  appendSystemPromptFiles?: string[];
  overdeckEnv?: { agentId?: string; issueId?: string };
}

/** Wrap a command in the PTY supervisor (no-op when the launcher isn't using it). */
export type SupervisorWrap = (cmd: string) => string;

export function buildCodexCommand(
  config: CodexCommandConfig,
  useExec: boolean,
  wrap: SupervisorWrap,
): string[] {
  const cmd = computeCodexCommandTokens(config, useExec, wrap);
  // PAN-1988 — log the resolved codex invocation so a "resume started over instead of continuing"
  // regression is one `grep '[codex-launcher]'` away: it shows the mode, the resume id we were
  // handed, and whether `resume <id>` actually made it into the command for that mode. This is the
  // log that would have caught the work-tui branch silently dropping resumeSessionId.
  const flat = cmd.join(' ').replace(/\s+/g, ' ');
  const applied = /(^|\s)resume(\s|$)/.test(flat) ? 'YES' : 'no';
  console.log(
    `[codex-launcher] agent=${config.overdeckEnv?.agentId ?? '?'} mode=${config.codexMode ?? 'exec'} ` +
    `resumeSessionId=${config.resumeSessionId ?? '(none)'} resumeApplied=${applied} cmd=${flat.slice(0, 200)}`,
  );
  // PAN-3942: write the skill-override block into $CODEX_HOME/config.toml before Codex reads it.
  return [...codexSkillOverrideLines(config), ...cmd];
}

function computeCodexCommandTokens(
  config: CodexCommandConfig,
  useExec: boolean,
  wrap: SupervisorWrap,
): string[] {
  const codexMode = config.codexMode ?? 'exec';
  // PAN-6944: a spanning issue's member worktrees; throws for the forms that cannot take them.
  const addDirs = codexAddDirTokens(config.memberAddDirs, codexMode, Boolean(config.resumeSessionId));
  const developerInstructionFiles = [
    ...(config.appendSystemPromptFile ? [config.appendSystemPromptFile] : []),
    ...(config.appendSystemPromptFiles ?? []),
  ];
  // PAN-6211: the per-launch "Skills you can load" file the skill step writes; optional, so a missing
  // file is skipped (cat runs with 2>/dev/null; the app-server host treats it as empty).
  const optional = developerInstructionFiles.length > 0 ? codexAvailableSkillsFileFor(config) : undefined;
  const addDeveloperInstructions = (tokens: string[]): void => {
    if (developerInstructionFiles.length === 0) return;
    const sources = [...developerInstructionFiles, ...(optional ? [optional] : [])].map(shellQuote).join(' ');
    // Codex accepts developer_instructions as a supported config override. The
    // command substitution is evaluated by the generated launcher, keeping the
    // rendered content out of native AGENTS.md files and argv source code.
    tokens.push('-c', `"developer_instructions=$(cat ${sources} 2>/dev/null)"`);
  };

  // TUI / conversation mode: interactive terminal, optionally under the PTY
  // supervisor. User-owned repository AGENTS.md remains under Codex's native
  // discovery; Overdeck context is a separate launch-only developer layer.
  if (codexMode === 'tui') {
    const tokens: string[] = ['codex'];
    if (config.resumeSessionId) {
      tokens.push('resume');
    }
    addDeveloperInstructions(tokens);
    tokens.push(...addDirs);
    if (config.resumeSessionId) {
      tokens.push(shellQuote(config.resumeSessionId));
    }
    const cmd = wrap(tokens.join(' '));
    return [useExec ? `exec ${cmd}` : cmd];
  }

  if (codexMode === 'work-tui') {
    // PAN-1803: approval_policy and sandbox_mode come from the per-agent
    // config.toml that initCodexHome seeds from the user's Settings →
    // Permissions → Codex level (getCodexLauncherFields). Do NOT pass `-s` or
    // `-c approval_policy=` on the CLI — those override config.toml and would
    // ignore the Settings choice. Mirror the conversation path (codexMode
    // 'tui'), which relies entirely on the seeded config.toml. Only `-m`
    // (per-agent model) is passed here.
    const tokens: string[] = ['codex'];
    // PAN-1988: apply the resume id so a re-dispatched work/review agent CONTINUES its codex thread
    // (keeping the prior round's context) instead of opening a fresh TUI session. `codex resume
    // <id>` mirrors the 'tui' branch — the bug was that work-tui dropped resumeSessionId entirely,
    // so every re-review started over and re-researched the whole diff.
    if (config.resumeSessionId) {
      tokens.push('resume');
    }
    if (config.model) {
      tokens.push('-m', shellQuoteModelId(config.model));
    }
    addDeveloperInstructions(tokens);
    tokens.push(...addDirs);
    if (config.resumeSessionId) {
      tokens.push(shellQuote(config.resumeSessionId));
    }
    const cmd = wrap(tokens.join(' '));
    return [useExec ? `exec ${cmd}` : cmd];
  }

  if (codexMode === 'app-server') {
    if (!config.codexEffort) throw new Error('codex app-server launcher requires codexEffort');
    const hostPath = join(packageRoot, 'dist', 'codex-app-server-host.js');
    const tokens: string[] = ['node', shellQuote(hostPath), '--effort', shellQuote(config.codexEffort)];
    if (config.model) {
      tokens.push('--model', shellQuoteModelId(config.model));
    }
    if (config.resumeSessionId) {
      tokens.push('--resume', shellQuote(config.resumeSessionId));
    }
    if (config.codexNativeEndpoint) {
      tokens.push('--native-endpoint');
    }
    for (const file of developerInstructionFiles) {
      tokens.push('--developer-instructions-file', shellQuote(file));
    }
    if (optional) tokens.push('--optional-developer-instructions-file', shellQuote(optional));
    const cmd = tokens.join(' ');
    return [useExec ? `exec ${cmd}` : cmd];
  }

  const isResume = Boolean(config.resumeSessionId);

  // Headless exec mode — fresh spawn or resume.
  // Resume: `codex exec resume <threadId> [prompt]`
  //   Note: `codex exec resume` rejects -s; sandbox must be set via -c.
  // Fresh: `codex exec [-m model] -c approval_policy=never -s sandbox --skip-git-repo-check [prompt]`
  const tokens: string[] = ['codex', 'exec'];
  if (isResume) {
    tokens.push('resume');
  }

  if (config.model) {
    tokens.push('-m', shellQuoteModelId(config.model));
  }

  addDeveloperInstructions(tokens);

  // Disable approval prompts (codex exec rejects --ask-for-approval; use -c instead)
  tokens.push('-c', 'approval_policy=never');

  // Sandbox mode: translate Overdeck's abstract 'workspace' token to the
  // codex CLI's 'workspace-write' (PAN-1799 — raw 'workspace' is rejected and
  // the agent dies at boot). Resume path uses -c (not -s) because
  // `codex exec resume` rejects -s.
  const sandbox = toCodexSandboxValue(config.codexSandboxMode);
  if (isResume) {
    tokens.push('-c', `sandbox_mode=${sandbox}`);
  } else {
    tokens.push('-s', sandbox);
  }

  tokens.push(...addDirs, '--skip-git-repo-check');

  if (isResume) {
    tokens.push(shellQuote(config.resumeSessionId!));
  }

  if (config.promptFile) {
    tokens.push('"$prompt"');
  } else if (config.promptInline) {
    tokens.push(shellQuote(config.promptInline));
  }

  const cmd = tokens.join(' ').replace(/\s+/g, ' ').trim();
  return [useExec ? `exec ${cmd}` : cmd];
}
