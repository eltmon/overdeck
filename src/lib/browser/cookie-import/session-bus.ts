/**
 * A small D-Bus client for the Secret Service (PAN-7803): seven methods, one signal, no package.
 *
 * It stands behind the `DbusModule` interface of `linux-secret-service.ts`. The signature of each
 * call and of each reply is fixed in `METHODS`. A reply with another signature ends the call, so it
 * can never read as "no such secret".
 *
 * What comes over the socket is not trusted: a message has at most `MAX_MESSAGE_BYTES`, and each
 * length is checked against what is there before anything is read or allocated. The socket must be a
 * socket file of this user. An abstract socket has no file and no owner, and Node gives no peer
 * credentials (SO_PEERCRED), so nobody can be checked there; some machines have only such a bus.
 * Errors name the call and nothing that the other side said.
 */
import { EventEmitter } from 'node:events';
import { stat } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';

export const CALL_TIMEOUT_MS = 25_000;
export const MAX_MESSAGE_BYTES = 1024 * 1024;
const MAX_AUTH_LINE_BYTES = 1024;
const MAX_DEPTH = 8;
const FIXED_HEADER_BYTES = 16;

const BUS_NAME = 'org.freedesktop.DBus';

/** `interface.method` → the signature it takes and the one it must answer with. */
const METHODS: Readonly<Record<string, readonly [takes: string, answers: string]>> = {
  'org.freedesktop.DBus.Hello': ['', 's'],
  'org.freedesktop.DBus.AddMatch': ['s', ''],
  'org.freedesktop.Secret.Service.OpenSession': ['sv', 'vo'],
  'org.freedesktop.Secret.Service.SearchItems': ['a{ss}', 'aoao'],
  'org.freedesktop.Secret.Service.Unlock': ['ao', 'aoo'],
  'org.freedesktop.Secret.Service.GetSecrets': ['aoo', 'a{o(oayays)}'],
  'org.freedesktop.Secret.Service.ReadAlias': ['s', 'o'],
  'org.freedesktop.Secret.Collection.CreateItem': ['a{sv}(oayays)b', 'oo'],
  'org.freedesktop.Secret.Prompt.Prompt': ['s', ''],
};
const SIGNALS: Readonly<Record<string, string>> = { 'org.freedesktop.Secret.Prompt.Completed': 'bv' };

const MessageType = { Call: 1, Reply: 2, Error: 3, Signal: 4 } as const;

/** Never carries what the other side said. */
export class SessionBusError extends Error {}
/** The other side answered a call with an error. */
export class SessionBusRefusal extends SessionBusError {
  constructor(message: string, readonly isUnsupported: boolean) {
    super(message);
  }
}
/** What a keyring answers that cannot do what it is asked: `InvalidArgs` is KWallet without its libqca-ossl plugin. */
const UNSUPPORTED = ['org.freedesktop.DBus.Error.NotSupported', 'org.freedesktop.DBus.Error.InvalidArgs'];

export class Variant {
  constructor(readonly signature: string, readonly value: unknown) {}
}

// ── Signatures ────────────────────────────────────────────────────────────

const FIXED_ALIGN: Readonly<Record<string, number>> = {
  y: 1, b: 4, n: 2, q: 2, i: 4, u: 4, x: 8, t: 8, d: 8, h: 4, s: 4, o: 4, g: 1, v: 1, a: 4, '(': 8, '{': 8,
};

/** Splits a signature into its complete types; throws on one that is not well formed. */
export function completeTypes(signature: string): string[] {
  const types: string[] = [];
  let at = 0;
  const skip = (depth: number): void => {
    const code = signature[at];
    if (code === undefined || depth > MAX_DEPTH || !(code in FIXED_ALIGN)) throw new SessionBusError('malformed signature');
    at += 1;
    if (code === 'a') return skip(depth + 1);
    if (code !== '(' && code !== '{') return;
    const end = code === '(' ? ')' : '}';
    let members = 0;
    while (signature[at] !== end) {
      skip(depth + 1);
      members += 1;
    }
    if (members === 0 || (code === '{' && members !== 2)) throw new SessionBusError('malformed signature');
    at += 1;
  };
  while (at < signature.length) {
    const from = at;
    skip(0);
    types.push(signature.slice(from, at));
  }
  return types;
}

// ── Writing ───────────────────────────────────────────────────────────────

class Writer {
  readonly #parts: Buffer[] = [];
  length = 0;

  bytes(part: Buffer): void {
    this.#parts.push(part);
    this.length += part.length;
  }

  pad(align: number): void {
    const missing = (align - (this.length % align)) % align;
    if (missing > 0) this.bytes(Buffer.alloc(missing));
  }

  u32(value: number): void {
    this.pad(4);
    const part = Buffer.alloc(4);
    part.writeUInt32LE(value);
    this.bytes(part);
  }

  value(type: string, value: unknown): void {
    switch (type[0]) {
      case 'y': return this.bytes(Buffer.from([value as number]));
      case 'b': return this.u32(value ? 1 : 0);
      case 'u': return this.u32(value as number);
      case 's':
      case 'o': {
        const text = Buffer.from(value as string, 'utf8');
        if (text.includes(0)) throw new SessionBusError('a text with a zero byte');
        this.u32(text.length);
        this.bytes(text);
        return this.bytes(Buffer.alloc(1));
      }
      case 'g': {
        const text = Buffer.from(value as string, 'latin1');
        this.bytes(Buffer.from([text.length]));
        this.bytes(text);
        return this.bytes(Buffer.alloc(1));
      }
      case 'v': {
        const variant = value as Variant;
        this.value('g', variant.signature);
        return this.value(variant.signature, variant.value);
      }
      case '(': {
        this.pad(8);
        completeTypes(type.slice(1, -1)).forEach((member, index) => this.value(member, (value as unknown[])[index]));
        return;
      }
      case 'a': return this.#array(type.slice(1), value);
      default: throw new SessionBusError('a type that is not written');
    }
  }

  /** The length of an array does not count the padding before its first element. */
  #array(element: string, value: unknown): void {
    this.pad(4);
    const length = Buffer.alloc(4);
    this.bytes(length);
    this.pad(FIXED_ALIGN[element[0]!]!);
    const from = this.length;
    if (element === 'y') this.bytes(Buffer.from(value as Uint8Array));
    else if (element[0] === '{') {
      const [key, entry] = completeTypes(element.slice(1, -1));
      for (const [name, member] of Object.entries(value as Record<string, unknown>)) {
        this.pad(8);
        this.value(key!, name);
        this.value(entry!, member);
      }
    } else for (const member of value as unknown[]) this.value(element, member);
    length.writeUInt32LE(this.length - from);
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.#parts, this.length);
  }
}

// ── Reading ───────────────────────────────────────────────────────────────

class Reader {
  #at = 0;
  constructor(private readonly data: Buffer, private readonly isLittle: boolean) {}

  get position(): number {
    return this.#at;
  }

  /** Every read goes through here, so none passes the end of the message. */
  #take(length: number): number {
    if (length > this.data.length - this.#at) throw new SessionBusError('a length past the message');
    const from = this.#at;
    this.#at += length;
    return from;
  }

  pad(align: number): void {
    this.#take((align - (this.#at % align)) % align);
  }

  u32(): number {
    this.pad(4);
    const from = this.#take(4);
    return this.isLittle ? this.data.readUInt32LE(from) : this.data.readUInt32BE(from);
  }

  #text(length: number, encoding: 'utf8' | 'latin1'): string {
    const from = this.#take(length);
    if (this.data[this.#take(1)] !== 0) throw new SessionBusError('a text without its end');
    return this.data.toString(encoding, from, from + length);
  }

  value(type: string, depth = 0): unknown {
    if (depth > MAX_DEPTH) throw new SessionBusError('nested too deep');
    switch (type[0]) {
      case 'y': return this.data[this.#take(1)];
      case 'b': return this.u32() === 1;
      case 'u': return this.u32();
      case 's':
      case 'o': return this.#text(this.u32(), 'utf8');
      case 'g': return this.#text(this.data[this.#take(1)]!, 'latin1');
      case 'v': {
        const signature = this.value('g') as string;
        if (completeTypes(signature).length !== 1) throw new SessionBusError('malformed signature');
        return new Variant(signature, this.value(signature, depth + 1));
      }
      case '(':
        this.pad(8);
        return completeTypes(type.slice(1, -1)).map((member) => this.value(member, depth + 1));
      case 'a': return this.#array(type.slice(1), depth);
      default: throw new SessionBusError('a type that is not read');
    }
  }

  #array(element: string, depth: number): unknown {
    const length = this.u32();
    this.pad(FIXED_ALIGN[element[0]!]!);
    if (length > this.data.length - this.#at) throw new SessionBusError('a length past the message');
    const end = this.#at + length;
    if (element === 'y') {
      const from = this.#take(length);
      return Buffer.from(this.data.subarray(from, from + length));
    }
    const members: unknown[] = [];
    while (this.#at < end) {
      if (element[0] === '{') {
        this.pad(8);
        members.push(completeTypes(element.slice(1, -1)).map((member) => this.value(member, depth + 1)));
      } else members.push(this.value(element, depth + 1));
    }
    if (this.#at !== end) throw new SessionBusError('an array with another length');
    // No key of the other side can touch a prototype.
    return element[0] === '{' ? Object.assign(Object.create(null), Object.fromEntries(members as [string, unknown][])) : members;
  }
}

// ── Messages ──────────────────────────────────────────────────────────────

interface Message {
  readonly type: number;
  readonly path?: string;
  readonly iface?: string;
  readonly member?: string;
  readonly errorName?: string;
  readonly replyTo?: number;
  readonly signature: string;
  readonly body: () => unknown[];
}

const HEADER_PATH = 1;
const HEADER_INTERFACE = 2;
const HEADER_MEMBER = 3;
const HEADER_ERROR_NAME = 4;
const HEADER_REPLY_SERIAL = 5;
const HEADER_DESTINATION = 6;
const HEADER_SIGNATURE = 8;

interface Call { readonly destination: string; readonly path: string; readonly iface: string; readonly member: string; readonly args: readonly unknown[] }

export function encodeCall(serial: number, { destination, path, iface, member, args }: Call): Buffer {
  const [takes] = METHODS[`${iface}.${member}`]!;
  const body = new Writer();
  completeTypes(takes).forEach((type, index) => body.value(type, args[index]));
  const fields: Array<[number, Variant]> = [
    [HEADER_PATH, new Variant('o', path)],
    [HEADER_INTERFACE, new Variant('s', iface)],
    [HEADER_MEMBER, new Variant('s', member)],
    [HEADER_DESTINATION, new Variant('s', destination)],
    ...(takes === '' ? [] : [[HEADER_SIGNATURE, new Variant('g', takes)] as [number, Variant]]),
  ];
  const message = new Writer();
  message.bytes(Buffer.from([0x6c, MessageType.Call, 0, 1]));
  message.u32(body.length);
  message.u32(serial);
  message.value('a(yv)', fields);
  message.pad(8);
  message.bytes(body.toBuffer());
  if (message.length > MAX_MESSAGE_BYTES) throw new SessionBusError('a message that is too long');
  return message.toBuffer();
}

const isLittleEndian = (data: Buffer): boolean => {
  if (data[0] !== 0x6c && data[0] !== 0x42) throw new SessionBusError('not a D-Bus message');
  return data[0] === 0x6c;
};

/** How long the message is whose first 16 bytes are here. Throws when that is above the bound. */
export function messageLength(start: Buffer): number {
  const isLittle = isLittleEndian(start);
  const read = (at: number) => (isLittle ? start.readUInt32LE(at) : start.readUInt32BE(at));
  const length = FIXED_HEADER_BYTES + Math.ceil(read(12) / 8) * 8 + read(4);
  if (length > MAX_MESSAGE_BYTES) throw new SessionBusError('a message that is too long');
  return length;
}

export function decodeMessage(data: Buffer): Message {
  const isLittle = isLittleEndian(data);
  const reader = new Reader(data, isLittle);
  const [, type] = [reader.value('y'), reader.value('y') as number, reader.value('y'), reader.value('y')];
  reader.u32();
  reader.u32();
  const fields = new Map((reader.value('a(yv)') as Array<[number, Variant]>).map(([code, field]) => [code, field.value]));
  reader.pad(8);
  const bodyAt = reader.position;
  const text = (code: number): string | undefined => {
    const value = fields.get(code);
    return typeof value === 'string' ? value : undefined;
  };
  const signature = text(HEADER_SIGNATURE) ?? '';
  const replyTo = fields.get(HEADER_REPLY_SERIAL);
  return {
    type: type!, path: text(HEADER_PATH), iface: text(HEADER_INTERFACE), member: text(HEADER_MEMBER), errorName: text(HEADER_ERROR_NAME), signature,
    ...(typeof replyTo === 'number' ? { replyTo } : {}),
    body: () => {
      const body = new Reader(data.subarray(bodyAt), isLittle);
      const values = completeTypes(signature).map((one) => body.value(one));
      if (body.position !== data.length - bodyAt) throw new SessionBusError('a body with another length');
      return values;
    },
  };
}

// ── The connection ────────────────────────────────────────────────────────

/** The first socket file that a bus address names; else its first abstract socket, with a zero byte before the name; else null. */
export function socketPathOf(address: string): string | null {
  for (const [key, before] of [['path', ''], ['abstract', '\0']] as const) {
    for (const one of address.split(';')) {
      const name = new RegExp(`^unix:(?:.*,)?${key}=([^,]+)`).exec(one)?.[1];
      if (name === undefined) continue;
      try {
        return before + decodeURIComponent(name);
      } catch {
        // The next address may be readable.
      }
    }
  }
  return null;
}

interface Waiting {
  readonly name: string;
  readonly answers: string;
  readonly timer: NodeJS.Timeout;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

interface Options {
  readonly uid?: number;
  readonly callTimeoutMs?: number;
}

export class SessionBus extends EventEmitter {
  #socket: Socket | null = null;
  #received: Buffer[] = [];
  #receivedBytes = 0;
  /** What the message that arrives needs; null while its first 16 bytes are not here. */
  #expected: number | null = null;
  #serial = 0;
  #ended: Error | null = null;
  readonly #waiting = new Map<number, Waiting>();
  readonly #signals = new EventEmitter();
  readonly #ready: Promise<void>;
  readonly #callTimeoutMs: number;

  constructor(address: string, { uid = process.getuid?.(), callTimeoutMs = CALL_TIMEOUT_MS }: Options = {}) {
    super();
    this.#callTimeoutMs = callTimeoutMs;
    this.#ready = this.#open(address, uid);
    this.#ready.catch((error: unknown) => this.#end(error instanceof SessionBusError ? error : new SessionBusError('the session bus did not answer')));
  }

  async #open(address: string, uid: number | undefined): Promise<void> {
    const path = socketPathOf(address);
    if (path === null || uid === undefined) throw new SessionBusError('no socket file of this user');
    if (!path.startsWith('\0')) {
      const file = await stat(path);
      if (!file.isSocket() || file.uid !== uid) throw new SessionBusError('no socket file of this user');
    }
    if (this.#ended) throw this.#ended;
    const socket = connect(path);
    this.#socket = socket;
    socket.on('error', () => this.#end(new SessionBusError('the session bus did not answer')));
    socket.on('close', () => this.#end(new SessionBusError('the session bus closed the connection')));
    await this.#authenticate(socket, uid);
    socket.on('data', (chunk: Buffer) => this.#receive(chunk));
    await this.#send({ destination: BUS_NAME, path: '/org/freedesktop/DBus', iface: BUS_NAME, member: 'Hello', args: [] });
  }

  /** One line each way. The bus sends nothing more before the first call. */
  #authenticate(socket: Socket, uid: number): Promise<void> {
    return new Promise((resolve, reject) => {
      let line = '';
      const finish = (error: Error | null): void => {
        clearTimeout(timer);
        socket.off('data', onData);
        socket.off('close', onClose);
        if (error) return reject(error);
        socket.write('BEGIN\r\n');
        resolve();
      };
      const refused = new SessionBusError('the session bus refused this user');
      const onClose = () => finish(refused);
      const onData = (chunk: Buffer) => {
        if (line.length + chunk.length > MAX_AUTH_LINE_BYTES) return finish(refused);
        line += chunk.toString('latin1');
        if (line.endsWith('\r\n')) finish(line.startsWith('OK ') ? null : refused);
      };
      const timer = setTimeout(() => finish(new SessionBusError('the session bus did not answer')), this.#callTimeoutMs);
      socket.on('data', onData);
      socket.on('close', onClose);
      socket.write(`\0AUTH EXTERNAL ${Buffer.from(String(uid)).toString('hex')}\r\n`);
    });
  }

  #receive(chunk: Buffer): void {
    this.#received.push(chunk);
    this.#receivedBytes += chunk.length;
    try {
      while (this.#receivedBytes >= (this.#expected ?? FIXED_HEADER_BYTES)) {
        const all = this.#received.length === 1 ? this.#received[0]! : Buffer.concat(this.#received, this.#receivedBytes);
        this.#received = [all];
        if (this.#expected === null) {
          this.#expected = messageLength(all);
          continue;
        }
        const message = decodeMessage(all.subarray(0, this.#expected));
        this.#received = [all.subarray(this.#expected)];
        this.#receivedBytes -= this.#expected;
        this.#expected = null;
        this.#handle(message);
      }
    } catch (error) {
      this.#end(error instanceof SessionBusError ? error : new SessionBusError('an unreadable message'));
    }
  }

  #handle(message: Message): void {
    if (message.type === MessageType.Signal) {
      const name = `${message.iface}.${message.member}`;
      if (SIGNALS[name] !== undefined && SIGNALS[name] === message.signature) this.#signals.emit(`${message.path} ${name}`, ...message.body());
      return;
    }
    const waiting = message.replyTo === undefined ? undefined : this.#waiting.get(message.replyTo);
    if (!waiting || (message.type !== MessageType.Reply && message.type !== MessageType.Error)) return;
    this.#waiting.delete(message.replyTo!);
    clearTimeout(waiting.timer);
    if (message.type === MessageType.Error) return waiting.reject(new SessionBusRefusal(`${waiting.name} was refused`, UNSUPPORTED.includes(message.errorName ?? '')));
    if (message.signature !== waiting.answers) return waiting.reject(new SessionBusError(`${waiting.name} had an unexpected answer`));
    try {
      const values = message.body();
      waiting.resolve(values.length > 1 ? values : values[0]);
    } catch (error) {
      waiting.reject(new SessionBusError(`${waiting.name} had an unreadable answer`));
      throw error;
    }
  }

  #send(call: Call): Promise<unknown> {
    if (this.#ended) return Promise.reject(this.#ended);
    const name = `${call.iface}.${call.member}`;
    const serial = this.#serial += 1;
    const message = encodeCall(serial, call);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(serial);
        reject(new SessionBusError(`${name} had no answer`));
      }, this.#callTimeoutMs);
      this.#waiting.set(serial, { name, answers: METHODS[name]![1], timer, resolve, reject });
      this.#socket!.write(message);
    });
  }

  async #call(call: Call): Promise<unknown> {
    await this.#ready;
    return this.#send(call);
  }

  #end(error: Error): void {
    if (this.#ended) return;
    this.#ended = error;
    this.#received = [];
    this.#socket?.destroy();
    for (const { timer, reject } of this.#waiting.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.#waiting.clear();
    if (this.listenerCount('error') > 0) this.emit('error', error);
  }

  async getProxyObject(destination: string, path: string) {
    return {
      getInterface: (iface: string) => {
        const methods = Object.keys(METHODS).filter((name) => name.startsWith(`${iface}.`) && !name.slice(iface.length + 1).includes('.'));
        return {
          ...Object.fromEntries(methods.map((name) => {
            const member = name.slice(iface.length + 1);
            return [member, (...args: unknown[]) => this.#call({ destination, path, iface, member, args })];
          })),
          on: (signal: string, listener: (...args: unknown[]) => void) => {
            this.#signals.on(`${path} ${iface}.${signal}`, listener);
            const rule = `type='signal',sender='${destination}',interface='${iface}',path='${path}',member='${signal}'`;
            // Sent before the call that brings the signal. Without it the wait for the signal ends by its own limit.
            void this.#call({ destination: BUS_NAME, path: '/org/freedesktop/DBus', iface: BUS_NAME, member: 'AddMatch', args: [rule] }).catch(() => undefined);
          },
          removeListener: (signal: string, listener: (...args: unknown[]) => void) => {
            this.#signals.off(`${path} ${iface}.${signal}`, listener);
          },
        };
      },
    };
  }

  disconnect(): void {
    this.#end(new SessionBusError('the connection was closed'));
  }
}

export const sessionBusModule = {
  sessionBus: ({ busAddress }: { readonly busAddress: string }) => new SessionBus(busAddress),
  Variant,
};
