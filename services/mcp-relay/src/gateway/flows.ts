// PAN-6243 WI-7 (G-6): sign-ins in progress and gateway codes, in memory only.
// A flow lives 15 minutes and is found only with its cookie nonce, whose
// SHA-256 the flow keeps (compared in constant time). A gateway code lives 60 s
// and is returned once. Expiry is lazy: checked against scheduler.now() on
// every read, and a full map drops its expired entries before refusing. A
// relay restart loses every flow and code; issued tokens are not affected.

import { createHash, timingSafeEqual } from 'node:crypto';
import type { Scheduler } from '../tunnels.ts';
import type { CodeEntry, Flow, FlowStore } from './context.ts';

export const FLOW_TTL_MS = 15 * 60_000;
export const CODE_TTL_MS = 60_000;
export const DEFAULT_MAX_FLOWS = 10_000;
export const DEFAULT_MAX_CODES = 10_000;

const HEX32_RE = /^[0-9a-f]{32}$/;

interface FlowEntry {
  readonly flow: Flow;
  readonly nonceHash: Buffer;
}

interface CodeRecord {
  readonly entry: CodeEntry;
  readonly expiresAt: number;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export function createFlowStore(opts: {
  scheduler: Scheduler;
  randomHex: (bytes: number) => string;
  maxFlows?: number;
  maxCodes?: number;
}): FlowStore {
  const maxFlows = opts.maxFlows ?? DEFAULT_MAX_FLOWS;
  const maxCodes = opts.maxCodes ?? DEFAULT_MAX_CODES;
  const flows = new Map<string, FlowEntry>();
  const codes = new Map<string, CodeRecord>();

  function freshId(taken: Map<string, unknown>): string {
    let id = opts.randomHex(16);
    while (taken.has(id)) id = opts.randomHex(16);
    return id;
  }

  return {
    create(fields) {
      const now = opts.scheduler.now();
      if (flows.size >= maxFlows) {
        for (const [id, entry] of flows) if (entry.flow.expiresAt <= now) flows.delete(id);
        if (flows.size >= maxFlows) return null;
      }
      const cookieNonce = opts.randomHex(16);
      const flow: Flow = {
        ...fields,
        id: freshId(flows),
        expiresAt: now + FLOW_TTL_MS,
        identity: null,
        hostLabel: null,
        machineClientId: null,
      };
      flows.set(flow.id, { flow, nonceHash: sha256(cookieNonce) });
      return { flow, cookieNonce };
    },

    get(flowId, cookieNonce) {
      if (!HEX32_RE.test(flowId) || !HEX32_RE.test(cookieNonce)) return null;
      const entry = flows.get(flowId);
      if (entry === undefined) return null;
      if (entry.flow.expiresAt <= opts.scheduler.now()) {
        flows.delete(flowId);
        return null;
      }
      return timingSafeEqual(entry.nonceHash, sha256(cookieNonce)) ? entry.flow : null;
    },

    delete(flowId) {
      flows.delete(flowId);
    },

    putCode(entry) {
      const now = opts.scheduler.now();
      if (codes.size >= maxCodes) {
        for (const [code, record] of codes) if (record.expiresAt <= now) codes.delete(code);
        if (codes.size >= maxCodes) return null;
      }
      const code = freshId(codes);
      codes.set(code, { entry, expiresAt: now + CODE_TTL_MS });
      return code;
    },

    takeCode(code) {
      if (!HEX32_RE.test(code)) return null;
      const record = codes.get(code);
      if (record === undefined) return null;
      codes.delete(code);
      return record.expiresAt > opts.scheduler.now() ? record.entry : null;
    },
  };
}
