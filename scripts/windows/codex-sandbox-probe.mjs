/**
 * PAN-8322, a measurement and no part of the trial: where may a command of Codex write, with which settings?
 * It talks to `codex.exe app-server` itself, with a stand-in of its own and a throwaway CODEX_HOME for each case.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const toml = (value) => JSON.stringify(value);

async function oneCase(codex, signIn, startStandIn, root, { title, cwd, words = 'run a command', file, settings, answer }) {
  const api = await startStandIn(0);
  const codexHome = join(root, title.replace(/\W+/g, '-'));
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(codexHome, 'auth.json'), JSON.stringify(signIn));
  writeFileSync(join(codexHome, 'config.toml'), `openai_base_url = ${toml(`${api.url}/v1`)}\nchatgpt_base_url = ${toml(`${api.url}/backend-api`)}\n`
    + `model = "gpt-6-luna"\napproval_policy = "on-request"\nsandbox_mode = "workspace-write"\n${settings}\n[projects.${toml(cwd)}]\ntrust_level = "trusted"\n`);
  const child = spawn(codex, ['app-server'], { cwd, windowsHide: true, env: { ...process.env, CODEX_HOME: codexHome }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  const waits = new Map();
  const asked = [];
  let id = 0;
  let turnEnds;
  const ended = new Promise((done) => { turnEnds = done; });
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  let rest = '';
  child.stdout.on('data', (data) => {
    const lines = `${rest}${data}`.split('\n');
    rest = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line);
      if (message.method && message.id !== undefined) {
        asked.push(message.method);
        send({ id: message.id, result: { decision: answer ?? 'decline' } });
      } else if (message.method === 'turn/completed') turnEnds(message.params.turn.status);
      else waits.get(message.id)?.(message);
    }
  });
  const call = (method, params) => new Promise((done) => { waits.set(++id, done); send({ id, method, params }); });
  const talk = async () => {
    await call('initialize', { clientInfo: { name: 'probe', version: '1' }, capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    const { result, error } = await call('thread/start', { cwd });
    if (error) throw new Error(JSON.stringify(error));
    await call('turn/start', { threadId: result.thread.id, input: [{ type: 'text', text: words }] });
    return await ended;
  };
  let timer;
  const turn = await Promise.race([talk(), new Promise((done) => { timer = setTimeout(done, 40_000, 'no end in 40 s'); })]).catch(String);
  clearTimeout(timer);
  child.kill();
  api.close();
  const models = [...new Set(api.requests.map(({ model }) => model))];
  const result = api.requests.findLast((entry) => entry.result)?.result;
  return { title, written: existsSync(file), asked, models, turn, result: JSON.stringify(result)?.replace(/\s+/g, ' ').slice(0, 700) };
}

export async function probeSandbox(codex, signIn, startStandIn) {
  const home = homedir();
  const root = join(home, 'probe-codex-homes');
  const unelevated = '[windows]\nsandbox = "unelevated"\n';
  const reviewer = 'approvals_reviewer = "auto_review"\n';
  const at = (...parts) => join(home, ...parts);
  const cases = [
    { title: 'A unelevated, a folder', cwd: at('probe a'), file: at('probe a', 'mock-output.txt'), settings: reviewer + unelevated },
    { title: 'B unelevated, the profile', cwd: home, file: at('mock-output.txt'), settings: reviewer + unelevated },
    { title: 'C unelevated, the profile, one more writable root', cwd: home, words: 'run a command in probe_notes', file: at('probe_notes', 'mock-output.txt'), settings: `${reviewer}[sandbox_workspace_write]\nwritable_roots = [${toml(at('probe_notes'))}]\n${unelevated}` },
    { title: 'D no setting, a folder, reviewer', cwd: at('probe d'), file: at('probe d', 'mock-output.txt'), settings: reviewer },
    { title: 'E no setting, a folder, the user says yes', cwd: at('probe e'), file: at('probe e', 'mock-output.txt'), settings: '', answer: 'accept' },
    { title: 'F unelevated, the profile, more rights, the user says yes', cwd: home, words: 'run a command with more rights', file: at('mock-output.txt'), settings: unelevated, answer: 'accept' },
    { title: 'G no setting, the profile, the user says yes', cwd: home, file: at('mock-output.txt'), settings: '', answer: 'accept' },
  ];
  mkdirSync(at('probe_notes'), { recursive: true });
  for (const one of cases) {
    console.log(`PROBE ${JSON.stringify(await oneCase(codex, signIn, startStandIn, root, one))}`);
    rmSync(one.file, { force: true });
  }
}
