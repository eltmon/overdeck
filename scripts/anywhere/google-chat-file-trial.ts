/**
 * google-chat-file-trial.ts: sends one made-up patch of a few hundred bytes to one Google Chat space, through the
 * live connect Worker and this computer's own connection (PAN-8250). For the trial before the release, when the
 * dashboard that runs cannot send files yet. Run with `npx tsx`; docs/GOOGLE-CHAT-LIVE-CHECK.md says when.
 *
 *   google-chat-file-trial.ts --space <the space's name or id>
 *
 * It speaks as this computer, and overdeck.ai keeps one connection for each computer. So the running dashboard LOSES
 * its connection to overdeck.ai (close code 4011) and does not take it back by itself: run `pan restart` afterwards,
 * also when a step failed after "connect". What arrives in between waits at overdeck.ai and is delivered then.
 *
 * It reads account.json, environment-id.json, machine-key.json and config.yaml of the Overdeck home and writes nothing.
 * Every check that needs no connection comes first. No output holds a name, an id, an address or a token.
 */
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { readAccount } from '../../src/lib/account/store.js';
import { readDirectoryUrl } from '../../src/lib/anywhere/directory-config.js';
import { readMachineKey } from '../../src/lib/anywhere/machine-key.js';
import { readEnvironmentIdentity } from '../../src/lib/environment-identity.js';
import { DirectoryClient, defaultOpenSocket, type DirectoryClientDeps } from '../../src/dashboard/server/services/directory-client.js';
import { createGoogleChatApi, GoogleChatPostError } from '../../src/dashboard/server/services/google-chat-api.js';
import { IntegrationRequestError, requestIntegration, type IntegrationDirectoryPort } from '../../src/dashboard/server/services/integration-requests.js';
import { stepLine, type Step } from './google-chat-live-check-lib.ts';

const CONNECT_MS = 20_000;
const SEND_MS = 90_000;
const FILE_NAME = 'overdeck-trial.patch';
const PATCH = `--- a/overdeck-trial.txt
+++ b/overdeck-trial.txt
@@ -1,3 +1,3 @@
 This file was made up to try how Overdeck sends a file.
-It says nothing about a real project.
+It says nothing about a real project, and nobody has to do anything with it.
 You can delete this message.
`;

/** A step that ends the trial, with words that are safe to show. */
class Stop extends Error {}

const reasonOf = (error: unknown): string => {
  if (error instanceof Stop) return error.message;
  if (error instanceof GoogleChatPostError) return error.reason;
  if (error instanceof IntegrationRequestError) return error.code;
  return error instanceof Error && error.name === 'TimeoutError' ? `no result within ${SEND_MS / 1_000} seconds` : 'unexpected error';
};

/** Sends the file and says how far it came. `restart` is false only when the running dashboard has kept its connection for sure. */
export async function sendTrialFile(space: string, deps: DirectoryClientDeps, print: (step: Step) => void): Promise<{ ok: boolean; restart: boolean }> {
  const client = new DirectoryClient(deps);
  let step = 'connect';
  // Only a refusal says for sure that overdeck.ai did not take this socket for the computer.
  let restart = true;
  try {
    await client.start();
    for (const until = Date.now() + CONNECT_MS; !client.isOnline(); await wait(50)) {
      const { state, refusal } = client.status();
      if (state === 'refused' || state === 'off') {
        restart = false;
        throw new Stop(refusal ?? 'this computer is not signed in to overdeck.ai');
      }
      if (Date.now() > until) throw new Stop('overdeck.ai did not answer');
    }
    print({ name: step, ok: true, detail: '' });

    step = 'connection';
    const { environmentId } = await deps.identity();
    const { installs } = await requestIntegration(client, { type: 'integration-list' });
    const mine = installs.filter((install) => install.provider === 'google-chat' && install.environmentId === environmentId && install.status === 'active');
    if (mine.length !== 1) throw new Stop(`${mine.length} active Google Chat connections belong to this computer; exactly one is needed`);
    const { workspaceId } = mine[0]!;
    print({ name: step, ok: true, detail: '' });

    step = 'space';
    const listed = await requestIntegration(client, { type: 'integration-chat', provider: 'google-chat', workspaceId, call: { op: 'spaces' } });
    if (!listed.ok || listed.answer.op !== 'spaces') throw new Stop('the list of spaces did not come');
    const found = listed.answer.spaces.filter((entry) => !entry.direct && (entry.space === space || entry.name === space));
    if (found.length !== 1) throw new Stop(`${found.length} spaces have this name or id; exactly one is needed`);
    print({ name: step, ok: true, detail: '' });

    // The step of a failure is the last call that went out.
    const watched: IntegrationDirectoryPort = {
      isOnline: () => client.isOnline(),
      on: (type, handler) => client.on(type, handler),
      send: (frame) => {
        if (frame.type === 'integration-chat') step = frame.call.op;
        return client.send(frame);
      },
    };
    await createGoogleChatApi({ directory: watched }).postFile(
      workspaceId,
      { space: found[0]!.space, thread: null, viewer: null },
      { key: `file-trial-${randomUUID()}`, what: 'file', name: FILE_NAME, bytes: Buffer.from(PATCH) },
      { signal: AbortSignal.timeout(SEND_MS) },
    );
    print({ name: 'upload', ok: true, detail: '' });
    print({ name: 'post', ok: true, detail: `${Buffer.byteLength(PATCH)} bytes` });
    return { ok: true, restart };
  } catch (error) {
    print({ name: step, ok: false, detail: reasonOf(error) });
    return { ok: false, restart };
  } finally {
    client.stop();
  }
}

async function main(args: readonly string[]): Promise<boolean> {
  const print = (step: Step): void => console.log(stepLine(step));
  const [flag, space, ...more] = args;
  if (flag !== '--space' || space === undefined || space === '' || more.length > 0) throw new Stop('usage: --space <the name or id of the test space>');
  const [account, identity, key, directory] = await Promise.all([readAccount(), readEnvironmentIdentity(), readMachineKey(), readDirectoryUrl()]);
  if (account === null || identity === null || key === null) throw new Stop('this Overdeck home is not signed in to overdeck.ai');
  if ('error' in directory) throw new Stop('the address of the directory in config.yaml cannot be used');
  print({ name: 'files', ok: true, detail: '' });

  const { ok, restart } = await sendTrialFile(space, {
    readAccount: async () => account,
    readDirectoryUrl: async () => directory,
    identity: async () => identity,
    machineKey: async () => key,
    endpoints: () => [],
    endpointsHash: () => '',
    serverVersion: 'file-trial',
    linkedEnvironmentIds: () => new Set(),
    openSocket: defaultOpenSocket,
    random: Math.random,
    log: () => {},
    debug: () => {},
  }, print);
  if (restart) console.log('The running dashboard has lost its connection to overdeck.ai. Run `pan restart` now.');
  return ok;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (!(await main(process.argv.slice(2)))) process.exitCode = 1;
  } catch (error) {
    // A message of a reader names a path of the home, never what is in the file.
    console.log(stepLine({ name: 'files', ok: false, detail: error instanceof Error ? error.message : 'unexpected error' }));
    process.exitCode = 1;
  }
}
