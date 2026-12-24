/** PAN-7249: a server process with the dashboard's exception handlers and log tee. The parent says when to act. */
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { connect, createServer } from 'node:net';

import { teeStreamToFile } from '../../src/dashboard/server/server-log-file.js';
import { AnalyticsService } from '../../src/lib/telemetry/service.js';

const [mode, logPath] = process.argv.slice(2) as [string, string];
const file = createWriteStream(logPath, { flags: 'a' });
teeStreamToFile(process.stdout, file);
teeStreamToFile(process.stderr, file);
new AnalyticsService('server', { captureProcessExceptions: true }).installProcessExceptionHandlers();

process.once('message', () => {
  // A process that neither ended nor finished its work. Not 7: Node uses that when a handler throws.
  setTimeout(() => process.exit(42), 10_000);
  // Like a server, it goes on logging: Node's console may swallow the first failed write to a broken
  // pipe and raises the next one.
  if (mode === 'stdout') setInterval(() => console.log('an ordinary line'), 10);
  if (mode === 'stderr') setInterval(() => console.error('an ordinary line'), 10);
  if (mode === 'direct') process.stderr.write('a line that does not go through the console\n');
  if (mode === 'child') {
    // The child closes its stdin and says so; the write then fails with EPIPE on a stream nobody listens to.
    const child = spawn('sh', ['-c', 'exec 0<&-; echo closed; sleep 5'], { stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdout.once('data', () => child.stdin.write('x'));
    process.once('exit', () => child.kill());
  }
  if (mode === 'reset') {
    const server = createServer((peer) => peer.resetAndDestroy()).listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number };
      // No error listener on purpose: this is the socket only the last net can catch.
      connect(address.port, '127.0.0.1').once('close', () => setImmediate(() => file.end(() => process.exit(0))));
    });
  }
});
process.send!('ready');
