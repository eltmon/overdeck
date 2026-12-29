/**
 * The one door for questions on the terminal (PAN-7812). Commands ask through `prompt`, never through
 * inquirer itself.
 *
 * Ctrl+C, Ctrl+D and closed input make inquirer throw `ExitPromptError`. The door ends the command with
 * 130, so no stack trace shows and no later step runs.
 */
import inquirer from 'inquirer';
import { exitCli } from './exit.js';

/** inquirer's own types accept an unknown `type`, which then throws at runtime. */
export interface PromptQuestion {
  type: 'checkbox' | 'confirm' | 'password' | 'select';
  name: string;
  message: string;
  [option: string]: unknown;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function prompt<A extends Record<string, any> = Record<string, any>>(
  questions: PromptQuestion[],
): Promise<A> {
  try {
    return await inquirer.prompt(questions as never) as A;
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'ExitPromptError') throw error;
    // Closed input rejects while Node is already exiting: only a code set now still counts.
    process.exitCode = 130;
    return exitCli(130);
  }
}
