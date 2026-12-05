// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/SessionControl.ts @ c60c07ab2a1
/**
 * Per-tab control ownership and ordered work queue (PAN-6038, T3-32, PRD D-5). Every live tab
 * has one: viewer input runs on the `human` lane, agent tools (P6) on `agent`, REST/CLI tab
 * mutations on `system`, and reads on `observe`, which bypasses the queue. Every control
 * handoff bumps `generation`, and work queued under an older generation fails with
 * `BrowserControlInterrupted` instead of acting for the previous owner.
 *
 * Adaptations: `PreviewAutomationControlReason` (t3code contracts) is the local
 * `BrowserControlReason` union; `Schema.TaggedError` is `Schema.TaggedErrorClass`. Overdeck
 * changes: the agent is assigned after the tab opens (`setAgent`, used by P6's
 * `claimForAgent`) and carries a label for the viewer strip; `take` lets a viewer take control
 * from another viewer (PRD D-6, last taker wins), where t3code refuses.
 */
import { Effect, Schema } from 'effect';

export const BrowserControlReason = Schema.Literals([
  'agentMismatch',
  'unclaimedTab',
  'humanControl',
  'tabRequired',
  'closed',
  'interrupted',
  'dialogPending',
  'tabLimit',
]);
export type BrowserControlReason = typeof BrowserControlReason.Type;

export class BrowserControlInterrupted extends Schema.TaggedErrorClass<BrowserControlInterrupted>()(
  'BrowserControlInterrupted',
  {
    message: Schema.String.pipe(
      Schema.withConstructorDefault(
        Effect.succeed('Browser control changed. Refresh the snapshot before trying again.'),
      ),
    ),
    reason: BrowserControlReason.pipe(Schema.withConstructorDefault(Effect.succeed('interrupted' as const))),
  },
) {}

const settle = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    () => undefined,
  );

/** Reserves control immediately, but drains running work before the new owner can act. */
export class SessionControl {
  private agentIdValue: string | null;
  private agentLabelValue: string | null;
  private readonly onGenerationChange: () => void;
  private tail: Promise<unknown> = Promise.resolve();
  private latestHuman: {
    entry: { viewerId: string; key: string; input: unknown; run: (input: never) => Promise<void> };
    result: Promise<void>;
  } | null = null;
  private pending: Promise<void> = Promise.resolve();
  private readonly handoff = new Set<Promise<void>>();
  private owner: string | null = null;
  private epoch = 0;
  private closed = false;

  constructor(
    agent: { readonly id: string; readonly label: string } | null,
    onGenerationChange: () => void = () => {},
  ) {
    this.agentIdValue = agent?.id ?? null;
    this.agentLabelValue = agent?.label ?? null;
    this.onGenerationChange = onGenerationChange;
  }

  /** The agent that may act while no viewer controls the tab, or null. */
  get agentId() {
    return this.agentIdValue;
  }

  /** Overdeck: the agent's display name for the viewer control strip. */
  get agentLabel() {
    return this.agentLabelValue;
  }

  /** The id of the viewer that controls the tab, or null. */
  get controller() {
    return this.owner;
  }

  get generation() {
    return this.epoch;
  }

  private enqueue<A>(run: () => Promise<A>): Promise<A> {
    this.latestHuman = null;
    const result = this.tail.then(run);
    this.tail = result.then(
      () => this.pending,
      () => this.pending,
    );
    return result;
  }

  /** An action can respond before its navigation commits, while later actions still wait. */
  track(work: Promise<unknown>) {
    this.pending = Promise.all([this.pending, settle(work)]).then(() => undefined);
  }

  /** Viewer input stays responsive, but control handoffs still drain its navigations. */
  trackUntilHandoff(work: Promise<unknown>) {
    const settled = settle(work).finally(() => {
      this.handoff.delete(settled);
    });
    this.handoff.add(settled);
  }

  private assertOpen() {
    if (this.closed)
      throw new BrowserControlInterrupted({
        message: 'This browser tab is closed.',
        reason: 'closed',
      });
  }

  private changeOwner(owner: string | null) {
    this.latestHuman = null;
    this.owner = owner;
    this.epoch++;
    this.onGenerationChange();
  }

  private async action<A>(allowed: () => boolean, run: () => Promise<A>, deadlineMs?: number) {
    this.assertOpen();
    if (!allowed()) throw new BrowserControlInterrupted({ message: 'You do not control this browser tab.' });
    const epoch = this.epoch;
    return this.enqueue(async () => {
      this.assertOpen();
      if (epoch !== this.epoch || !allowed()) throw new BrowserControlInterrupted();
      if (deadlineMs !== undefined && performance.now() >= deadlineMs) {
        throw new DOMException('This browser request expired before it could start.', 'TimeoutError');
      }
      return run();
    });
  }

  /**
   * Overdeck: assign (or clear, with null) the agent that may act while no viewer controls the
   * tab. A handoff like any other: it bumps `generation`, so the previous agent's queued work is
   * interrupted. The caller refuses the claim while a viewer controls the tab (PRD D-7).
   */
  setAgent(agent: { readonly id: string; readonly label: string } | null) {
    this.assertOpen();
    this.agentIdValue = agent?.id ?? null;
    this.agentLabelValue = agent?.label ?? null;
    this.changeOwner(this.owner);
  }

  agentMayAct(agentId: string) {
    return this.agentIdValue === null || this.agentIdValue === agentId;
  }

  agent<A>(agentId: string, run: () => Promise<A>, deadlineMs?: number) {
    if (!this.agentMayAct(agentId))
      return Promise.reject(
        new BrowserControlInterrupted({
          message: 'This tab belongs to another agent.',
          reason: 'agentMismatch',
        }),
      );
    if (this.owner !== null)
      return Promise.reject(
        new BrowserControlInterrupted({
          message: 'A human controls this tab.',
          reason: 'humanControl',
        }),
      );
    return this.action(() => this.agentMayAct(agentId) && this.owner === null, run, deadlineMs);
  }

  agentCanActNow(agentId: string) {
    return this.agentMayAct(agentId) && this.owner === null;
  }

  /** Read without control or queueing so agents can observe without delaying human input. */
  observe<A>(run: () => Promise<A>) {
    this.assertOpen();
    return run();
  }

  system<A>(run: () => Promise<A>) {
    this.assertOpen();
    return this.enqueue(async () => {
      this.assertOpen();
      return run();
    });
  }

  human<A>(viewerId: string, run: () => Promise<A>) {
    return this.action(() => this.owner === viewerId, run);
  }

  /**
   * Merge into only adjacent waiting work with the same key; the running action and
   * intervening actions keep their order. Work sharing a key must share its input type.
   */
  humanLatest<A>(
    viewerId: string,
    key: string,
    input: A,
    run: (input: A) => Promise<void>,
    merge: (waiting: A, next: A) => A = (_waiting, next) => next,
  ): Promise<void> {
    if (this.closed || this.owner !== viewerId) return this.human(viewerId, () => run(input));
    const latest = this.latestHuman;
    if (latest?.entry.viewerId === viewerId && latest.entry.key === key) {
      latest.entry.input = merge(latest.entry.input as A, input);
      latest.entry.run = run;
      return latest.result;
    }
    const entry = { viewerId, key, input, run };
    const result = this.human(viewerId, async () => {
      if (this.latestHuman?.entry === entry) this.latestHuman = null;
      await entry.run(entry.input);
    });
    this.latestHuman = { entry, result };
    return result;
  }

  /** Overdeck (PRD D-6): any viewer may take control, including from another viewer. */
  async take(viewerId: string) {
    this.assertOpen();
    if (this.owner !== viewerId) this.changeOwner(viewerId);
    return this.human(viewerId, async () => {});
  }

  async release(viewerId: string, afterDrain: () => Promise<void> = async () => {}) {
    this.assertOpen();
    if (this.owner !== viewerId) {
      throw new BrowserControlInterrupted({
        message: 'Only the controlling viewer can release this browser tab.',
      });
    }
    this.changeOwner(null);
    await this.enqueue(async () => {
      await Promise.all(this.handoff);
      await afterDrain();
    });
  }

  async disconnect(viewerId: string, afterDrain?: () => Promise<void>) {
    if (!this.closed && this.owner === viewerId) await this.release(viewerId, afterDrain);
  }

  async close() {
    if (!this.closed) {
      this.closed = true;
      this.changeOwner(null);
    }
    await this.tail;
  }
}
