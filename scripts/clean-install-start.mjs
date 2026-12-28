/**
 * PAN-7824: starts an installed Overdeck once: the CLI for its version, then the dashboard server until it is healthy and
 * shows its page. Only for a machine of CI: the server starts its patrols, and those would work on the agents of a
 * computer that is in use. Called by clean-install-check.mjs --start.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';

const START_LIMIT_MS = 60_000;

function freePort() {
  return new Promise((done, failed) => {
    const server = createServer().once('error', failed).listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

/** `core` is the folder of the installed package, `home` an empty folder. Returns what is wrong. */
export async function startInstalled(core, home, limitMs = START_LIMIT_MS) {
  const wrong = [];
  const port = await freePort();
  const env = { ...process.env, OVERDECK_HOME: home, OVERDECK_TELEMETRY: '0', DO_NOT_TRACK: '1', API_PORT: String(port), PORT: String(port) };
  const start = (file, ...args) => {
    const child = spawn(process.execPath, [join(core, file), ...args], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const run = { child, output: '', code: undefined };
    run.ended = new Promise((done) => {
      child.on('close', (code) => { run.code = code ?? 'by a signal'; done(); });
      child.on('error', (error) => { run.output += error.message; run.code = 'never started'; done(); });
    });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { run.output = (run.output + chunk).slice(-20_000); });
    return run;
  };

  const cli = start('dist/cli/index.js', '--version');
  await cli.ended;
  if (cli.code !== 0 || !/^\d+\.\d+\.\d+/m.test(cli.output)) wrong.push(`pan --version ended with ${cli.code}:\n${cli.output.slice(-2000)}`);

  const server = start('dist/dashboard/server.js');
  const answers = async (path) => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(3000) });
      return response.ok ? await response.text() : '';
    } catch {
      return '';
    }
  };
  const end = Date.now() + limitMs;
  let [healthy, page] = [false, false];
  while (!(healthy && page) && server.code === undefined && Date.now() < end) {
    healthy ||= (await answers('/api/health')) !== '';
    page ||= (await answers('/')).includes('<title>Overdeck</title>');
    if (!(healthy && page)) await new Promise((done) => setTimeout(done, 250));
  }
  if (!healthy || !page) {
    const reason = server.code === undefined ? `gave no ${healthy ? 'page' : 'healthy answer'} in ${limitMs / 1000} s` : `ended with ${server.code}`;
    wrong.push(`The dashboard server ${reason}:\n${server.output.slice(-3000)}`);
  }
  server.child.kill();
  const force = setTimeout(() => server.child.kill('SIGKILL'), 10_000);
  await server.ended;
  clearTimeout(force);
  return wrong;
}
