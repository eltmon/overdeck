/** A trial of the first day refuses the commands that act on the whole computer (PAN-8467, D-9). */
import type { Command } from 'commander';

import { isTrialProcess } from '../lib/trial/identity.js';
import { COMMANDS_REFUSED_IN_TRIAL, TRIAL_CANNOT_SHOW } from '../lib/trial/shared-things.js';

/** One hook of the program covers every command below it, also those of the groups that load later. */
export function refuseCommandsInTrial(program: Command): void {
  program.hook('preAction', (_program, action) => {
    let top = action;
    while (top.parent && top.parent !== program) top = top.parent;
    if (COMMANDS_REFUSED_IN_TRIAL.includes(top.name()) && isTrialProcess()) {
      action.error(`pan ${top.name()}: ${TRIAL_CANNOT_SHOW}`, { code: 'commander.trial' });
    }
  });
}
