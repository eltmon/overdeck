import { Duplex, PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createGoogleCloudTranscription } from '../../src/voice/google-cloud-transcription.js';

const googleMocks = vi.hoisted(() => ({
  openSpeechStream: vi.fn(),
}));

vi.mock('../../src/voice/google-speech-stream.js', () => googleMocks);

beforeEach(() => { googleMocks.openSpeechStream.mockReset(); });

describe('createGoogleCloudTranscription', () => {
  it('tells a caller who listens after the start that the stream could not be opened', async () => {
    googleMocks.openSpeechStream.mockImplementationOnce(() => { throw new Error('no such key'); });
    const emitter = createGoogleCloudTranscription('api-key', 'latest_long');
    const failed = vi.fn();
    emitter.onError(failed);
    await vi.waitFor(() => expect(failed).toHaveBeenCalledWith(new Error('no such key')));
    expect(emitter.getLastError()).toBe('no such key');
    emitter.close();
  });

  it('gives partial and committed text and errors to the voice turn, and ends a stop with the stream', async () => {
    const stream = new PassThrough({ objectMode: true });
    googleMocks.openSpeechStream.mockReturnValueOnce(stream);
    const emitter = createGoogleCloudTranscription('api-key', 'latest_long');
    const heard: string[] = [];
    emitter.onPartial((text) => heard.push(`partial ${text}`));
    emitter.onCommitted((text) => heard.push(`committed ${text}`));
    emitter.onError((error) => heard.push(`error ${error.message}`));
    stream.write({ error: null, results: [{ isFinal: false, transcript: ' hel ' }, { isFinal: false, transcript: '' }] });
    stream.write({ error: null, results: [{ isFinal: true, transcript: 'hello' }] });
    await vi.waitFor(() => expect(heard).toEqual(['partial hel', 'committed hello']));
    await emitter.stop();
    stream.emit('error', new Error('late'));
    expect(heard.at(-1)).toBe('error late');
    emitter.close();
  });

  it('buffers early audio until the Google stream is ready', async () => {
    const chunks: Buffer[] = [];
    const stream = new Duplex({
      read: () => undefined,
      write: (chunk: Buffer, _encoding, done) => { chunks.push(chunk); done(); },
    });
    googleMocks.openSpeechStream.mockReturnValueOnce(stream);

    const emitter = createGoogleCloudTranscription('api-key', 'latest_long');
    expect(emitter.sendAudio(Buffer.from('early'))).toBe(true);

    await vi.waitFor(() => expect(Buffer.concat(chunks).toString()).toBe('early'));
    emitter.close();
  });

  it('declares the 16 kHz rate every /ws/voice client captures', async () => {
    googleMocks.openSpeechStream.mockReturnValueOnce(new PassThrough());
    const emitter = createGoogleCloudTranscription('api-key', 'latest_long');
    await vi.dynamicImportSettled();
    expect(googleMocks.openSpeechStream.mock.calls[0]?.[0]).toEqual({
      apiKey: 'api-key', model: 'latest_long', languageCode: 'en-US', sampleRateHertz: 16000,
    });
    emitter.close();
  });

  it('reports backpressure when the pre-ready audio buffer is full', () => {
    const emitter = createGoogleCloudTranscription('api-key', 'latest_long');
    expect(emitter.sendAudio(Buffer.alloc(1_000_000))).toBe(true);
    expect(emitter.sendAudio(Buffer.alloc(1))).toBe(false);
    emitter.close();
  });

  it.skipIf(!process.env.GOOGLE_CLOUD_SPEECH_API_KEY)(
    'returns an ITurnEmitter for Google Cloud streaming recognition',
    () => {
      const emitter = createGoogleCloudTranscription(
        process.env.GOOGLE_CLOUD_SPEECH_API_KEY!,
        'latest_long'
      );

      expect(emitter).toMatchObject({
        onPartial: expect.any(Function),
        onCommitted: expect.any(Function),
        onError: expect.any(Function),
        sendAudio: expect.any(Function),
        stop: expect.any(Function),
        close: expect.any(Function),
      });
      emitter.close();
    }
  );
});
