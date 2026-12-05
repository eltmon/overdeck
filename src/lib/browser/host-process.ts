// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: packages/shared/src/HostProcess.ts @ c60c07ab2a1
/**
 * Host process references the browser host reads (PAN-6037). Each defaults to the
 * running process and can be replaced in tests with `Effect.provideService`.
 * Ported subset: Platform, Environment and UserId; the other upstream references
 * have no P1 reader.
 */
import { Context } from 'effect';

export const Platform = Context.Reference<NodeJS.Platform>('@overdeck/browser/HostProcess/Platform', {
  defaultValue: () => process.platform,
});

export const Environment = Context.Reference<NodeJS.ProcessEnv>('@overdeck/browser/HostProcess/Environment', {
  defaultValue: () => process.env,
});

export const UserId = Context.Reference<number | undefined>('@overdeck/browser/HostProcess/UserId', {
  defaultValue: () => process.getuid?.(),
});
