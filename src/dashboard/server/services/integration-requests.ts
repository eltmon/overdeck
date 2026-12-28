/**
 * Integration request frames and their answers (PAN-6146 WI-1).
 *
 * One place that sends a PAN-6140 integration request frame to the overdeck.ai directory and waits
 * for its answer, so the installs cache, the token client and the management routes share one
 * correlation, timeout and error mapping. `integration-install-start` answers
 * `integration-install-url`, `integration-token` answers `integration-token-result`, `integration-chat`
 * answers `integration-chat-result` (PAN-7718), and `integration-list`, `integration-allowlist` and `integration-uninstall` answer `integration-installs`.
 * An `error` frame with the same `requestId` rejects with its code.
 *
 * Error messages come from the directory's `error.message` or fixed strings here, never from a token
 * or an event body (PAN-6146 D-15). The structure follows `directory-inbox.ts`.
 */
import { randomBytes } from 'node:crypto';
import type { ConnectErrorCode, DirectoryToMachineFrame, MachineToDirectoryFrame } from '@overdeck/contracts';

export const INTEGRATION_REQUEST_TIMEOUT_MS = 10_000;
export const INTEGRATION_OFFLINE_MESSAGE = 'Sign in with pan account login and wait for the overdeck.ai directory to connect';

export interface IntegrationDirectoryPort {
  isOnline(): boolean;
  send(frame: MachineToDirectoryFrame): boolean;
  on<T extends DirectoryToMachineFrame['type']>(type: T, handler: (frame: Extract<DirectoryToMachineFrame, { type: T }>) => void): () => void;
}

export type IntegrationRequestErrorCode = ConnectErrorCode | 'offline' | 'timeout' | 'malformed_answer';

/** `code` is a ConnectErrorCode from the directory, or 'offline' / 'timeout' / 'malformed_answer' from this machine. */
export class IntegrationRequestError extends Error {
  constructor(readonly code: IntegrationRequestErrorCode, message: string) {
    super(message);
    this.name = 'IntegrationRequestError';
  }
}

type IntegrationRequest = Extract<
  MachineToDirectoryFrame,
  { type: 'integration-install-start' | 'integration-list' | 'integration-allowlist' | 'integration-token' | 'integration-chat' | 'integration-uninstall' }
>;
type WithoutRequestId<F> = F extends unknown ? Omit<F, 'requestId'> : never;

/** An integration request frame without its `requestId`; `requestIntegration` mints one. */
export type IntegrationRequestFrame = WithoutRequestId<IntegrationRequest>;

/** The type of the directory frame that answers a request of type `T`. */
type AnswerTypeOf<T extends IntegrationRequest['type']> = T extends 'integration-install-start'
  ? 'integration-install-url'
  : T extends 'integration-token'
    ? 'integration-token-result'
    : T extends 'integration-chat'
      ? 'integration-chat-result'
      : 'integration-installs';

/** The directory frame that answers a request of type `T`. */
export type IntegrationAnswerOf<T extends IntegrationRequest['type']> = Extract<DirectoryToMachineFrame, { type: AnswerTypeOf<T> }>;

function answerTypeOf(type: IntegrationRequest['type']): AnswerTypeOf<IntegrationRequest['type']> {
  if (type === 'integration-install-start') return 'integration-install-url';
  if (type === 'integration-token') return 'integration-token-result';
  if (type === 'integration-chat') return 'integration-chat-result';
  return 'integration-installs';
}

export function requestIntegration<F extends IntegrationRequestFrame>(
  directory: IntegrationDirectoryPort | null,
  frame: F,
  timeoutMs = INTEGRATION_REQUEST_TIMEOUT_MS,
): Promise<IntegrationAnswerOf<F['type']>> {
  if (!directory?.isOnline()) return Promise.reject(new IntegrationRequestError('offline', INTEGRATION_OFFLINE_MESSAGE));
  const requestId = randomBytes(8).toString('hex');
  return new Promise((resolve, reject) => {
    const offs: Array<() => void> = [];
    let settled = false;
    const done = (outcome: IntegrationAnswerOf<F['type']> | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const off of offs) off();
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };
    const timer = setTimeout(
      () => done(new IntegrationRequestError('timeout', 'The overdeck.ai directory did not answer the integration request')),
      timeoutMs,
    );
    offs.push(
      directory.on(answerTypeOf(frame.type), (answer) => {
        if (answer.requestId === requestId) done(answer as IntegrationAnswerOf<F['type']>);
      }),
      directory.on('error', (error) => {
        if (error.requestId === requestId) done(new IntegrationRequestError(error.code, error.message));
      }),
    );
    if (!directory.send({ ...frame, requestId } as IntegrationRequest)) {
      done(new IntegrationRequestError('offline', INTEGRATION_OFFLINE_MESSAGE));
    }
  });
}
