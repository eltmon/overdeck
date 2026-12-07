/**
 * Harness-independent composer control-plane router.
 *
 * Message endpoints call this after target/body validation and before every
 * harness-specific stage: native compact handling, attachment transformation,
 * prompt-memory injection, and delivery. Returning early here guarantees that
 * `/pan` operator commands cannot become harness prompts or transcript rows.
 * Bare `/pan` and its help spellings return the command list without
 * spawning anything (PAN-5348).
 *
 * PAN-6231: a command runs only when the caller passes an `authorize` decision
 * and that decision accepts the command's manifest path. A caller that passes
 * none runs no command; the refusal is a `ComposerCommandRefusedError`.
 */
import type {
  ComposerCommandPolicy,
  ComposerCommandResult,
} from '@overdeck/contracts';
import type { RuntimeName } from '../runtimes/types.js';
import {
  composerConfirmationStore,
  type ComposerCommandConfirmationInput,
  type ComposerConfirmationStore,
} from './confirmations.js';
import { runDetachedCommand } from './detached.js';
import { runComposerReload } from './reload.js';
import { runCapturedCommand } from './executors.js';
import { buildComposerHelpResult } from './help.js';
import {
  COMPOSER_HELP_ENTRY,
  parseOverdeckComposerCommand,
  type ParsedOverdeckComposerCommand,
} from './parser.js';
import { resolvePolicy } from './policy.js';

export interface ComposerCommandTarget {
  kind: 'conversation' | 'agent';
  id: string;
  harness: RuntimeName;
  cwd?: string;
  issueId?: string;
}

/** PAN-6231: says whether the sender may run the command at a manifest path. */
export type ComposerCommandAuthorizer = (path: readonly string[]) => boolean;

export interface HandleComposerCommandInput {
  parsed: ParsedOverdeckComposerCommand;
  target: ComposerCommandTarget;
  confirmation?: ComposerCommandConfirmationInput;
  /** PAN-6231: absent means the sender runs no composer command. */
  authorize?: ComposerCommandAuthorizer;
}

export interface HandleComposerCommandMessageInput {
  message: string;
  target: ComposerCommandTarget;
  confirmation?: ComposerCommandConfirmationInput;
  /** PAN-6231: absent means the sender runs no composer command. */
  authorize?: ComposerCommandAuthorizer;
}

/** PAN-6231: the sender may not run this composer command. The message handlers answer it with HTTP 403. */
export class ComposerCommandRefusedError extends Error {
  readonly code = 'composer-command-refused';

  constructor() {
    super('This command needs an operator at the dashboard');
    this.name = 'ComposerCommandRefusedError';
  }
}

export interface ComposerCommandRouterDependencies {
  confirmationStore?: ComposerConfirmationStore;
  resolvePolicy?: (path: readonly string[]) => ComposerCommandPolicy;
}

const UI_COMMAND_PATTERNS = [
  {
    action: 'handoff' as const,
    pattern: /^\/(?:handoff|pan-handoff|pan\s+handoff)(?:\s+([\s\S]+))?$/i,
  },
  {
    action: 'fork' as const,
    pattern: /^\/pan\s+fork(?:\s+([\s\S]+))?$/i,
  },
];

export function isComposerCommandMessage(message: string): boolean {
  return (
    UI_COMMAND_PATTERNS.some(({ pattern }) => pattern.test(message)) ||
    /^\/pan(?:\s|$)/.test(message)
  );
}

export async function handleComposerCommandMessage({
  message,
  target,
  confirmation,
  authorize,
}: HandleComposerCommandMessageInput, dependencies: ComposerCommandRouterDependencies = {}): Promise<ComposerCommandResult | null> {
  // PAN-6231: a sender with no authorization gets the refusal before the text is parsed.
  if (authorize === undefined && isComposerCommandMessage(message)) throw new ComposerCommandRefusedError();

  for (const { action, pattern } of UI_COMMAND_PATTERNS) {
    const match = message.match(pattern);
    if (match) {
      const parsed = parseOverdeckComposerCommand(`/pan ${action}`)!;
      const focus = match[1]?.trim();
      if (focus) parsed.argv.push(focus);
      return handleComposerCommand(
        { parsed, target, confirmation, authorize },
        dependencies,
      );
    }
  }

  const parsed = parseOverdeckComposerCommand(message);
  if (parsed === null) return null;
  return handleComposerCommand(
    { parsed, target, confirmation, authorize },
    dependencies,
  );
}

export async function handleComposerCommand({
  parsed,
  target,
  confirmation,
  authorize,
}: HandleComposerCommandInput, dependencies: ComposerCommandRouterDependencies = {}): Promise<ComposerCommandResult> {
  // PAN-6231: the one authorization check, on the manifest path, before help, policy, confirmation or any executor.
  if (authorize?.(parsed.entry.path) !== true) throw new ComposerCommandRefusedError();
  if (parsed.entry === COMPOSER_HELP_ENTRY) return buildComposerHelpResult();

  const policy = (dependencies.resolvePolicy ?? resolvePolicy)(parsed.entry.path);
  if (policy.safety !== 'safe') {
    const confirmationStore = dependencies.confirmationStore ?? composerConfirmationStore;
    if (confirmation === undefined) {
      return confirmationStore.issue({
        target,
        argv: parsed.argv,
        policy,
        display: parsed.entry.display,
      });
    }
    confirmationStore.consume({
      target,
      argv: parsed.argv,
      policy,
      confirmation,
    });
  }

  if (policy.mode === 'captured') {
    return runCapturedCommand(parsed.argv);
  }
  if (policy.mode === 'detached') {
    return parsed.entry.path[0] === 'reload'
      ? runComposerReload(parsed.argv)
      : runDetachedCommand(parsed.argv);
  }
  if (policy.mode === 'ui' && policy.uiAction) {
    return uiCommandResult(
      policy.uiAction,
      parsed.argv.slice(parsed.entry.path.length).join(' ') || undefined,
    );
  }
  if (policy.mode === 'terminal-only') {
    return {
      kind: 'terminal-only',
      status: 'rejected',
      message: `${parsed.entry.display} must run in a terminal. Composer execution has not been enabled for this command.`,
    };
  }

  return missingExecutorResult(parsed.entry.display, policy);
}

function uiCommandResult(
  action: 'handoff' | 'fork',
  focus: string | undefined,
): ComposerCommandResult {
  return {
    kind: 'ui',
    status: 'requires_ui',
    action,
    args: focus ? { focus } : {},
  };
}

function missingExecutorResult(
  display: string,
  policy: ComposerCommandPolicy,
): ComposerCommandResult {
  return {
    kind: 'terminal-only',
    status: 'rejected',
    message: `${display} is recognized as a ${policy.mode} command, but its composer executor is not registered yet. Run it in a terminal for now.`,
  };
}

export function composerCommandResultHttpStatus(result: ComposerCommandResult): number {
  return result.kind === 'terminal-only' ? 422 : 200;
}
