/**
 * Pure Codex per-model client-version floor data (PAN-4363).
 *
 * No imports — this is a leaf module on purpose. `harness-policy.ts` and
 * `system-prerequisites.ts` sit on the CLI startup config chain (PAN-4195's
 * startup guard requires no command-only package, including `ws`, load
 * before a command runs), so they must not pull in `app-server-manager.ts`,
 * whose transport import chain reaches `ws`. `app-server-manager.ts`
 * re-exports these for its existing callers.
 */

/**
 * Oldest Codex CLI OpenAI's backend accepts for each model under ChatGPT
 * sign-in (PAN-4363). Below it the backend answers 400 "The '<model>' model
 * is not supported when using Codex with a ChatGPT account"
 * (openai/codex#47784). 0.156.1 is the first release whose catalog lists
 * both ids. gpt-6.1-sol (PAN-4422, measured 2026-09-29): 0.158.0 with a
 * ChatGPT login answers 400, 0.159.0 succeeds. gpt-6.1-terra (PAN-4633,
 * measured 2026-10-26): 0.158.0 with a ChatGPT login answers 400
 * model_not_found, 0.159.0 succeeds. gpt-6.2-astra and gpt-6.2-sol (PAN-5522,
 * 2026-11-18): 0.170.0 is the version verified to list both. gpt-6.3-astra
 * (PAN-6432, measured 2026-12-11): `codex debug models` on 0.175.0, 0.176.0,
 * 0.176.1 and 0.177.0 does not list it; 0.177.1 does. API-key auth has no floor.
 */
export const CODEX_MODEL_MINIMUM_VERSIONS: Readonly<Record<string, string>> = {
  'gpt-6-sol': '0.156.1',
  'gpt-6-luna': '0.156.1',
  'gpt-6.1-sol': '0.159.0',
  'gpt-6.1-terra': '0.159.0',
  'gpt-6.2-astra': '0.170.0',
  'gpt-6.2-sol': '0.170.0',
  'gpt-6.3-astra': '0.177.1',
};

/** Install hint for a host without Codex, and the fallback update command when the install's own is unknown. */
export const CODEX_CLI_INSTALL_COMMAND = 'npm install -g @openai/codex';

export interface CodexTooOldMessageArgs {
  model: string;
  minimum: string;
  installed: string;
  /** The binary that was checked. */
  binaryPath?: string;
  /** The command that updates that install. */
  updateCommand?: string;
}

/** The one refusal text for a Codex CLI below a model's floor: the policy and the launch gate share it (PAN-6891). */
export function formatCodexTooOldMessage(args: CodexTooOldMessageArgs): string {
  const found = args.binaryPath ? `${args.binaryPath} is ${args.installed}` : `this host has ${args.installed}`;
  return (
    `${args.model} needs Codex CLI ${args.minimum} or newer under ChatGPT sign-in; ${found}, and OpenAI rejects the model with HTTP 400 below that version. ` +
    `Update it with \`${args.updateCommand || CODEX_CLI_INSTALL_COMMAND}\`, or pick a different model.`
  );
}

export function codexModelMinimumVersion(model: string): string | undefined {
  return Object.hasOwn(CODEX_MODEL_MINIMUM_VERSIONS, model) ? CODEX_MODEL_MINIMUM_VERSIONS[model] : undefined;
}

export function compareVersions(left: string, right: string): number {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return (a[index] ?? 0) - (b[index] ?? 0);
  }
  return 0;
}
