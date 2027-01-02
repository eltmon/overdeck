#!/usr/bin/env node
/**
 * PAN-531: a conversation in the packed Windows app.
 * PAN-8131: the app gets Git, Node.js and Herdr by itself, and changes nothing else.
 * PAN-8132: with the real Claude Code, from the first message of a new user to a resume. Only the
 * API behind it is a stand-in (`stand-in-api.mjs`).
 * PAN-8238: files attached to a message reach that API as they are, and an install of Claude Code
 * that is cut off is done again.
 * PAN-8228: a close request ends the app at its first start, after its dialog and with it open.
 * PAN-8317: the sign-in also runs without a window, and ends when the page says so.
 * PAN-8315: that dialog waits while Home shows the first screen, so it comes at the second start.
 * PAN-8318: without `~/Projects` the conversation starts in a folder of its own, which Explorer can open.
 * PAN-8319: a wish from the first screen becomes a game, which plays in the browser of Overdeck, changes there, and
 * opens in the browser of Windows too.
 * PAN-8320: Home lists that game with a picture, and both are there after the app has started again.
 *
 * Usage: node first-conversation.mjs <Overdeck.exe> <output folder>
 *
 * `trial-kit.mjs` holds what the trial of Codex needs too (PAN-8322).
 * The workflow bundles this file with `bun build`; `visible-windows.ps1` must lie beside
 * it. The computer must have no Git, Node.js, Herdr or Claude Code. The script changes
 * the settings of Claude Code, so it refuses to run where Overdeck is already set up.
 * It starts the app as a user does and then talks to it only through the routes that
 * the window uses. A step
 * that fails ends the script with exit code 1. The output folder then holds the
 * app's own output, the logs, the launcher and the text of every pane.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, globSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

import { WebSocket } from 'ws';

import {
  app, APP_WINDOW, ask, closeApp, conversation, DIALOG, followConversation, herdr, home, messages, name,
  nothingMissing, noToolWindow, ORIGIN, ownHeaders, pidsOf, powershell, readHerdrPaneText, reply, request, row, say, signInWithoutWindow, sleep,
  startApp, step, text, tool, tools, toolsArrive, toolsNamed, trial, until, waitsFor, watchWindows, windowsAsBefore, windowsOfApp,
  withoutPrograms,
} from './trial-kit.mjs';

const { QUESTION, startStandInApi } = await import('./stand-in-api.mjs');
const { attachmentMention } = await import('../../packages/contracts/src/attachment-mentions.ts');

/** Do what makes Overdeck install Claude Code, and return the process id of its npm. */
async function catchNpm(startInstall) {
  // PowerShell needs a second to start, so it looks for npm before there is one.
  const look = spawn('powershell.exe', ['-NoProfile', '-Command',
    "'ready'; do { $npm = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*npm-cli.js*install*' } } until ($npm); @($npm)[0].ProcessId",
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  let printed = '';
  look.stdout.setEncoding('utf8').on('data', (chunk) => { printed += chunk; });
  try {
    await until('PowerShell', 60_000, () => printed.includes('ready'));
    startInstall();
    const deadline = Date.now() + 5 * 60_000;
    while (!/\d+\s/.test(printed)) {
      if (Date.now() > deadline) throw new Error('no npm was seen');
      await sleep(10);
    }
    return /\d+/.exec(printed)[0];
  } finally {
    look.kill();
  }
}

/** A real PNG of one color, 32 by 32 pixels. */
function png(gray) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [length, sum] = [data.length, crc32(body)].map((number) => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(number); return bytes; });
    return Buffer.concat([length, body, sum]);
  };
  const size = 32;
  // Eight bits for each color, red, green and blue. Every row begins with the number of its filter, 0.
  const header = Buffer.from([0, 0, 0, size, 0, 0, 0, size, 8, 2, 0, 0, 0]);
  const row = Buffer.concat([Buffer.alloc(1), Buffer.alloc(size * 3, gray)]);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array(size).fill(row)))), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Send a file as paste, drop and the button do, and return the path that the page puts into the message. */
async function upload(route, { file, type, bytes }) {
  const form = new FormData();
  form.set('file', new Blob([bytes], { type }), file);
  form.set('filename', file);
  form.set('mimeType', type);
  const { path } = JSON.parse(await request('POST', route, form));
  if (!path?.includes('/conversation-attachments/')) throw new Error(`the page cannot use the path ${path}`);
  return path;
}

/** The page can show this picture of the conversation. */
async function showsPicture({ path, bytes }) {
  const response = await ask('GET', conversation(`attachments/${basename(path)}`));
  const type = response.headers.get('content-type');
  if (response.status !== 200 || type !== 'image/png') throw new Error(`the picture came with ${response.status} and ${type}`);
  if (!bytes.equals(Buffer.from(await response.arrayBuffer()))) throw new Error('the picture has other bytes');
}
const claudeHome = join(homedir(), '.claude');
const claudeSettings = join(claudeHome, 'settings.json');
/** The transcripts that hold the first answer. Background calls, such as the one for the title, have their own. */
const transcripts = () => globSync('projects/*/*.jsonl', { cwd: claudeHome })
  .filter((file) => readFileSync(join(claudeHome, file), 'utf8').includes('mock-reply:first message'));
/** Wait for the dialog about Windows. It has to disable the window, or closing with it open proves nothing. */
const noticeOpen = () => until('the dialog "Overdeck on Windows" in front of the disabled window', 60_000, () =>
  windowsOfApp(DIALOG).some(({ title }) => title === 'Overdeck on Windows') && windowsOfApp(APP_WINDOW).some(({ enabled }) => !enabled));

const NOTE = 'Die Wörter stehen nur in dieser Datei.';
const picture = { file: 'Bild für Jörg.png', type: 'image/png', bytes: png(120) };
const secondPicture = { file: 'zweites Bild für Jörg.png', type: 'image/png', bytes: png(200) };
const note = { file: 'Notiz für später.txt', type: 'text/plain', bytes: Buffer.from(`${NOTE}\n`) };

/** PAN-8318: the folder of the conversation, and the folder that Overdeck must not make. */
const thing = join(homedir(), 'Overdeck', 'first message');
const noProjects = () => {
  if (existsSync(join(homedir(), 'Projects'))) throw new Error('there is a folder Projects');
};
/** How many windows of Explorer show `thing`; with `close`, they are closed too. */
const explorerAtThing = ({ close = false } = {}) => Number(powershell(
  `$at = @((New-Object -ComObject Shell.Application).Windows() | Where-Object { $_.LocationURL -and ([uri]$_.LocationURL).LocalPath -eq '${thing.replaceAll("'", "''")}' }); $at.Count${close ? '; $at | ForEach-Object { $_.Quit() }' : ''}`,
).split(/\r?\n/)[0]);

/** PAN-8319: a wish of the first screen, and the folder of the game that comes of it. */
const WISH = 'A small game with a spaceship';
const gameFolder = join(homedir(), 'Overdeck', WISH);
const result = async () => JSON.parse(await request('GET', conversation('result')));
/** What Home shows on the next day: the newest thing. */
const newestThing = async () => JSON.parse(await request('GET', '/api/things')).things[0];
/** The bytes of its picture, which has to be a JPEG. */
async function pictureOfGame() {
  const response = await ask('GET', conversation('result/picture'));
  const type = response.headers.get('content-type');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (response.status !== 200 || type !== 'image/jpeg' || bytes.subarray(0, 2).toString('hex') !== 'ffd8') throw new Error(`the picture came with ${response.status}, ${type} and ${bytes.length} bytes`);
  return bytes;
}
const showResult = async () => JSON.parse(await request('POST', conversation('result/tab'))).tabId;
const titleOf = (tabId, title) => until(`the title "${title}" in the browser of Overdeck`, 60_000, async () => {
  const { navStatus } = JSON.parse(await request('GET', `/api/browser/tabs/${encodeURIComponent(tabId)}`));
  return navStatus.title === title && title;
});
/** Presses Enter in a tab as "Play" does: take control, wait for it, then the key. The window of the app shows the game too. */
async function pressEnter(tabId) {
  const socket = new WebSocket(`${ORIGIN.replace('http', 'ws')}/ws/browser?tabId=${encodeURIComponent(tabId)}`, { headers: ownHeaders() });
  const send = (input) => socket.send(JSON.stringify(input));
  let failed = '';
  let inControl = false;
  socket.on('error', (error) => { failed = text(error); });
  socket.on('close', (code, reason) => { failed ||= `it closed with ${code} ${reason}`; });
  socket.on('message', (data, isBinary) => {
    if (isBinary) return send({ type: 'ack' });
    const output = JSON.parse(data.toString());
    if (output.type !== 'control') return;
    inControl = output.controller === 'you';
    if (!inControl) send({ type: 'takeControl' });
  });
  try {
    await until('the control of the page', 30_000, () => { if (failed) throw new Error(`/ws/browser: ${failed}`); return inControl; });
    const enter = { type: 'key', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0 };
    send({ ...enter, action: 'down', text: '\r' });
    send({ ...enter, action: 'up' });
    await titleOf(tabId, 'Playing');
  } finally {
    socket.close();
  }
}

const api = await startStandInApi(0, gameFolder);
const reachedApi = ({ bytes }) => api.received.some(({ type, source }) => type === 'image' && source.data === bytes.toString('base64'));
let signInPane;
await trial(async () => {
  const project = join(homedir(), 'first project');
  await step('a new user, without Git, Node.js, Herdr and Claude Code', async () => {
    withoutPrograms(['git', 'node', 'herdr', 'claude']);
    mkdirSync(project);
    writeFileSync(join(project, 'README.md'), 'first project\n');
  });

  await step('every visible window is recorded', watchWindows);

  await step('the app starts, and its dashboard is healthy', startApp);
  await step('the page names Node.js, Git and Herdr with their size', toolsNamed);

  // PAN-8315: the app reads what Home shows when it makes its window. The message below ends the first screen.
  await step('the window opens on the first screen', async () => {
    await until('the window of the app', 60_000, () => windowsOfApp(APP_WINDOW).length > 0);
    const { view } = JSON.parse(await request('GET', '/api/home-view'));
    if (view !== 'simple') throw new Error(`Home shows ${view}`);
  });

  const draftId = randomUUID();
  await step('a picture and a text file, each with a space and an umlaut in its name, are uploaded', async () => {
    for (const file of [picture, note]) file.path = await upload(`/api/conversation-drafts/${draftId}/upload-image`, file);
    return `${picture.path}, ${note.path}`;
  });

  await step('a message sent at once with both files, without a project, is kept until the tools are there', async () => {
    followConversation(JSON.parse(await request('POST', '/api/conversations', { message: 'first message', draftId, attachments: [picture.path, note.path] })));
    return `${name} ${await waitsFor(/^(Installing Claude Code|Setting up Overdeck)/, 20_000)}`;
  });

  await step('its folder is below Overdeck and holds both files, and there is no Projects', async () => {
    const { cwd } = await row();
    if (cwd !== thing) throw new Error(`it starts in ${cwd}`);
    noProjects();
    if (!picture.bytes.equals(readFileSync(join(thing, 'Pictures', 'Picture 1.png')))) throw new Error('the picture in the folder has other bytes');
    // The name that the upload gave the file, without the id in front.
    const own = basename(note.path).replace(/^[0-9a-f-]{36}-/, '');
    const files = readdirSync(join(thing, 'Files'));
    if (files.join() !== own || !note.bytes.equals(readFileSync(join(thing, 'Files', own)))) throw new Error(`Files holds ${files.join(', ')}`);
    return `${cwd}: Pictures\\Picture 1.png, Files\\${own}`;
  });

  await step('the app gets Node.js, Git and Herdr by itself', toolsArrive);

  await step('the app has started Herdr', () => until('an answer of Herdr', 60_000, async () => {
    const { version } = await herdr.call('ping', {});
    return `Herdr ${version}`;
  }));

  await step('the tools are complete, and Windows does not call Herdr a file from the internet', async () => {
    for (const file of [['git', 'cmd', 'git.exe'], ['git', 'bin', 'bash.exe'], ['git', 'LICENSE.txt'], ['git', 'SOURCE.txt'], ['node', 'node.exe'], ['node', 'npm.cmd'], ['herdr', 'herdr.exe']]) {
      if (!existsSync(tool(...file))) throw new Error(`${tool(...file)} is missing`);
    }
    const mark = powershell(`(Get-Item -LiteralPath '${tool('herdr', 'herdr.exe').replaceAll("'", "''")}' -Stream *).Stream -join ' '`);
    if (mark !== ':$DATA') throw new Error(`herdr.exe has the streams "${mark}"`);
    return [['git', 'cmd', 'git.exe'], ['node', 'node.exe'], ['herdr', 'herdr.exe']]
      .map((file) => spawnSync(tool(...file), ['--version'], { encoding: 'utf8', windowsHide: true }).stdout.trim().split('\n')[0]).join(', ');
  });

  await step('the hooks of Claude Code are registered with a Node.js that exists', () => until('the hooks', 60_000, () => {
    const { hooks = {} } = JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8'));
    const ours = Object.values(hooks).flat().flatMap((entry) => entry.hooks).filter((hook) => JSON.stringify(hook).includes('overdeck-hook.cjs'));
    const node = ours[0]?.command;
    if (node && !existsSync(node)) throw new Error(`${node} does not exist`);
    return node && `${ours.length} hooks with ${node}`;
  }));

  await step('the Git that the app got makes the project a repository', async () => {
    for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=probe', '-c', 'user.email=probe@overdeck.invalid', 'commit', '-q', '-m', 'init']]) {
      const { status, stderr, error } = spawnSync(tool('git', 'cmd', 'git.exe'), args, { cwd: project, encoding: 'utf8' });
      if (status !== 0) throw new Error(`git ${args[0]}: ${stderr ?? text(error)}`);
    }
  });

  const claudeInstalls = async () => {
    await until('the end of the install', 6 * 60_000, async () => {
      const { job } = JSON.parse(await request('GET', '/api/prereqs/installs')).targets.claude;
      return ['succeeded', 'failed'].includes(job.state) && job;
    }).then((job) => { if (job.state !== 'succeeded') throw new Error(JSON.stringify(job)); });
    const said = await waitsFor(/signed in$/, 60_000);
    if (!said.includes('"kind":"sign-in","terminal":"claude"')) throw new Error(`no button for the sign-in: ${said}`);
    return said;
  };
  await step('Claude Code installs by itself, and then the message waits for the sign-in', claudeInstalls);

  await step('at the first start no dialog stands over the first screen, and the app closes', async () => {
    const dialogs = windowsOfApp(DIALOG);
    if (dialogs.length > 0) throw new Error(`open: ${dialogs.map(({ title }) => `'${title}'`).join(', ')}`);
    return closeApp();
  });

  // The message came from outside the first screen, so Home shows everything now, and the dialog comes.
  await step('at the next start the app closes after its dialog', async () => {
    await startApp();
    await noticeOpen();
    windowsOfApp(DIALOG, { close: true });
    await until('the end of the dialog, with the window enabled again', 30_000, () =>
      windowsOfApp(DIALOG).length === 0 && windowsOfApp(APP_WINDOW).some(({ enabled }) => enabled));
    return closeApp();
  });

  await step('the app also closes while that dialog is open', async () => {
    // The dialog shows once. Without the mark of it, the next start shows it again.
    const file = join(process.env.APPDATA, 'Overdeck', 'desktop-settings.json');
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...settings, windowsNotice: { ...settings.windowsNotice, revision: 0 } }));
    await startApp();
    await noticeOpen();
    return closeApp();
  });

  await step('an install that ends in the middle, with the app, is done again at the next start', async () => {
    const npmPackage = join(homedir(), '.local', 'node_modules', '@anthropic-ai', 'claude-code');
    const program = join(npmPackage, 'bin', 'claude.exe');
    const size = () => statSync(program, { throwIfNoEntry: false })?.size;
    // Without /T: the tree of the app includes the Herdr server.
    const endApp = () => spawnSync('taskkill', ['/F', '/IM', basename(app)]);
    const appIsGone = () => until('the end of the app', 30_000, () => pidsOf(basename(app)).length === 0);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      endApp();
      await appIsGone();
      rmSync(npmPackage, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      // The app installs Claude Code for the kept message. The cut can come before the start is through.
      const npm = await catchNpm(() => { startApp().catch(() => undefined); });
      // npm first puts a small text file at `claude.exe`. Do nothing slow until npm is ended.
      const deadline = Date.now() + 6 * 60_000;
      while (size() === undefined) {
        if (Date.now() > deadline) throw new Error(`npm put nothing at ${program}`);
        await sleep(10);
      }
      const seen = size();
      spawnSync('taskkill', ['/F', '/T', '/PID', npm]);
      endApp();
      await appIsGone();
      const answer = spawnSync(program, ['--version'], { encoding: 'utf8', windowsHide: true });
      if (answer.status === 0) continue;
      await startApp();
      const said = await waitsFor(/^(I|Still i)nstalling Claude Code/, 30_000);
      return `cut ${attempt}: ${seen} bytes, --version: ${answer.error?.code ?? `exit ${answer.status}`}; then ${said}, then ${await claudeInstalls()}`;
    }
    throw new Error(`each of the three cuts came too late: ${program} starts`);
  });

  await step('the sign-in button opens the login of Claude Code in a terminal', async () => {
    const { sessionName } = JSON.parse(await request('POST', '/api/prereqs/terminals/claude'));
    return until('the login in a pane', 60_000, async () => {
      const { snapshot } = await herdr.call('session.snapshot', {});
      signInPane = snapshot.panes.find(({ tokens }) => tokens?.dashboardTerminal === sessionName)?.pane_id;
      if (!signInPane) throw new Error(`no pane belongs to ${sessionName}`);
      const shown = (await readHerdrPaneText(signInPane, 200, 'recent', herdr)).replace(/\s+/g, '');
      const address = /https:\/\/claude\.(ai|com)\/[\w/]*oauth\/authorize/.exec(shown)?.[0];
      if (!address) throw new Error(`the pane shows ${JSON.stringify(shown.slice(-500))}`);
      return address;
    });
  });

  await step('the same login runs without a window, and ends when the page stops it', () => signInWithoutWindow('claude'));

  await step('after the sign-in the kept message is sent and answered', async () => {
    // Nobody can sign in here. A gateway token is a sign-in too, and it sends Claude Code to the stand-in API.
    const settings = JSON.parse(readFileSync(claudeSettings, 'utf8'));
    settings.env = { ...settings.env, ANTHROPIC_BASE_URL: api.url, ANTHROPIC_AUTH_TOKEN: 'stand-in', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
    writeFileSync(claudeSettings, `${JSON.stringify(settings, null, 2)}\n`);
    await herdr.call('pane.close', { pane_id: signInPane });
    await reply('first message', 150_000);
    const { startWait, spawnError } = await row();
    if (startWait || spawnError) throw new Error(`the row still says ${JSON.stringify({ startWait, spawnError })}`);
    const sent = readFileSync(join(claudeHome, transcripts()[0]), 'utf8').split('\n')
      .filter((line) => line.includes('mock-reply:first message') && JSON.parse(line).type === 'assistant').length;
    if (sent !== 1) throw new Error(`the message was answered ${sent} times`);
  });

  await step('the agent could read both files, and the page shows the picture', async () => {
    if (!reachedApi(picture)) throw new Error('the picture did not reach the API');
    if (!api.received.some(({ type, text: words }) => type === 'text' && words.includes(NOTE))) throw new Error('the words of the text file did not reach the API');
    await showsPicture(picture);
  });

  await step('no tool opened a window', async () => noToolWindow());

  await step('"Show the files" lists the folder, and opens it in Explorer', async () => {
    noProjects();
    const list = JSON.parse(await request('GET', conversation('files')));
    if (list.state !== 'there' || list.place.join('\\') !== 'Overdeck\\first message' || !list.opens) throw new Error(JSON.stringify(list));
    if (explorerAtThing() !== 0) throw new Error('a window of Explorer shows the folder before the request');
    await request('POST', conversation('files/open'));
    // The user of the runner has the desktop. Another user, started beside it, may get no window of Explorer.
    const seen = await until('a window of Explorer at the folder', 60_000, () => explorerAtThing({ close: true }))
      .catch((error) => { if (userInfo().username === 'runneradmin') throw error; return 0; });
    return seen ? `${seen} window of Explorer at ${thing}, closed again` : `no window of Explorer for ${userInfo().username}, who has no desktop; the request was taken`;
  });

  await step('its pane runs the Git Bash that the app got', async () => {
    const running = powershell('(Get-Process bash).Path | Sort-Object -Unique').split(/\r?\n/).filter(Boolean);
    if (running.length === 0 || running.some((path) => !path.toLowerCase().startsWith(tools.toLowerCase()))) throw new Error(`bash runs from: ${running.join(', ') || 'nowhere'}`);
    return running.join(', ');
  });

  await step('it answers a second message with another picture', async () => {
    secondPicture.path = await upload(conversation('upload-image'), secondPicture);
    const mention = attachmentMention(secondPicture.path);
    await say(`${mention}\nsecond message`);
    await reply('second message');
    if (!reachedApi(secondPicture)) throw new Error(`the picture did not reach the API with ${mention}`);
    await showsPicture(secondPicture);
    return mention;
  });

  await step('a command runs without a prompt, because the hook allows it', async () => {
    await say('run a command please');
    await reply('done mock-output');
    const log = join(home, 'logs', 'auto-approve.log');
    if (!readFileSync(log, 'utf8').includes(`AGENT=conv-${name} tool=Bash`)) throw new Error(`${log} does not name the command`);
  });

  /** The agent asks, `pending` finds the id of the question, `answer` answers it, and the agent replies. */
  const question = async (pending, answer) => {
    const asText = `I would like to know: ${QUESTION}`;
    const replied = 'mock-reply:answered';
    const times = async (words) => (await messages()).split(words).length - 1;
    const before = { [asText]: await times(asText), [replied]: await times(replied) };
    const again = async (words) => await times(words) > before[words];
    await say('ask me something');
    const toolUseId = await until('the pending question', 60_000, pending);
    await until('the question as text', 60_000, () => again(asText));
    await answer(toolUseId);
    await until('the reply to the answer', 90_000, () => again(replied));
    await until('no pending question', 30_000, async () => !await pending());
  };

  await step('the page shows a question of the agent, and the answer given there arrives', () => question(async () => {
    const waiting = JSON.parse(await request('GET', '/api/conversations/pending-input')).find((conv) => conv.name === name)?.pendingAskUserQuestion;
    return waiting?.questions.some((asked) => asked.question === QUESTION) && waiting.toolUseId;
  }, (toolUseId) => request('POST', conversation('message'), {
    // As `buildPendingAnswerRequest` of the page writes it.
    message: `Operator answered the pending question:\n\nQ: ${QUESTION}\nA: Blue`, answersToolUseId: toolUseId,
  })));

  await step('a question is also pending on the agent route, and an answer sent there arrives', () => {
    const agent = `/api/agents/${encodeURIComponent(`conv-${name}`)}`;
    return question(async () => {
      const { questions } = JSON.parse(await request('GET', `${agent}/pending-questions`));
      return questions.find((set) => set.questions.some((asked) => asked.question === QUESTION))?.toolId;
    }, async (toolUseId) => {
      const { deliveryOk, failure } = JSON.parse(await request('POST', `${agent}/answer-question`, { answers: ['Blue'], toolUseId }));
      if (!deliveryOk) throw new Error(`the answer was not delivered: ${failure}`);
    });
  });

  await step('stop ends the agent', async () => {
    if (pidsOf('claude.exe').length === 0) throw new Error('no claude.exe runs before the stop');
    await request('POST', conversation('stop'));
    await until('the end of claude.exe', 20_000, () => pidsOf('claude.exe').length === 0);
    // A stop deletes the attachments that no message names.
    await showsPicture(picture);
  });

  await step('resume continues the same session', async () => {
    await request('POST', conversation('resume'), {}, 90_000);
    // The route leaves the row `ended`. The list, or the pass every 10 s, sees the agent and sets it `active`.
    await until('the active conversation in the list', 30_000, async () => (await row()).status === 'active');
    await say('third message');
    await reply('third message');
    const found = transcripts();
    if (found.length !== 1) throw new Error(`the conversation has ${found.length} transcripts: ${found.join(', ')}`);
    const all = [await messages(), readFileSync(join(claudeHome, found[0]), 'utf8')];
    for (const words of ['first message', 'second message', 'done mock-output', 'answered', 'third message']) {
      if (!all.every((where) => where.includes(`mock-reply:${words}`))) throw new Error(`the answer "${words}" is gone`);
    }
    return `one transcript, ${found[0]}`;
  });

  // PAN-8319. The view of Home went back to everything above, so this is the switch of the person.
  const firstConversation = name;
  let tab;
  let madeVersion;
  await step('a wish from the first screen is being made, and has no result yet', async () => {
    await request('PUT', '/api/home-view', { view: 'simple' });
    followConversation(JSON.parse(await request('POST', '/api/conversations', { message: WISH, homeView: 'simple' })));
    const { page, ended } = await result();
    if (page || ended) throw new Error(JSON.stringify({ page, ended }));
  });

  await step('the game is there, with its title', async () => {
    const made = await until('the end of the first turn with a page', 150_000, async () => { const now = await result(); return now.ended && now.page && now; });
    if (made.name !== WISH || made.kind !== 'game' || made.page.title !== 'Space game' || !made.here || !made.opens) throw new Error(JSON.stringify(made));
    if (!existsSync(join(gameFolder, 'index.html'))) throw new Error(`no index.html in ${gameFolder}`);
    madeVersion = made.page.version;
    return `"${made.page.title}" in ${gameFolder}`;
  });

  await step('the browser of Overdeck comes by itself', async () => {
    const before = Date.now();
    await until('the browser', 8 * 60_000, async () => {
      const { viewer } = await result();
      if (viewer === 'cannot') throw new Error(`the page would say that it cannot show the game: ${await request('GET', '/api/browser/status')}`);
      return viewer === 'ready';
    });
    return `after ${Math.round((Date.now() - before) / 1000)} s more`;
  });

  await step('the game shows there, and Enter starts it', async () => {
    tab = await showResult();
    await titleOf(tab, 'Space game');
    await pressEnter(tab);
  });

  await step('a change comes into the same tab', async () => {
    await say('Make it slower');
    await until('the end of the change', 90_000, async () => { const now = await result(); return now.ended && now.page?.version !== madeVersion; });
    const again = await showResult();
    if (again !== tab) throw new Error(`the tab was ${tab} and is ${again}`);
    return titleOf(tab, 'Space game 2');
  });

  let listed;
  let listedPicture;
  await step('Home lists the game first, with a picture of it', async () => {
    listed = await until('the picture of the changed game', 90_000, async () => {
      const game = await newestThing();
      return game?.picture && !game.pictureComes && !game.working && game;
    });
    const { here } = JSON.parse(await request('GET', '/api/things'));
    if (listed.conversation !== name || listed.name !== 'Space game 2' || listed.kind !== 'game' || !listed.hasPage || !here) throw new Error(JSON.stringify({ here, listed }));
    listedPicture = await pictureOfGame();
    return `"${listed.name}", ${listedPicture.length} bytes`;
  });

  await step('the game opens in the browser of Windows too', async () => {
    // The sign-in left a new Edge on its welcome page. A running Edge takes a page from a process that ends at once,
    // and its window has no title then, so nothing would show the page. A new one keeps it in its command line.
    powershell('Get-Process msedge -ErrorAction SilentlyContinue | Stop-Process -Force');
    const { status } = await ask('POST', conversation('result/open'));
    if (status !== 204) throw new Error(`the route answered ${status}`);
    const page = join(gameFolder, 'index.html');
    // The user of the runner has the desktop. Another user, started beside it, may get no browser.
    let seen = '';
    const browser = await until('a browser with the page', 60_000, () => {
      seen = powershell("Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*index.html*' -and $_.Name -notmatch '^(powershell|explorer)' } | ForEach-Object { \"$($_.Name) $($_.CommandLine)\" }");
      return seen.split(/\r?\n/).find((line) => line.includes(page));
    }).catch((error) => {
      if (userInfo().username === 'runneradmin') throw new Error(`${text(error)}; seen: ${seen}`);
      return '';
    });
    return browser ? `${browser.split(' ')[0]} got ${page}` : `no browser for ${userInfo().username}, who has no desktop; the request was taken`;
  });

  await step('after the app has started again, Home shows the same game and picture, and the game opens', async () => {
    windowsOfApp(DIALOG, { close: true });
    await until('the end of the dialogs', 30_000, () => windowsOfApp(DIALOG).length === 0);
    const ended = await closeApp();
    await startApp();
    const game = await newestThing();
    for (const field of ['conversation', 'name', 'startedAt', 'picture']) {
      if (game?.[field] !== listed[field]) throw new Error(`${field} was ${listed[field]}: ${JSON.stringify(game)}`);
    }
    if (!listedPicture.equals(await pictureOfGame())) throw new Error('the picture has other bytes');
    return `${ended}; ${await titleOf(await showResult(), 'Space game 2')}`;
  });

  await step('the first conversation is the one to go on with', async () => {
    await request('POST', conversation('stop'));
    followConversation({ name: firstConversation });
    await request('PUT', '/api/home-view', { view: 'everything' });
  });

  await step('CLIProxy, which no model needed, is not on the disk, and the settings of Windows are as before', async () => windowsAsBefore());

  await step('no page and no log says that something is missing', nothingMissing);

  await step('Herdr and the agent live on after the app ends', async () => {
    // When the cut of the install came early, "Start Overdeck automatically?" can be open.
    const dialogs = windowsOfApp(DIALOG, { close: true });
    await until('the end of the dialogs', 30_000, () => windowsOfApp(DIALOG).length === 0);
    const ended = await closeApp();
    if (pidsOf('claude.exe').length === 0) throw new Error('claude.exe ended with the app');
    return `${dialogs.map(({ title }) => `closed '${title}', `).join('')}${ended}`;
  });
}, () => [claudeSettings, join(homedir(), '.claude.json'), ...transcripts().map((file) => join(claudeHome, file))]);
