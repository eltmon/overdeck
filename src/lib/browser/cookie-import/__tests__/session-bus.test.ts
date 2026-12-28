import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import recorded from './fixtures/secret-service-messages.json';
import { CALL_TIMEOUT_MS, completeTypes, decodeMessage, encodeCall, MAX_MESSAGE_BYTES, messageLength, SessionBus, socketPathOf, Variant } from '../session-bus.js';

// PAN-7803. The fixtures are the bytes between dbus-next 0.10.2 and a real GNOME Keyring, with a made-up secret.
const NAME = 'org.freedesktop.secrets';
const PATH = '/org/freedesktop/secrets';
const SERVICE = 'org.freedesktop.Secret.Service';
const LOGIN = `${PATH}/collection/login`;
const hex = (text: string) => Buffer.from(text, 'hex');
const answerOf = (name: keyof typeof recorded) => decodeMessage(hex(recorded[name].reply));

describe('the messages', () => {
  const session = answerOf('OpenSessionPlain').body()[1] as string;
  const items = answerOf('SearchItems').body()[0] as string[];
  const attributes = { application: 'pan7803', n: 'é' };
  const properties = { 'org.freedesktop.Secret.Item.Label': new Variant('s', 'lab'), 'org.freedesktop.Secret.Item.Attributes': new Variant('a{ss}', attributes) };
  const publicKey = Buffer.from(Array.from({ length: 128 }, (_, index) => index + 1));

  it.each([
    ['Hello', []],
    ['OpenSession', ['dh-ietf1024-sha256-aes128-cbc-pkcs7', new Variant('ay', publicKey)]],
    ['ReadAlias', ['default']],
    ['SearchItems', [attributes]],
    ['Unlock', [[LOGIN]]],
    ['GetSecrets', [items, session]],
    ['CreateItem', [properties, [session, Buffer.alloc(0), Buffer.from('fixture'), 'text/plain'], true]],
  ] as const)('%s is sent byte by byte as dbus-next sent it', (member, args) => {
    const theirs = hex(recorded[member].call);
    const { path, iface } = decodeMessage(theirs);
    const ours = encodeCall(theirs.readUInt32LE(8), { destination: member === 'Hello' ? 'org.freedesktop.DBus' : NAME, path: path!, iface: iface!, member, args });
    expect(ours.toString('hex')).toBe(recorded[member].call);
  });

  it('reads the answers of a real keyring', () => {
    expect(answerOf('SearchItems').body()).toEqual([[`${LOGIN}/4`], []]);
    expect(answerOf('Unlock').body()).toEqual([[LOGIN], '/']);
    expect(answerOf('CreateItem').body()).toEqual([`${LOGIN}/4`, '/']);
    const [output, path] = answerOf('OpenSession').body() as [Variant, string];
    expect([output.signature, (output.value as Buffer).length, path.startsWith(`${PATH}/session/`)]).toEqual(['ay', 128, true]);
    const secrets = answerOf('GetSecrets').body()[0] as Record<string, unknown[]>;
    expect(secrets[`${LOGIN}/4`]).toEqual([session, Buffer.alloc(0), Buffer.from('fixture'), expect.any(String)]);
  });

  it('refuses each recorded answer when it is cut short or one length in it is too large', () => {
    for (const { reply } of Object.values(recorded)) {
      const whole = hex(reply);
      for (let length = 0; length < whole.length; length += 1) {
        expect(() => decodeMessage(whole.subarray(0, length)).body()).toThrow();
      }
    }
    const huge = hex(recorded.SearchItems.reply);
    huge.writeUInt32LE(0xffff_fff0, huge.length - huge.readUInt32LE(4));
    expect(() => decodeMessage(huge).body()).toThrow('a length past the message');
  });

  it('refuses a message above the bound by its first 16 bytes', () => {
    const start = hex(recorded.Hello.reply).subarray(0, 16);
    start.writeUInt32LE(MAX_MESSAGE_BYTES, 4);
    expect(() => messageLength(start)).toThrow('too long');
    start.writeUInt32LE(0, 4);
    start.writeUInt32LE(0xffff_ffff, 12);
    expect(() => messageLength(start)).toThrow('too long');
    expect(() => messageLength(Buffer.alloc(16))).toThrow('not a D-Bus message');
  });

  it('refuses a signature that is not well formed or too deep', () => {
    expect(completeTypes('a{o(oayays)}s')).toEqual(['a{o(oayays)}', 's']);
    for (const signature of ['(', '()', 'a', '{s}', 'a{sss}', 'z', 'aaaaaaaaaaaay', '__proto__']) expect(() => completeTypes(signature)).toThrow();
  });
});

describe('socketPathOf', () => {
  it('takes the first socket file of an address, else the first abstract socket', () => {
    expect(socketPathOf('unix:path=/run/user/1000/bus')).toBe('/run/user/1000/bus');
    expect(socketPathOf('tcp:host=a;unix:abstract=/tmp/dbus-x%20y,guid=1')).toBe('\0/tmp/dbus-x y');
    expect(socketPathOf('unix:abstract=/tmp/x,guid=1;tcp:host=a;unix:guid=2,path=/tmp/a%20b')).toBe('/tmp/a b');
    for (const none of ['', 'tcp:host=localhost,port=1', 'unixexec:path=/bin/sh', 'unix:path=%zz']) expect(socketPathOf(none)).toBeNull();
  });
});

/** An answer, written by hand. */
function reply(to: number, signature: string, body: Buffer, type = 2, errorName = ''): Buffer {
  const named = Buffer.concat([hex('04017300'), text(errorName)]);
  const error = errorName === '' ? Buffer.alloc(0) : Buffer.concat([named, Buffer.alloc((8 - (named.length % 8)) % 8)]);
  const fields = Buffer.concat([hex('05017500'), Buffer.alloc(4), error, hex('08016700'), Buffer.from([signature.length]), Buffer.from(`${signature}\0`)]);
  fields.writeUInt32LE(to, 4);
  const start = Buffer.concat([hex(`6c0${type}0101`), Buffer.alloc(12)]);
  start.writeUInt32LE(body.length, 4);
  start.writeUInt32LE(99, 8);
  start.writeUInt32LE(fields.length, 12);
  return Buffer.concat([start, fields, Buffer.alloc((8 - (fields.length % 8)) % 8), body]);
}
const text = (value: string): Buffer => {
  const length = Buffer.alloc(4);
  length.writeUInt32LE(Buffer.byteLength(value));
  return Buffer.concat([length, Buffer.from(`${value}\0`)]);
};

describe('SessionBus', () => {
  let folder: string;
  let server: Server;
  let path: string;
  let bus: SessionBus | null;
  let sockets: Socket[];
  /** What the bus answers to the sign-in, and to each call after Hello. */
  let greeting: string;
  let onCall: (member: string, serial: number, socket: Socket) => void;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'session-bus-'));
    path = join(folder, 'bus');
    [bus, sockets, greeting, onCall] = [null, [], 'OK 0123\r\n', () => undefined];
    server = createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => undefined);
      let received = Buffer.alloc(0);
      let isSignedIn = false;
      socket.on('data', (chunk: Buffer) => {
        received = Buffer.concat([received, chunk]);
        if (!isSignedIn) {
          if (!received.includes('BEGIN\r\n')) return void (received.includes('\r\n') && socket.write(greeting));
          isSignedIn = true;
          received = received.subarray(received.indexOf('BEGIN\r\n') + 7);
        }
        while (received.length >= 16 && received.length >= messageLength(received)) {
          const one = received.subarray(0, messageLength(received));
          received = received.subarray(one.length);
          const { member } = decodeMessage(one);
          if (member === 'Hello') socket.write(reply(one.readUInt32LE(8), 's', text(':1.1')));
          else onCall(member!, one.readUInt32LE(8), socket);
        }
      });
    });
    await new Promise<void>((resolve) => { server.listen(path, resolve); });
  });
  afterEach(async () => {
    vi.useRealTimers();
    bus?.disconnect();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => { server.close(resolve); });
    await rm(folder, { recursive: true });
  });

  const alias = async (options?: ConstructorParameters<typeof SessionBus>[1], address = `unix:path=${path}`): Promise<unknown> => {
    bus = new SessionBus(address, options);
    return (await bus.getProxyObject(NAME, PATH)).getInterface(SERVICE)['ReadAlias' as never]('default' as never);
  };

  it('answers a call, also when the answer comes one byte at a time', async () => {
    onCall = (_member, serial, socket) => {
      for (const byte of reply(serial, 'o', text(LOGIN))) socket.write(Buffer.from([byte]));
    };
    expect(await alias()).toBe(LOGIN);
  });

  it('talks to a bus that has only an abstract address', async () => {
    onCall = (_member, serial, socket) => socket.write(reply(serial, 'o', text(LOGIN)));
    const name = `pan7803-${process.pid}-${Date.now()}`;
    const abstract = createServer((socket) => { server.emit('connection', socket); });
    await new Promise<void>((resolve) => { abstract.listen(`\0${name}`, resolve); });
    try {
      expect(await alias({}, `unix:abstract=${name},guid=1`)).toBe(LOGIN);
    } finally {
      bus!.disconnect();
      await new Promise((resolve) => { abstract.close(resolve); });
    }
  });

  it.each([
    ['org.freedesktop.DBus.Error.NotSupported', true],
    ['org.freedesktop.DBus.Error.InvalidArgs', true],
    ['org.freedesktop.DBus.Error.NoReply', false],
    ['org.freedesktop.DBus.Error.AccessDenied', false],
  ])('knows from the error %s whether the keyring can do it: unsupported %s', async (name, isUnsupported) => {
    onCall = (_member, serial, socket) => socket.write(reply(serial, 's', text('hidden words'), 3, name));
    await expect(alias()).rejects.toMatchObject({ isUnsupported, message: 'org.freedesktop.Secret.Service.ReadAlias was refused' });
  });

  it('refuses an answer with another signature, and one that is an error, without its text', async () => {
    onCall = (_member, serial, socket) => socket.write(reply(serial, 's', text('hidden words')));
    await expect(alias()).rejects.toThrow('org.freedesktop.Secret.Service.ReadAlias had an unexpected answer');
    bus!.disconnect();
    onCall = (_member, serial, socket) => socket.write(reply(serial, 's', text('hidden words'), 3));
    await expect(alias()).rejects.toThrow('org.freedesktop.Secret.Service.ReadAlias was refused');
  });

  it('ends the connection at a message that is too long, before it arrives', async () => {
    onCall = (_member, serial, socket) => {
      const start = reply(serial, 'o', text(LOGIN)).subarray(0, 16);
      start.writeUInt32LE(0x7fff_ffff, 4);
      socket.write(start);
    };
    const failed = vi.fn();
    const call = alias();
    bus!.on('error', failed);
    await expect(call).rejects.toThrow('a message that is too long');
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it('sends nothing to a socket of another user, to a plain file, or to an address without a socket', async () => {
    await expect(alias({ uid: process.getuid!() + 1 })).rejects.toThrow('no socket file of this user');
    await writeFile(join(folder, 'file'), '');
    await expect(alias({}, `unix:path=${join(folder, 'file')}`)).rejects.toThrow('no socket file of this user');
    await expect(alias({}, 'tcp:host=localhost,port=1')).rejects.toThrow('no socket file of this user');
    expect(sockets).toEqual([]);
  });

  it('ends when the bus refuses the user, talks without end, or closes', async () => {
    greeting = 'REJECTED EXTERNAL\r\n';
    await expect(alias()).rejects.toThrow('refused this user');
    greeting = 'x'.repeat(5_000);
    await expect(alias()).rejects.toThrow('refused this user');
    greeting = 'OK 0123\r\n';
    onCall = (_member, _serial, socket) => socket.destroy();
    await expect(alias()).rejects.toThrow('closed the connection');
  });

  it('gives up on a call without an answer after 25 seconds', async () => {
    const arrived = new Promise<void>((resolve) => { onCall = () => resolve(); });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const call = alias();
    const ended = expect(call).rejects.toThrow('ReadAlias had no answer');
    await arrived;
    vi.advanceTimersByTime(CALL_TIMEOUT_MS);
    await ended;
  });

  it('asks for a signal before the call that brings it, and hears only that one', async () => {
    const prompt = `${PATH}/prompt/p1`;
    const members: string[] = [];
    const signal = (at: string) => {
      const field = (code: number, type: string, value: string) => {
        const head = Buffer.from([code, 1, type.charCodeAt(0), 0]);
        const part = Buffer.concat([head, text(value)]);
        return Buffer.concat([part, Buffer.alloc((8 - (part.length % 8)) % 8)]);
      };
      const fields = Buffer.concat([field(1, 'o', at), field(2, 's', 'org.freedesktop.Secret.Prompt'), field(3, 's', 'Completed'), hex('08016700'), Buffer.from('\x02bv\0')]);
      const body = Buffer.concat([hex('00000000'), Buffer.from('\x01s\0'), Buffer.alloc(1), text('')]);
      const start = Buffer.concat([hex('6c040101'), Buffer.alloc(12)]);
      start.writeUInt32LE(body.length, 4);
      start.writeUInt32LE(5, 8);
      start.writeUInt32LE(fields.length, 12);
      return Buffer.concat([start, fields, Buffer.alloc((8 - (fields.length % 8)) % 8), body]);
    };
    onCall = (member, serial, socket) => {
      members.push(member);
      socket.write(reply(serial, '', Buffer.alloc(0)));
      if (member === 'Prompt') socket.write(Buffer.concat([signal(`${prompt}x`), signal(prompt)]));
    };
    bus = new SessionBus(`unix:path=${path}`);
    const proxy = (await bus.getProxyObject(NAME, prompt)).getInterface('org.freedesktop.Secret.Prompt');
    const heard: unknown[][] = [];
    const completed = new Promise<void>((resolve) => {
      proxy.on('Completed', (...args) => { heard.push(args); resolve(); });
    });
    await proxy['Prompt' as never]('' as never);
    await completed;
    expect(members).toEqual(['AddMatch', 'Prompt']);
    expect(heard).toEqual([[false, new Variant('s', '')]]);
  });
});
