import { credentials, Server, ServerCredentials, status, type ServerDuplexStream } from '@grpc/grpc-js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { decodeResponse, encodeAudio, encodeConfig, openSpeechStream, type SpeechResponse } from '../../src/voice/google-speech-stream.js';

// PAN-7803. The bytes of @google-cloud/speech 7.5.0 for the same settings, audio and answers.
const CONFIG = '0a210a1b080110807d1a05656e2d555358016a0b6c61746573745f6c6f6e6710001801';
const AUDIO = '1203010203';
const [PARTIAL, FINAL, EVENT, REFUSED] = [
  '12340a1c0a0c68656c6c6f2077c3b6726c64150000003f1a071a0568656c6c6f0a070a056f7468657210001d6666663f220408011005200050ffffffffffffffff7f',
  '120a0a060a04646f6e65100112002a020803',
  '2001',
  '0a110803120d496e76616c696420617564696f',
] as const;
const SETTINGS = { model: 'latest_long', sampleRateHertz: 16_000, languageCode: 'en-US' };
const hex = (text: string) => Buffer.from(text, 'hex');

describe('the messages', () => {
  it('are byte by byte those of the package of Google', () => {
    expect(encodeConfig(SETTINGS).toString('hex')).toBe(CONFIG);
    expect(encodeAudio(Buffer.from([1, 2, 3])).toString('hex')).toBe(AUDIO);
  });

  it('are read with the first alternative, and past what nobody needs', () => {
    expect(decodeResponse(hex(PARTIAL))).toEqual({ error: null, results: [{ isFinal: false, transcript: 'hello wörld' }] });
    expect(decodeResponse(hex(FINAL))).toEqual({ error: null, results: [{ isFinal: true, transcript: 'done' }, { isFinal: false, transcript: '' }] });
    expect(decodeResponse(hex(EVENT))).toEqual({ error: null, results: [] });
    expect(decodeResponse(hex(REFUSED))).toEqual({ error: 'Invalid audio', results: [] });
  });

  it('are refused when they are cut short or are none', () => {
    for (const bytes of [hex(FINAL).subarray(0, 9), hex('12ff'), hex('0b'), Buffer.alloc(11, 0xff)]) expect(() => decodeResponse(bytes)).toThrow('unreadable message');
  });
});

describe('openSpeechStream', () => {
  let server: Server;
  let address: string;
  let key: unknown;
  let received: string[];
  let answer: (call: ServerDuplexStream<Buffer, Buffer>) => void;
  beforeEach(async () => {
    received = [];
    server = new Server();
    const asIs = (bytes: Buffer) => bytes;
    server.addService({ StreamingRecognize: {
      path: '/google.cloud.speech.v1p1beta1.Speech/StreamingRecognize', requestStream: true, responseStream: true,
      requestSerialize: asIs, requestDeserialize: asIs, responseSerialize: asIs, responseDeserialize: asIs,
    } }, { StreamingRecognize: (call: ServerDuplexStream<Buffer, Buffer>) => {
      [key] = call.metadata.get('x-goog-api-key');
      call.on('data', (bytes: Buffer) => received.push(bytes.toString('hex')));
      answer(call);
    } });
    const port = await new Promise<number>((resolve, reject) => {
      server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, bound) => (error ? reject(error) : resolve(bound)));
    });
    address = `127.0.0.1:${port}`;
  });
  afterEach(() => server.forceShutdown());
  const open = () => openSpeechStream({ apiKey: ' key-for-a-test\n', ...SETTINGS }, { address, channel: credentials.createInsecure() });

  it('sends the settings before the first audio, and gives the answers until the end', async () => {
    answer = (call) => call.on('end', () => {
      for (const one of [PARTIAL, FINAL]) call.write(hex(one));
      call.end();
    });
    const stream = open();
    stream.write(Buffer.from([1, 2, 3]));
    stream.end(Buffer.from([1, 2, 3]));
    const heard: SpeechResponse[] = [];
    for await (const one of stream) heard.push(one as SpeechResponse);
    expect(heard.flatMap(({ results }) => results.map(({ transcript }) => transcript))).toEqual(['hello wörld', 'done', '']);
    expect([key, received]).toEqual(['key-for-a-test', [CONFIG, AUDIO, AUDIO]]);
  });

  it('sends the settings also when a turn ends without audio, as the package did', async () => {
    answer = (call) => call.on('end', () => call.end());
    const stream = open();
    stream.end();
    for await (const _ of stream) { /* until the end */ }
    expect(received).toEqual([CONFIG]);
  });

  it.each([
    ['in the stream', (call: ServerDuplexStream<Buffer, Buffer>) => void call.write(hex(REFUSED)), 'Invalid audio'],
    ['of the call, without the key', (call: ServerDuplexStream<Buffer, Buffer>) => void call.emit('error', { code: status.INVALID_ARGUMENT, details: 'not valid: key-for-a-test' }), '3 INVALID_ARGUMENT: not valid: ***'],
  ])('passes on an error %s', async (_name, refuse, message) => {
    answer = refuse;
    const stream = open();
    const error = new Promise<Error>((resolve) => { stream.on('error', resolve); });
    stream.resume();
    stream.write(Buffer.from([1]));
    expect((await error).message).toBe(message);
  });

  it('names no key that has characters a key cannot have', () => {
    expect(() => openSpeechStream({ apiKey: 'secret\nwords', ...SETTINGS }, { address })).toThrow(/^The Google Cloud STT API key has characters that a key cannot have$/);
  });
});
