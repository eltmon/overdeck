import { exec } from 'child_process';
import { promisify } from 'util';

import { emitActivityEntry } from '../activity-logger.js';
import {
  assessBridgePoolPressure,
  bridgePoolLimitFromPools,
  type BridgePoolRefusal,
  DEFAULT_DOCKER_BRIDGE_POOL_LIMIT,
  deleteBridgePoolRefusal,
  formatBridgePoolBreakdown,
  LIST_BRIDGE_NETWORKS_COMMAND,
  parseBridgeNetworkNames,
  readBridgePoolRefusal,
  readDockerDaemonPools,
  resolveBridgePoolLimit,
} from '../docker-bridge-pool.js';

const execAsync = promisify(exec);

/**
 * Docker bridge-pool pressure patrol (PAN-3053).
 *
 * Pool exhaustion halts the pipeline silently: `docker network create` refuses,
 * so workspace rebuild fails, so queued review feedback is never delivered, and
 * the agents waiting on it sit producing nothing while the dashboard reports
 * them healthy. The only trace of the real cause was prose inside one agent's
 * pane. This patrol turns that into a live signal — read-only, it never removes
 * a network.
 *
 * It emits on transitions only, so a sustained condition warns once rather than
 * once per 60s patrol cycle, and reports recovery when the pressure clears.
 *
 * PAN-6752: Docker skips pool subnets that overlap host routes, so it can refuse
 * below the pool-derived limit. A refused rebuild records the bridge count at
 * that moment; while that record is valid the patrol uses it as the limit, and
 * it deletes the record once more networks exist than it recorded.
 */

type PressureLevel = 'ok' | 'warn' | 'exhausted';

export interface BridgePoolPatrolDeps {
  listBridgeNetworkNames: () => Promise<string[]>;
  readPools: () => Promise<unknown[] | null>;
  readRefusal: () => Promise<BridgePoolRefusal | null>;
  deleteRefusal: () => Promise<void>;
  now: () => number;
  emit: (level: 'info' | 'warn' | 'error', message: string) => void;
}

/** Last reported level. Module-level so it survives across patrol cycles. */
let lastLevel: PressureLevel = 'ok';

/** Test-only: reset the transition memory between cases. */
export function __resetBridgePoolPatrolState(): void {
  lastLevel = 'ok';
}

function defaultDeps(): BridgePoolPatrolDeps {
  return {
    listBridgeNetworkNames: async () => {
      const { stdout } = await execAsync(LIST_BRIDGE_NETWORKS_COMMAND, { timeout: 15000 });
      return parseBridgeNetworkNames(stdout);
    },
    readPools: readDockerDaemonPools,
    readRefusal: () => readBridgePoolRefusal(),
    deleteRefusal: () => deleteBridgePoolRefusal(),
    now: Date.now,
    emit: (level, message) => {
      // One id: exhaustion shows in the feed until the next report replaces it.
      emitActivityEntry({
        id: 'docker-bridge-pool',
        source: 'cloister',
        level,
        audience: level === 'error' ? 'feed' : 'diagnostic',
        message,
      });
    },
  };
}

export async function patrolDockerBridgePool(
  deps: Partial<BridgePoolPatrolDeps> = {},
): Promise<string[]> {
  const d = { ...defaultDeps(), ...deps };

  let names: string[];
  try {
    names = await d.listBridgeNetworkNames();
  } catch {
    return []; // docker not reachable — skip this cycle
  }

  const pools = await d.readPools().catch(() => null);
  const refusal = await d.readRefusal().catch(() => null);
  const { limit, refusal: learned, disproven } = resolveBridgePoolLimit({
    poolLimit: bridgePoolLimitFromPools(pools) ?? DEFAULT_DOCKER_BRIDGE_POOL_LIMIT,
    refusal,
    observedTotal: names.length,
    nowMs: d.now(),
  });
  if (disproven) await d.deleteRefusal().catch(() => undefined);
  const pressure = assessBridgePoolPressure(names, limit);

  const level: PressureLevel = pressure.exhausted
    ? 'exhausted'
    : pressure.underPressure
      ? 'warn'
      : 'ok';

  if (level === lastLevel) return [];
  const previous = lastLevel;
  lastLevel = level;

  const detailParts = [formatBridgePoolBreakdown(pressure.groups)];
  if (learned) detailParts.push(`Docker refused a new network at ${learned.total} bridges at ${learned.at}`);
  const detailText = detailParts.filter(Boolean).join('; ');
  const detail = detailText ? ` (${detailText})` : '';
  // A learned limit is measured, not estimated.
  const limitText = learned ? `${pressure.limit}` : `~${pressure.limit}`;

  if (level === 'ok') {
    const action = `Docker bridge network pool recovered — ${pressure.total} of ${limitText} slots used, ${pressure.headroom} free${detail}`;
    d.emit('info', `[deacon] ${action}`);
    console.log(`[deacon] ${action}`);
    return [action];
  }

  const action = level === 'exhausted'
    ? `Docker bridge network pool EXHAUSTED — ${pressure.total} of ${limitText} slots used; a new workspace stack gets a network only after a stopped workspace stack is brought down; with none to bring down, rebuilds fail and queued agent feedback waits${detail}`
    : `Docker bridge network pool under pressure — ${pressure.total} of ${limitText} slots used, only ${pressure.headroom} left${detail}`;

  d.emit(level === 'exhausted' ? 'error' : 'warn', `[deacon] ${action}`);
  console.warn(`[deacon] ${action} (was ${previous})`);
  return [action];
}
