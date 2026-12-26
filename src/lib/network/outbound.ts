/**
 * PAN-7396: `fetch` through the network door, for every host without a door of
 * its own (GitHub has `github-door.ts`, GitLab `gitlab-quota/gate.ts`).
 */
import { noteAnswered } from './breaker.js';
import { networkCall, type NetworkLane } from './network-call.js';

export interface OutboundOptions {
  /** Default: the lane of the enclosing `withNetworkLane`, else the process default. */
  lane?: NetworkLane;
  /** The request changes something. Default: every method but GET and HEAD. A write is always `foreground`. */
  write?: boolean;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
}

export function hostOf(url: string): string {
  return new URL(url).host.toLowerCase();
}

/** Run one request to `url` through the door. `run` reads the body too, so its time limit covers it. */
export function outboundCall<T>(
  url: string,
  options: Pick<OutboundOptions, 'lane' | 'write'> & { signal?: AbortSignal | null },
  run: () => Promise<T>,
): Promise<T> {
  const lane = options.write ? 'foreground' : options.lane;
  return networkCall({ host: hostOf(url), ...(lane ? { lane } : {}), ...(options.signal ? { signal: options.signal } : {}) }, run);
}

export function networkFetch(url: string, init: RequestInit = {}, options: OutboundOptions = {}): Promise<Response> {
  const { lane, write = !/^(?:GET|HEAD)$/i.test(init.method ?? 'GET'), fetchImpl = fetch } = options;
  return outboundCall(url, { lane, write, signal: init.signal }, async () => {
    const response = await fetchImpl(url, init);
    // Whatever the caller makes of the status or the body, the host answered.
    noteAnswered(hostOf(url));
    return response;
  });
}
