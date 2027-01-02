#!/usr/bin/env node
/**
 * PAN-8322: a conversation with the real Codex in the packed Windows app, for a new user who has no Claude Code.
 * Only OpenAI's API is a stand-in (`stand-in-openai.mjs`), and the sign-in is made up.
 *
 * Usage: node codex-conversation.mjs <Overdeck.exe> <output folder>
 *
 * The steps follow the user: get Codex with one button, sign in, write, let it run a command, answer its
 * question, stop, resume, and one start that fails. `trial-kit.mjs` holds what the trial of Claude Code needs too.
 *
 * Overdeck writes the `config.toml` of a conversation new at each launch. So the workflow names the
 * address of the stand-in in the system's own file, `C:\ProgramData\OpenAI\Codex\config.toml`.
 *
 * PAN-8319: the app starts once here, and its messages come from outside the first screen. So at the end this trial also
 * shows that the browser of Overdeck is missing until a first message from that screen has gone out, and comes then.
 *
 * It does not prove that a real model asks with this tool, or that OpenAI accepts a sign-in.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, globSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  app, appLog, closeApp, conversation, DIALOG, followConversation, herdr, home, messages, name, nothingMissing, noToolWindow,
  ORIGIN, pidsOf, readHerdrPaneText, reply, request, row, say, signInWithoutWindow, startApp, step, toolsArrive, toolsNamed, trial,
  until, waitsFor, watchWindows, windowsAsBefore, windowsOfApp, withoutPrograms,
} from './trial-kit.mjs';

const { QUESTION, startStandInOpenAi } = await import('./stand-in-openai.mjs');

/** The workflow writes this port into the system's settings of Codex. */
const PORT = 18322;
const MODEL = 'gpt-6-luna';
/**
 * PAN-8318: without `~/Projects` a conversation without a project gets a folder of its own, because Codex's
 * sandbox refuses the whole profile.
 */
const thing = join(homedir(), 'Overdeck', 'first message');
const nativeAuth = join(homedir(), '.codex', 'auth.json');
const agentFolder = () => join(home, 'agents', `conv-${name}`);
const codexHome = () => join(agentFolder(), 'codex-home-v2');
const threadId = () => readFileSync(join(agentFolder(), 'codex-thread-id'), 'utf8').trim();
/** The session files that hold the first answer. */
const transcripts = () => globSync('sessions/**/rollout-*.jsonl', { cwd: codexHome() }).map((file) => join(codexHome(), file))
  .filter((file) => readFileSync(file, 'utf8').includes('mock-reply:first message'));
const installs = async () => JSON.parse(await request('GET', '/api/prereqs/installs')).targets;

const api = await startStandInOpenAi(PORT);
/** How often the stand-in answered with these words. */
const answered = (words) => api.requests.filter(({ item }) => item.content?.[0].text === `mock-reply:${words}`).length;
const answeredOnce = (words) => {
  if (answered(words) !== 1) throw new Error(`"${words}" was answered ${answered(words)} times`);
};
/** PAN-8319: whether the browser of Overdeck is there, and what its download does. */
const viewer = async () => {
  const { engine, install } = JSON.parse(await request('GET', '/api/browser/status'));
  return { missing: !engine.ok && engine.reason === 'engine_not_installed', ready: engine.ok, download: install?._tag };
};
const noDownloadYet = async () => {
  const now = await viewer();
  if (!now.missing || now.download !== 'Idle') throw new Error(JSON.stringify(now));
};
/** What waits for the user in this conversation, such as an approval. */
const waiting = async () => {
  const { pendingInputKinds, pendingAskUserQuestion } = await row();
  return pendingInputKinds?.length > 0 || pendingAskUserQuestion ? JSON.stringify({ pendingInputKinds, pendingAskUserQuestion }) : null;
};

/** Let Codex write a file with a command, without a question to the user or to its reviewer. */
async function commandWrites(folder) {
  const file = join(folder, 'mock-output.txt');
  if (existsSync(file)) throw new Error(`${file} is already there`);
  const before = api.requests.length;
  const since = () => api.requests.slice(before);
  const done = () => since().find(({ item }) => item.content?.[0].text.startsWith('mock-reply:done'));
  await say('run a command please');
  await until('the result of the command', 90_000, async () => {
    const asked = await waiting();
    if (asked) throw new Error(`the conversation waits: ${asked}`);
    return done();
  });
  if (!existsSync(file)) throw new Error(`the command gave ${JSON.stringify(done().result)}`);
  if (readFileSync(file, 'utf8').trim() !== 'mock-output') throw new Error(`${file} holds ${JSON.stringify(readFileSync(file, 'utf8'))}`);
  if (since().some(({ review }) => review)) throw new Error('the reviewer was asked');
  return file;
}

/** A ChatGPT sign-in that nobody issued: its tokens have no signature, and they end in 30 days. */
function madeUpSignIn() {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const account = { chatgpt_plan_type: 'free', chatgpt_account_id: 'made-up-account', chatgpt_user_id: 'made-up-user' };
  const token = [
    { alg: 'none', typ: 'JWT' },
    { exp: Math.floor(Date.now() / 1000) + 30 * 24 * 3600, email: 'trial@overdeck.invalid', 'https://api.openai.com/auth': account },
    'unsigned',
  ].map(part).join('.');
  return {
    auth_mode: 'chatgpt', OPENAI_API_KEY: null,
    tokens: { id_token: token, access_token: token, refresh_token: 'made-up', account_id: account.chatgpt_account_id },
    last_refresh: new Date().toISOString(),
  };
}

/** Only the session of a person may answer a question, so get one as the page does when it opens. */
async function answerAsPage(id, answer) {
  const session = await fetch(`${ORIGIN}/api/dashboard/session`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'x-overdeck-internal-token': readFileSync(join(home, 'internal-token'), 'utf8').trim(), connection: 'close' },
  });
  const { csrfToken } = await session.json();
  const response = await fetch(`${ORIGIN}/api/questions/${id}/answer`, {
    method: 'POST',
    headers: {
      origin: ORIGIN, 'content-type': 'application/json', connection: 'close',
      cookie: session.headers.getSetCookie().map((cookie) => cookie.split(';')[0]).join('; '), 'x-overdeck-csrf-token': csrfToken,
    },
    body: JSON.stringify({ answer }),
  });
  if (!response.ok) throw new Error(`the answer got ${response.status} ${await response.text()}`);
}

await trial(async () => {
  await step('a new user, without Git, Node.js, Herdr, Claude Code and Codex', async () => {
    withoutPrograms(['git', 'node', 'herdr', 'claude', 'codex']);
    for (const folder of [join(homedir(), '.codex'), join(homedir(), 'Projects'), join(homedir(), 'Overdeck')]) if (existsSync(folder)) throw new Error(`there is a ${folder}`);
  });
  await step('every visible window is recorded', watchWindows);
  await step('the app starts, and its dashboard is healthy', startApp);
  await step('the page names Node.js, Git and Herdr with their size', toolsNamed);
  await step('the app gets Node.js, Git and Herdr by itself', toolsArrive);

  await step('one request installs Codex, and no Claude Code comes', async () => {
    await request('POST', '/api/prereqs/installs/codex');
    const job = await until('the end of the install', 10 * 60_000, async () => {
      const { codex } = await installs();
      return ['succeeded', 'failed'].includes(codex.job.state) && codex.job;
    });
    if (job.state !== 'succeeded') throw new Error(JSON.stringify(job));
    const found = globSync('node_modules/@openai/**/bin/codex.exe', { cwd: join(homedir(), '.local') });
    if (found.length !== 1) throw new Error(`found ${found.length} programs: ${found.join(', ')}`);
    const { status, stdout, stderr, error } = spawnSync(join(homedir(), '.local', found[0]), ['--version'], { encoding: 'utf8', windowsHide: true });
    if (status !== 0) throw new Error(`codex --version: ${error ?? stderr}`);
    const { claude } = await installs();
    if (claude.job.state !== 'idle' || existsSync(join(homedir(), '.local', 'node_modules', '@anthropic-ai'))) throw new Error(`Claude Code came too: ${JSON.stringify(claude)}`);
    return `${stdout.trim()}, ${found[0]}`;
  });

  await step('the sync of the app has run, and left the browser of Overdeck out', async () => {
    await until('the sync', 3 * 60_000, async () => JSON.parse(await request('GET', '/api/sync-status')).autoSync.lastRunAt);
    return noDownloadYet();
  });

  await step('a message without a project is kept, and asks for the sign-in', async () => {
    followConversation(JSON.parse(await request('POST', '/api/conversations', { message: 'first message', harness: 'codex', model: MODEL })));
    const said = await waitsFor(/signed in$/, 60_000);
    if (!said.includes('"kind":"sign-in","terminal":"codex"')) throw new Error(`no button for the sign-in: ${said}`);
    return `${name} ${said}`;
  });
  await step('the conversation starts in the new folder "Overdeck\\first message"', async () => {
    const { cwd } = await row();
    if (cwd !== thing || !existsSync(thing) || existsSync(join(homedir(), 'Projects'))) throw new Error(`it starts in ${cwd}`);
    return cwd;
  });

  await step('the sign-in button opens the login of Codex in a terminal', async () => {
    const { sessionName } = JSON.parse(await request('POST', '/api/prereqs/terminals/codex'));
    let pane;
    const address = await until('the login in a pane', 60_000, async () => {
      const { snapshot } = await herdr.call('session.snapshot', {});
      pane = snapshot.panes.find(({ tokens }) => tokens?.dashboardTerminal === sessionName)?.pane_id;
      if (!pane) throw new Error(`no pane belongs to ${sessionName}`);
      const shown = (await readHerdrPaneText(pane, 200, 'recent', herdr)).replace(/\s+/g, '');
      const found = /https:\/\/auth\.openai\.com\/[\w/]+/.exec(shown)?.[0];
      if (!found) throw new Error(`the pane shows ${JSON.stringify(shown.slice(-500))}`);
      return found;
    });
    await herdr.call('pane.close', { pane_id: pane });
    await until('the end of the login', 20_000, () => pidsOf('codex.exe').length === 0);
    return address;
  });

  await step('the same login runs without a window, and ends when the page stops it', () => signInWithoutWindow('codex'));

  await step('after the sign-in the kept message is sent and answered once', async () => {
    mkdirSync(join(homedir(), '.codex'), { recursive: true });
    writeFileSync(nativeAuth, JSON.stringify(madeUpSignIn(), null, 2));
    await reply('first message', 150_000);
    const { startWait, spawnError } = await row();
    if (startWait || spawnError) throw new Error(`the row still says ${JSON.stringify({ startWait, spawnError })}`);
    answeredOnce('first message');
  });

  await step('it answers a second message', async () => {
    await say('second message');
    await reply('second message');
    answeredOnce('second message');
  });

  await step('ChatGPT, the only account that is signed in, becomes the default of new conversations', async () => {
    const report = async () => JSON.parse(await request('GET', '/api/prerequisites?refresh=1'));
    const { startAccount, codingAgents } = await report();
    if (startAccount?.becomesDefault !== 'chatgpt') throw new Error(`the report says ${JSON.stringify(startAccount)} for ${codingAgents?.defaultModel}`);
    // Home sends this as soon as it reads that report.
    const { model } = JSON.parse(await request('POST', '/api/start-account', { account: 'chatgpt' }));
    const after = await report();
    if (after.codingAgents.defaultHarness !== 'codex' || after.codingAgents.defaultModel !== model || after.startAccount.becomesDefault) {
      throw new Error(`afterwards it says ${JSON.stringify([after.startAccount, after.codingAgents.defaultModel, after.codingAgents.defaultHarness])}`);
    }
    return model;
  });

  await step('a command writes a file into that folder, and neither the user nor a reviewer is asked', () => commandWrites(thing));

  await step('the page shows a question of Codex, and the answer given there arrives', async () => {
    const question = async () => JSON.parse(await request('GET', '/api/questions')).questions.find(({ title }) => title === QUESTION);
    await say('ask me something');
    const { id, choices } = await until('the open question', 60_000, async () => {
      const asked = await question();
      return asked?.status === 'open' && asked;
    });
    await answerAsPage(id, 'Blue');
    await reply('answered Blue');
    answeredOnce('answered Blue');
    await until('no open question', 60_000, async () => !await question());
    return choices.map(({ label }) => label).join(', ');
  });

  await step('Codex reads the settings that Overdeck wrote, with the folder of this user in them', async () => {
    const settings = readFileSync(join(codexHome(), 'config.toml'), 'utf8');
    const notify = /^notify = (.*)$/m.exec(settings)?.[1];
    if (!notify || !existsSync(JSON.parse(notify)[1])) throw new Error(`notify is ${notify}`);
    // Codex goes on with its own defaults when it cannot read the file, and says so in one line.
    const events = readFileSync(join(agentFolder(), 'appserver-events.jsonl'), 'utf8');
    const complaint = events.split('\n').find((line) => /invalid configuration|error loading config/i.test(line));
    if (complaint) throw new Error(complaint);
    return notify;
  });

  await step('a sign-in that Codex renews comes back to the file of the user', async () => {
    const copy = join(codexHome(), 'auth.json');
    for (const file of [copy, nativeAuth]) if (!lstatSync(file).isFile()) throw new Error(`${file} is no file of its own`);
    const renewed = JSON.parse(readFileSync(copy, 'utf8'));
    renewed.last_refresh = new Date(Date.now() + 1_000).toISOString();
    renewed.tokens.refresh_token = 'made-up-and-renewed';
    writeFileSync(copy, JSON.stringify(renewed, null, 2));
    await until('the renewed sign-in', 5_000, () => JSON.parse(readFileSync(nativeAuth, 'utf8')).last_refresh === renewed.last_refresh);
  });

  let thread;
  await step('stop ends Codex', async () => {
    thread = threadId();
    if (pidsOf('codex.exe').length === 0) throw new Error('no codex.exe runs before the stop');
    await request('POST', conversation('stop'));
    await until('the end of codex.exe', 20_000, () => pidsOf('codex.exe').length === 0);
  });

  await step('resume continues the same thread', async () => {
    await request('POST', conversation('resume'), {}, 90_000);
    await until('the active conversation in the list', 30_000, async () => (await row()).status === 'active');
    await say('third message');
    await reply('third message');
    answeredOnce('third message');
    if (threadId() !== thread) throw new Error(`the thread was ${thread} and is ${threadId()}`);
    const found = transcripts();
    if (found.length !== 1) throw new Error(`the conversation has ${found.length} session files: ${found.join(', ')}`);
    const all = [await messages(), readFileSync(found[0], 'utf8')];
    for (const words of ['first message', 'second message', 'done mock-output', 'answered Blue', 'third message']) {
      if (!all.every((where) => where.includes(`mock-reply:${words}`))) throw new Error(`the answer "${words}" is gone`);
    }
    return thread;
  });

  const firstConversation = name;
  await step('until now the browser of Overdeck is missing, and nothing downloads it', noDownloadYet);
  await step('a first message from the first screen goes out, and begins the download', async () => {
    await request('PUT', '/api/home-view', { view: 'simple' });
    followConversation(JSON.parse(await request('POST', '/api/conversations', { message: 'a wish', harness: 'codex', model: MODEL, homeView: 'simple' })));
    await reply('a wish', 150_000);
    const now = await viewer();
    if (!now.ready && now.download !== 'Running') throw new Error(JSON.stringify(now));
    return JSON.stringify(now);
  });
  await step('the browser of Overdeck comes', () => until('the browser', 8 * 60_000, async () => {
    const now = await viewer();
    if (now.download === 'Failed') throw new Error(await request('GET', '/api/browser/status'));
    return now.ready;
  }));
  await step('the first conversation is the one to go on with', async () => {
    await request('POST', conversation('stop'));
    followConversation({ name: firstConversation });
    await request('PUT', '/api/home-view', { view: 'everything' });
  });

  await step('no tool opened a window', async () => noToolWindow());
  await step('CLIProxy is not on the disk, and the settings of Windows are as before', async () => windowsAsBefore());
  await step('no page and no log says that something is missing', nothingMissing);

  await step('a start that fails says why, and Try again starts it after the repair', async () => {
    const host = join(dirname(app), 'resources', 'dist', 'codex-app-server-host.js');
    const find = async (wanted) => JSON.parse(await request('GET', '/api/conversations')).find((conv) => conv.name === wanted);
    renameSync(host, `${host}.away`);
    let failed;
    try {
      const { name: second } = JSON.parse(await request('POST', '/api/conversations', { message: 'after the repair', model: MODEL, harness: 'codex' }));
      failed = await until('the reason of the failed start', 120_000, async () => {
        const conv = await find(second);
        return conv?.startWait?.state === 'failed' && conv;
      });
    } finally {
      renameSync(`${host}.away`, host);
    }
    const { startWait, spawnError } = failed;
    if (!startWait.line.includes('a part of Overdeck is missing') || !spawnError.includes('codex-app-server-host.js')) {
      throw new Error(JSON.stringify({ startWait, spawnError }));
    }
    const action = (verb) => `/api/conversations/${encodeURIComponent(failed.name)}/${verb}`;
    await request('POST', action('resume'), {}, 90_000);
    await until('the answer in that conversation', 90_000, async () => (await request('GET', action('messages'))).includes('mock-reply:after the repair'));
    await request('POST', action('stop'));
    return startWait.line;
  });

  await step('each clean-up of leftover programs worked, and nothing asked for ps', async () => {
    const line = readFileSync(appLog, 'utf8').split('\n').find((text) => /failed to cleanup runtime processes|spawn ps ENOENT/.test(text));
    if (line) throw new Error(line);
  });

  await step('Herdr and Codex live on after the app ends', async () => {
    windowsOfApp(DIALOG, { close: true });
    await until('the end of the dialogs', 30_000, () => windowsOfApp(DIALOG).length === 0);
    const ended = await closeApp();
    if (pidsOf('codex.exe').length === 0) throw new Error('codex.exe ended with the app');
    return ended;
  });
}, () => {
  writeFileSync(join(home, 'logs', 'stand-in-openai.log'), api.requests.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
  if (!name) return [];
  // The pane closes with its host, so start the launcher once more to read what the host says.
  const output = join(home, 'logs', 'launcher-output.log');
  const { stdout, stderr } = spawnSync(join(home, 'tools', 'bin', 'git', 'bin', 'bash.exe'), [join(home, 'conversations', `conv-${name}`, 'launcher.sh')], {
    encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  writeFileSync(output, `${stdout}\n--- stderr\n${stderr}`);
  return [join(codexHome(), 'config.toml'), output, ...transcripts()];
});
