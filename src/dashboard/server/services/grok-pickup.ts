/** PAN-8184. A Grok routine notification is never a task claim or a report.
 * The durable queue is the outbox. Retain only the wake receipts for still-queued IDs.
 */
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { knownMcpClient } from '@overdeck/contracts';
import { mcpOAuthService, type SignInView } from '../../../lib/mcp/oauth-service.js';
import { writeFileAtomic } from '../../../lib/model-presets/state.js';
import { listInbox } from '../../../lib/overdeck/bot-task-records.js';
import { getOverdeckHome } from '../../../lib/paths.js';

type Receipt = 'accepted' | 'retrying' | 'failed';
type Link = {
  url: string;
  key: string;
  accepted: string[];
  failed: string[];
  attempts: number;
  nextAt: number;
  result?: Receipt;
  lastAt?: number;
  httpStatus?: number;
};

interface Dependencies {
  home: () => string;
  signIns: () => Promise<Pick<SignInView, 'clientName' | 'clientId' | 'scopes'>[]>;
  queued: (id: string) => string[];
  post: (url: string, init: RequestInit) => Promise<Response>;
}

function grokClient(id: string) {
  return /^odc_[0-9a-f]{32}$/.test(id);
}

function routine(input: unknown): Link | undefined {
  if (!input || typeof input !== 'object') return;
  const { url, key } = input as Record<string, unknown>;
  if (typeof url !== 'string' || typeof key !== 'string' || url.length > 2048) return;
  const secret = key.trim().replace(/^(?:authorization:\s*)?bearer\s+/i, '');
  if (!/^[\x21-\x7e]{1,4096}$/.test(secret) || !URL.canParse(url)) return;
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.port || u.username || u.password || u.search || u.hash || u.pathname === '/') return;
  if (!/(^|\.)(grok\.com|cursor\.com|x\.ai)$/.test(u.hostname) && !/^api[23]\.cursor\.sh$/.test(u.hostname)) return;
  return { url: u.href, key: secret, accepted: [], failed: [], attempts: 0, nextAt: 0 };
}

const retries = [15_000, 60_000];

export class GrokPickup {
  private readonly pending = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private stopped = false;

  constructor(private readonly deps: Dependencies) {}

  private path(id: string) {
    if (!grokClient(id)) throw new Error('Invalid bot client');
    return join(this.deps.home(), 'secrets', 'grok-pickup', id + '.json');
  }

  private async load(id: string): Promise<Link | null> {
    try {
      const stored = JSON.parse(await readFile(this.path(id), 'utf8')) as Link;
      if (!routine(stored) || !Array.isArray(stored.accepted) || !Array.isArray(stored.failed)) {
        throw new Error('Invalid saved routine');
      }
      return stored;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  private save(id: string, link: Link) {
    return writeFileAtomic(this.path(id), JSON.stringify(link), 0o600);
  }

  private async eligible(id: string) {
    return grokClient(id) && (await this.deps.signIns()).some(s =>
      s.clientId === id && knownMcpClient(s.clientName)?.product === 'Grok Bot' && s.scopes.includes('tell'));
  }

  // Serialize delivery, replacement and removal for this client only.
  private run(id: string, job: () => Promise<void>): Promise<void> {
    const next = (this.pending.get(id) ?? Promise.resolve()).then(job);
    const tail = next.catch(() => {}).finally(() => {
      if (this.pending.get(id) === tail) this.pending.delete(id);
    });
    this.pending.set(id, tail);
    return next;
  }

  async settings(id: string, action: 'GET' | 'PUT' | 'DELETE' | 'POST', input?: unknown) {
    if (!grokClient(id)) return { status: 400, body: { error: 'Invalid bot client.' } };
    if (action === 'DELETE') {
      await this.run(id, async () => {
        this.cancel(id);
        await rm(this.path(id), { force: true });
      });
      return { status: 200, body: { connected: false } };
    }
    if (!(await this.eligible(id))) {
      return { status: 403, body: { error: 'Use a Grok Bot sign-in with permission to send messages.' } };
    }
    if (action === 'PUT') {
      const link = routine(input);
      if (!link) return { status: 400, body: { error: 'Enter the HTTPS routine URL and key from Grok Bot.' } };
      await this.run(id, async () => {
        await this.save(id, link);
        this.cancel(id);
      });
      void this.notify(id);
    }
    if (action === 'POST') {
      await this.run(id, async () => {
        const link = await this.load(id);
        if (!link) return;
        this.cancel(id);
        await this.save(id, { ...link, accepted: [], failed: [], nextAt: 0, attempts: 0, result: undefined, httpStatus: undefined, lastAt: undefined });
      });
      void this.notify(id);
    }
    const link = await this.load(id);
    const queued = new Set(link?.failed.length ? this.deps.queued(id) : []);
    return { status: 200, body: link ? {
      connected: true, result: link.result, lastAt: link.lastAt, httpStatus: link.httpStatus,
      nextAt: link.nextAt, failedCount: link.failed.filter(x => queued.has(x)).length,
    } : { connected: false } };
  }

  private cancel(id: string) {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }

  private schedule(id: string, delay: number) {
    if (this.stopped) return;
    this.cancel(id);
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.notify(id);
    }, delay);
    timer.unref();
    this.timers.set(id, timer);
  }

  async notify(id: string) {
    if (!grokClient(id) || this.stopped) return;
    await this.run(id, () => this.deliver(id)).catch(() => {
      console.warn('[bot-tasks] Could not read or save Grok pickup state. Check the local routine settings.');
    });
  }

  async resume() {
    this.stopped = false;
    const clients = new Set((await this.deps.signIns()).filter(s =>
      knownMcpClient(s.clientName)?.product === 'Grok Bot').map(s => s.clientId));
    await Promise.all([...clients].map(id => this.notify(id)));
  }

  stop() {
    this.stopped = true;
    for (const id of this.timers.keys()) this.cancel(id);
  }

  private async deliver(id: string) {
    const link = await this.load(id);
    if (!link || this.stopped || !(await this.eligible(id))) return;
    const queued = new Set(this.deps.queued(id));
    link.accepted = link.accepted.filter(x => queued.has(x));
    link.failed = link.failed.filter(x => queued.has(x));
    const due = [...queued].filter(x => !link.accepted.includes(x) && !link.failed.includes(x));
    if (!due.length) {
      this.cancel(id);
      if (link.nextAt || !queued.size && link.result === 'failed') {
        await this.save(id, { ...link, nextAt: 0, attempts: 0, result: undefined });
      }
      return;
    }
    if (link.nextAt > Date.now()) {
      this.schedule(id, link.nextAt - Date.now());
      return;
    }
    let status = 0;
    try {
      const response = await this.deps.post(link.url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + link.key },
        body: JSON.stringify({ event: 'overdeck.tasks.available', taskIds: due }),
      });
      status = response.status;
      await response.body?.cancel().catch(() => {});
    } catch {
      // A fetch error can contain the private URL. Never copy it to a log or the UI.
    }
    link.httpStatus = status;
    link.lastAt = Date.now();
    const delay = retries[link.attempts];
    if (status === 200) {
      link.accepted.push(...due);
      link.result = 'accepted';
    } else if (delay && (!status || status === 408 || status === 429 || status >= 500)) {
      link.result = 'retrying';
      link.nextAt = link.lastAt + delay;
      link.attempts++;
      await this.save(id, link);
      this.schedule(id, delay);
      return;
    } else {
      link.failed.push(...due);
      link.result = 'failed';
    }
    this.cancel(id);
    await this.save(id, { ...link, nextAt: 0, attempts: 0 });
  }
}

export const grokPickup = new GrokPickup({
  home: getOverdeckHome,
  signIns: () => mcpOAuthService.listSignIns(),
  queued: id => listInbox(id, Date.now()).filter(task => task.status === 'queued').map(task => task.id),
  post: (url, init) => fetch(url, init),
});
