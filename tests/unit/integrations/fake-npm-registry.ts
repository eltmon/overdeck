/**
 * PAN-8413: the registry that `sync-core-pins.mjs` asks, on a loopback port. It runs in a worker
 * thread: the tests run the script with `spawnSync` and `execFileSync`, which block this one.
 */
import { Worker } from 'node:worker_threads';

const SERVER = `
const { createServer } = require('node:http');
const { parentPort, workerData } = require('node:worker_threads');
const versions = Object.fromEntries(workerData.versions.map((version) => [version, {}]));
const server = createServer((request, response) => {
  const status = request.url === '/@overdeck%2fcore' ? workerData.status : 404;
  response.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
  response.end(JSON.stringify(status === 200 ? { versions } : { error: 'no' }));
});
server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
`;

export interface FakeNpmRegistry {
  /** For `npm_config_registry`. */
  url: string;
  close: () => Promise<void>;
}

/** A registry that lists `versions`, or answers every request with `status`. */
export async function startFakeNpmRegistry(versions: readonly string[], status = 200): Promise<FakeNpmRegistry> {
  const worker = new Worker(SERVER, { eval: true, workerData: { versions, status } });
  const port = await new Promise<number>((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  return {
    url: `http://127.0.0.1:${port}/`,
    close: async () => {
      await worker.terminate();
    },
  };
}
