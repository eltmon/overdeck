/**
 * `pan skills pack key <id>` (PAN-7837): save, replace or delete the API key of a pack's MCP server.
 *
 * The key is typed into a hidden prompt. It is never an argument, so it stays out of the shell history,
 * the process list and an agent's transcript.
 */
import chalk from 'chalk';
import { exitCli } from '../exit.js';

async function askHidden(message: string): Promise<string> {
  const { default: inquirer } = await import('inquirer');
  const { key } = await inquirer.prompt<{ key: string }>([{ type: 'password', name: 'key', message }]);
  return key.trim();
}

const hostOf = (url: string): string => new URL(url).host;

/** After `pack add` on a terminal: ask for the key when the pack needs one and none is saved. */
export async function offerPackKey(id: string): Promise<void> {
  if (!process.stdin.isTTY) return;
  const { packApiKeyState, savePackApiKey } = await import('../../lib/skill-packs/pack-api-key.js');
  const state = await packApiKeyState(id);
  if (!state || state.saved) return;
  const key = await askHidden(`${state.label} from ${hostOf(state.getKeyUrl)} (empty: later, with pan skills pack key ${id}):`);
  if (!key) return;
  try {
    await savePackApiKey(id, key);
    console.log(`Key saved for ${id}.`);
  } catch (error) {
    // The pack is added either way; the key can be saved later.
    console.error(chalk.red(`${error instanceof Error ? error.message : String(error)}; try again with pan skills pack key ${id}`));
  }
}

export async function skillsPackKeyCommand(id: string): Promise<void> {
  const { PackApiKeyError, packApiKeyState, savePackApiKey } = await import('../../lib/skill-packs/pack-api-key.js');
  const state = await packApiKeyState(id);
  if (!state) {
    console.error(chalk.red(`pack ${id} needs no API key`));
    return exitCli(1);
  }
  if (!process.stdin.isTTY) {
    console.error(chalk.red('The key is typed into a hidden prompt, so this command needs a terminal. The Skills page has the same field.'));
    return exitCli(1);
  }
  console.log(`${state.saved ? 'Key saved' : 'Key needed'}. Get a key at ${state.getKeyUrl}`);
  const key = await askHidden(`${state.label}${state.saved ? ' (empty: delete the saved key)' : ''}:`);
  if (!key) {
    if (!state.saved) {
      console.log('Nothing saved.');
      return;
    }
    const { default: inquirer } = await import('inquirer');
    const { remove } = await inquirer.prompt<{ remove: boolean }>([
      { type: 'confirm', name: 'remove', message: `Delete the saved key of ${id}?`, default: false },
    ]);
    if (!remove) {
      console.log('Key kept.');
      return;
    }
  }
  try {
    const next = await savePackApiKey(id, key);
    if (key) console.log(`Key saved for ${id}. New sessions use it.`);
    else console.log(next.saved ? `Key deleted from config.yaml; ${id} still gets one from the environment.` : `Key deleted for ${id}.`);
  } catch (error) {
    if (!(error instanceof PackApiKeyError)) throw error;
    console.error(chalk.red(error.message));
    return exitCli(1);
  }
}
