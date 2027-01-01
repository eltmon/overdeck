/** PAN-8197: what the operations of Google share: how arguments are read, and what each kind of account has to answer. */
import { createHash } from 'node:crypto';

import type { ManagedBotOperationOffer } from '@overdeck/contracts';

import type { ManagedBotAppRecord } from '../../../../lib/overdeck/managed-bot-app-records.js';
import type { ManagedBotEffect } from '../../../../lib/overdeck/managed-bot-effect-records.js';
import type { GoogleClientOf } from './apps-google-client.js';
import type { AppPatch, Refused } from './apps-provider.js';
import { AppRefusal } from './apps-refusals.js';
import type { PreparedToolCall } from './apps-source.js';

export type Args = Readonly<Record<string, unknown>>;

export interface GoogleAt {
  readonly app: ManagedBotAppRecord;
  readonly google: GoogleClientOf;
  readonly nowMs: number;
  /** A file that the bot names, from its own folders. */
  readonly file: (jobId: string, path: string) => Promise<{ readonly name: string; readonly bytes: Buffer }>;
}

/** What one kind of sign-in can do. */
export interface GoogleWork {
  readonly offers: readonly ManagedBotOperationOffer[];
  /** What the operator reads about a step that changes something. It rejects with an `AppRefusal`. Null for an operation that only reads. */
  prepare(at: GoogleAt, operation: string, args: Args, jobId: string): Promise<PreparedToolCall | null>;
  /** The state of the target now, as `prepare` gives it. */
  revision(at: GoogleAt, operation: string, args: Args): Promise<string | null>;
  /** Does it, and only when the target is still the one of the step. */
  call(at: GoogleAt, operation: string, args: Args, effect: Pick<ManagedBotEffect, 'id' | 'jobId' | 'revision'>): Promise<string>;
  limits(at: GoogleAt, value: unknown): Promise<Refused | { readonly patch: AppPatch }>;
  /** Reads one thing, and says a count. */
  test(at: GoogleAt): Promise<string>;
}

export const hashOf = (value: unknown): string => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

/** The arguments, when they have these fields only. */
export function only(args: Args, names: readonly string[]): Args {
  if (!Object.keys(args).every((name) => names.includes(name))) throw new AppRefusal('invalid-arguments');
  return args;
}

/** A text of 1 to `max` characters; `null` when it is absent and may be. */
export function textOf(args: Args, name: string, max: number, pattern: RegExp = /./s): string {
  const value = args[name];
  if (typeof value !== 'string' || value.trim() === '' || value.length > max || !pattern.test(value)) throw new AppRefusal('invalid-arguments');
  return value;
}
export const maybeText = (args: Args, name: string, max: number, pattern?: RegExp): string | null => (args[name] === undefined || args[name] === '' ? null : textOf(args, name, max, pattern));
/** One line: what goes into a header or a title. */
export const ONE_LINE = /^[^\r\n\p{Cc}]+$/u;

export function textsOf(args: Args, name: string, max: number, pattern: RegExp): readonly string[] {
  const value = args[name] ?? [];
  if (!Array.isArray(value) || value.length > max || !value.every((entry): entry is string => typeof entry === 'string' && pattern.test(entry))) throw new AppRefusal('invalid-arguments');
  return [...new Set(value)];
}
/** A plain address. A name beside it could say that it is somebody else's. */
export const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,250}[A-Za-z0-9])?\.[A-Za-z]{2,}$/;

export const asText = (value: unknown): string => JSON.stringify(value, null, 2);
export const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}\n[The rest is not shown.]` : text);

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** The words of a page, for a reader that sees no page. */
export function wordsOfHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(?:br|\/p|\/div|\/tr|\/li|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/gi, (whole, decimal?: string, hex?: string, name?: string) => {
      const point = decimal ? Number(decimal) : hex ? Number.parseInt(hex, 16) : null;
      if (point !== null) return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
      return ENTITIES[name!.toLowerCase()] ?? whole;
    })
    .replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
