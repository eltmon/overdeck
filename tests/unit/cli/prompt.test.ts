/** PAN-7812: the one door for terminal questions, src/cli/prompt.ts. */
import { PassThrough } from 'node:stream';
import inquirer from 'inquirer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { exitCli } from '../../../src/cli/exit.js';
import { prompt, type PromptQuestion } from '../../../src/cli/prompt.js';
import { eventually } from '../../helpers/eventually.js';

vi.mock('../../../src/cli/exit.js', () => ({ exitCli: vi.fn(async () => undefined) }));

const question: PromptQuestion = { type: 'confirm', name: 'ok', message: 'Go on?' };

const failWith = (error: Error) => vi.spyOn(inquirer, 'prompt').mockRejectedValue(error);

const exitCodeBefore = process.exitCode;
afterEach(() => {
  process.exitCode = exitCodeBefore;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('prompt', () => {
  it('names only question types that the installed inquirer knows', () => {
    const types: Record<PromptQuestion['type'], true> = { checkbox: true, confirm: true, password: true, select: true };

    for (const type of Object.keys(types)) expect(inquirer.prompt.prompts).toHaveProperty(type);
  });

  it('ends the command with 130 when the user cancels', async () => {
    failWith(Object.assign(new Error('User force closed the prompt'), { name: 'ExitPromptError' }));

    await prompt([question]);

    expect(exitCli).toHaveBeenCalledWith(130);
    expect(process.exitCode).toBe(130);
  });

  it('passes another error through', async () => {
    failWith(new Error('boom'));

    await expect(prompt([question])).rejects.toThrow('boom');
    expect(exitCli).not.toHaveBeenCalled();
  });

  it('renders a select list and returns the default on Enter', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let screen = '';
    output.on('data', (chunk: Buffer) => { screen += chunk.toString(); });
    const ask = inquirer.createPromptModule({ input, output, skipTTYChecks: true });

    const answer = ask([{ type: 'select', name: 'mode', message: 'Which mode?', choices: ['fast', 'safe'], default: 'safe' }]);
    await eventually(() => expect(screen).toContain('Which mode?'));
    input.write('\r');

    await expect(answer).resolves.toEqual({ mode: 'safe' });
    expect(screen).toContain('fast');
  });
});
