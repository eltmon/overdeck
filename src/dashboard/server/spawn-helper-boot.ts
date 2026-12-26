/** PAN-7253: imported right after `path-env`, so the spawn helper starts while this process is still small. */
import { startSpawnHelper } from '../../lib/spawn-helper/client.js';

startSpawnHelper();
