/** The `pan` commands for a Herdr that cannot serve. The errors themselves name none, because the pages show them too (PAN-8103). */
import { HERDR_DOWN_NEXT_STEP, HERDR_NOT_READY_NEXT_STEP } from '../lib/terminal-backends/next-steps.js';

/** The hint for a terminal, or null when `message` is not about Herdr. */
export function herdrCliHint(message: string): string | null {
  if (message.includes(HERDR_NOT_READY_NEXT_STEP)) {
    return 'From a terminal: run `pan install` to install Herdr and start its session server, '
      + 'or set terminal.backend: tmux in ~/.overdeck/config.yaml to use tmux.';
  }
  if (message.includes(HERDR_DOWN_NEXT_STEP)) return 'From a terminal: run `pan sync` to start it; `pan doctor` shows its state.';
  return null;
}

export function withHerdrCliHint(message: string): string {
  const hint = herdrCliHint(message);
  return hint === null ? message : `${message}\n${hint}`;
}
