/**
 * The Codex CLI version check every local Codex launch, resume and restart
 * passes through (PAN-6891 D1). Under ChatGPT sign-in some models need a
 * minimum CLI version. The gate launches an install that meets it, updates one
 * when none does, and refuses the launch when that is off or does not help.
 *
 * `harness-binary.ts` loads this module, so it must never import
 * `harness-binary.ts`, `fleet/harness-versions.ts`, `policy-context.ts` or
 * anything under `agents/`. The caller passes in the install list.
 */
import { basename, dirname } from 'node:path';

import { loadConfigSync } from '../config-yaml.js';
import { isHarnessAutoUpdateEnabled, launchUpdateNote, runLaunchUpdate } from '../fleet/harness-auto-update.js';
import { findInstallMeeting, pickUpdateTarget, updateCommandOf } from '../fleet/harness-installs.js';
import { type HarnessUpdatePlan, readCliVersion } from '../fleet/harness-update-plan.js';
import { compareSemver } from '../semver-text.js';
import { openAiRoute } from '../openai-route.js';
import { codexModelMinimumVersion, formatCodexTooOldMessage } from './model-floors.js';

const LABEL = 'Codex CLI';

export interface CodexCliTooOldErrorArgs {
  readonly model: string;
  readonly installed: string;
  readonly required: string;
  readonly binaryPath: string;
  readonly updateCommand: string;
  /** Why the automatic update did not make the launch pass. */
  readonly updateNote?: string;
}

export class CodexCliTooOldError extends Error {
  readonly model: string;
  readonly installed: string;
  readonly required: string;
  readonly binaryPath: string;
  readonly updateCommand: string;

  constructor(args: CodexCliTooOldErrorArgs) {
    const { model, installed, required, binaryPath, updateCommand, updateNote } = args;
    super(
      `${formatCodexTooOldMessage({ model, minimum: required, installed, binaryPath, updateCommand })} No terminal session was created.` +
        (updateNote ? ` ${updateNote}` : ''),
    );
    this.name = 'CodexCliTooOldError';
    this.model = model;
    this.installed = installed;
    this.required = required;
    this.binaryPath = binaryPath;
    this.updateCommand = updateCommand;
  }
}

export interface CodexLaunchFloorDeps {
  isChatGptSignIn?: (model: string) => Promise<boolean>;
  readVersion?: (path: string, opts: { refresh: boolean }) => Promise<string | null>;
  planFor?: (path: string) => Promise<HarnessUpdatePlan>;
  /** Defaults to the global `harnesses.auto_update` reader (false under Vitest). */
  autoUpdateEnabled?: () => Promise<boolean>;
  launchUpdate?: typeof runLaunchUpdate;
}

/** The `openai` branch of `getProviderAuthMode()`, which this module cannot import. */
export async function isCodexChatGptSignIn(model?: string): Promise<boolean> {
  const { kind } = await openAiRoute(model, 'codex');
  return kind === 'none' ? loadConfigSync().config.providerAuth?.openai === 'subscription' : kind === 'chatgpt';
}

/** The Codex binary to launch for `model`; updates it first when needed, else throws CodexCliTooOldError. */
export async function ensureCodexSupportsModel(
  firstPath: string,
  model: string | undefined,
  listInstalls: () => Promise<string[]>,
  deps: CodexLaunchFloorDeps = {},
): Promise<string> {
  const required = model ? codexModelMinimumVersion(model) : undefined;
  if (!model || !required) return firstPath;
  if (!(await (deps.isChatGptSignIn ?? isCodexChatGptSignIn)(model))) return firstPath;

  const readVersion = deps.readVersion ?? ((path: string, opts: { refresh: boolean }) => readCliVersion(path, opts));
  const { install, checked } = await findInstallMeeting(firstPath, required, listInstalls, (path) => readVersion(path, { refresh: false }));
  if (install) {
    if (install.path !== firstPath) {
      console.log(
        `[codex] ${firstPath} is ${checked[0]!.version}, too old for ${model} (needs ${required}); launching ${install.path} (${install.version})`,
      );
    }
    return install.path;
  }

  const { target, plan } = await pickUpdateTarget('codex', checked, deps.planFor);
  // findInstallMeeting returns an unreadable first install, so a target always has a version here.
  const installed = target.version!;
  let current = installed;
  let updateNote: string | undefined;
  if (plan.argv && (await (deps.autoUpdateEnabled ?? isHarnessAutoUpdateEnabled)())) {
    const satisfied = async (): Promise<boolean> => {
      current = (await readVersion(target.path, { refresh: true })) ?? current;
      return compareSemver(current, required) >= 0;
    };
    const outcome = await (deps.launchUpdate ?? runLaunchUpdate)(plan.argv, dirname(target.path), satisfied, {
      subject: {
        binary: basename(target.path),
        label: LABEL,
        binaryPath: target.path,
        model,
        minimum: required,
        installed,
        current: () => current,
      },
    });
    // Decide by this launch's own floor: the queue may have joined a run another launch started.
    if (outcome.kind !== 'cooldown' && (await satisfied())) {
      console.log(`[codex] ${target.path} is now ${current} and supports ${model}; running sessions keep their current Codex CLI`);
      return target.path;
    }
    updateNote = launchUpdateNote(outcome, undefined, LABEL);
  }

  throw new CodexCliTooOldError({
    model,
    installed: current,
    required,
    binaryPath: target.path,
    updateCommand: updateCommandOf(plan),
    updateNote,
  });
}
