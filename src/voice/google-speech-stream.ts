/**
 * The one call of Google Cloud Speech that Overdeck makes: `Speech.StreamingRecognize` over gRPC (PAN-7803).
 *
 * The package `@google-cloud/speech` brings deprecated ones with it, and npm names them at every install. The few
 * fields that are sent and read are written here by hand; the field numbers are those of
 * google/cloud/speech/v1p1beta1/cloud_speech.proto.
 */
import { Client, credentials, Metadata, type ChannelCredentials } from '@grpc/grpc-js';
import { Duplex } from 'node:stream';

const ADDRESS = 'speech.googleapis.com:443';
const METHOD = '/google.cloud.speech.v1p1beta1.Speech/StreamingRecognize';
const LINEAR16 = 1;

export interface SpeechConfig {
  readonly model: string;
  readonly sampleRateHertz: number;
  readonly languageCode: string;
}

export interface SpeechResponse {
  /** With the first alternative of each. */
  readonly results: ReadonlyArray<{ readonly isFinal: boolean; readonly transcript: string }>;
  /** What Google says inside the stream. */
  readonly error: string | null;
}

// ── Protocol buffers ──────────────────────────────────────────────────────

const VARINT = 0;
const FIXED64 = 1;
const BYTES = 2;
const FIXED32 = 5;

function varint(value: number): Buffer {
  const bytes: number[] = [];
  for (let left = value; ; left = Math.floor(left / 128)) {
    if (left < 128) return Buffer.from([...bytes, left]);
    bytes.push((left % 128) | 0x80);
  }
}
const numberField = (id: number, value: number) => Buffer.concat([varint(id * 8 + VARINT), varint(value)]);
const bytesField = (id: number, value: Buffer) => Buffer.concat([varint(id * 8 + BYTES), varint(value.length), value]);
const textField = (id: number, value: string) => bytesField(id, Buffer.from(value, 'utf8'));

export const encodeConfig = ({ model, sampleRateHertz, languageCode }: SpeechConfig): Buffer => {
  const isPunctuated = numberField(11, 1);
  const recognition = Buffer.concat([
    numberField(1, LINEAR16), numberField(2, sampleRateHertz), textField(3, languageCode), isPunctuated, textField(13, model),
  ]);
  const singleUtterance = numberField(2, 0);
  const interimResults = numberField(3, 1);
  return bytesField(1, Buffer.concat([bytesField(1, recognition), singleUtterance, interimResults]));
};
export const encodeAudio = (audio: Buffer): Buffer => bytesField(2, audio);

/** The fields of a message; a number for a varint, null for a fixed one, which nothing here needs. */
function* fieldsOf(message: Buffer): Generator<{ id: number; value: number | Buffer | null }> {
  let at = 0;
  const next = (): number => {
    let value = 0;
    for (let shift = 0; shift < 70; shift += 7) {
      const byte = message[at];
      if (byte === undefined) break;
      at += 1;
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error('Google Cloud STT sent an unreadable message');
  };
  const skip = (length: number): Buffer => {
    if (length > message.length - at) throw new Error('Google Cloud STT sent an unreadable message');
    at += length;
    return message.subarray(at - length, at);
  };
  while (at < message.length) {
    const tag = next();
    const id = Math.floor(tag / 8);
    switch (tag % 8) {
      case VARINT: yield { id, value: next() }; break;
      case BYTES: yield { id, value: skip(next()) }; break;
      case FIXED64: skip(8); yield { id, value: null }; break;
      case FIXED32: skip(4); yield { id, value: null }; break;
      default: throw new Error('Google Cloud STT sent an unreadable message');
    }
  }
}
const first = (message: Buffer, id: number): Buffer | null => {
  for (const field of fieldsOf(message)) if (field.id === id && Buffer.isBuffer(field.value)) return field.value;
  return null;
};

export function decodeResponse(message: Buffer): SpeechResponse {
  const results: Array<{ isFinal: boolean; transcript: string }> = [];
  let error: string | null = null;
  for (const { id, value } of fieldsOf(message)) {
    if (!Buffer.isBuffer(value)) continue;
    if (id === 1) error = first(value, 2)?.toString('utf8') ?? 'Google Cloud STT reported an error';
    if (id !== 2) continue;
    const alternative = first(value, 1);
    results.push({
      isFinal: [...fieldsOf(value)].some((field) => field.id === 2 && field.value === 1),
      transcript: (alternative && first(alternative, 1)?.toString('utf8')) ?? '',
    });
  }
  return { results, error };
}

// ── The call ──────────────────────────────────────────────────────────────

interface Endpoint { readonly address?: string; readonly channel?: ChannelCredentials }

/** Takes raw audio and gives a `SpeechResponse` for each message. No error of it carries the API key. */
export function openSpeechStream({ apiKey, ...config }: SpeechConfig & { readonly apiKey: string }, { address = ADDRESS, channel }: Endpoint = {}): Duplex {
  const metadata = new Metadata();
  try {
    metadata.set('x-goog-api-key', apiKey.trim());
  } catch {
    // The library names the value in its error.
    throw new Error('The Google Cloud STT API key has characters that a key cannot have');
  }
  const client = new Client(address, channel ?? credentials.createSsl());
  const call = client.makeBidiStreamRequest(METHOD, (message: Buffer) => message, decodeResponse, metadata);
  const withoutKey = (text: string) => new Error(text.replaceAll(apiKey.trim(), '***'));
  let hasConfig = false;
  const sendConfig = (): void => {
    if (!hasConfig) call.write(encodeConfig(config));
    hasConfig = true;
  };
  const stream = new Duplex({
    readableObjectMode: true,
    // Google ends a stream that has its settings and gets no audio, so they go out with the first audio.
    write(audio: Buffer, _encoding, done) {
      sendConfig();
      call.write(encodeAudio(audio), () => done());
    },
    final(done) {
      sendConfig();
      call.end();
      done();
    },
    read() {
      call.resume();
    },
    destroy(error, done) {
      call.cancel();
      client.close();
      done(error);
    },
  });
  call.on('data', (response: SpeechResponse) => {
    if (response.error !== null) stream.destroy(withoutKey(response.error));
    else if (!stream.push(response)) call.pause();
  });
  call.on('end', () => stream.push(null));
  call.on('error', (error: Error) => stream.destroy(withoutKey(error.message)));
  return stream;
}
