/**
 * Sprite machines (PAN-5838 WI-7, FR-2, FR-4, FR-5, FR-6, FR-8).
 *
 * `addSpriteMachine()` is the one door that starts a Fly Sprite as a linked
 * machine: the CLI and `POST /api/machines/sprites` call it. It refuses early
 * (remote disabled, no Sprites token source, a harness other than Claude Code
 * (D-8), a message without a project, the spend cap) before any Sprite exists.
 * Then it provisions the Sprite (`provisionSprite`), writes a provisional
 * record the moment the Sprite exists, links home → Sprite one way over the
 * Sprite URL (D-4), and patches the record with the link.
 *
 * Any failure deletes the Sprite, removes the link if one was made and deletes
 * the record before rethrowing. When the delete itself fails the record stays,
 * so the deacon's sweep deletes the Sprite later ("provisioning never linked it").
 *
 * `notifyLinksChanged` is a required argument for the same reason as in
 * `fly-machine-service.ts`: its notifier lives in `routes/machines.ts`, which
 * imports this module for the unlink hook.
 *
 * With `projectKey` it clones that project onto the Sprite through
 * `ensureFlyProject` and the Sprites exec adapter (it runs unchanged: the
 * Sprite has `/workspace` and `pan` on PATH); with `message` it then starts a
 * Claude Code conversation there through the link (`startFlyConversation`).
 *
 * `removeSpriteMachineForLink()` is the unlink hook: it deletes the Sprite
 * unless `keepServer` and always deletes the record (D-7: destroy, never park;
 * parking is #5911).
 */
import { randomUUID } from 'node:crypto';

import { type MachineLinkView, normalizeHarnessName } from '@overdeck/contracts';

import { linkFetch } from '../../../lib/anywhere/link-client.js';
import type { MachineLink } from '../../../lib/anywhere/link-store.js';
import { removeLink } from '../../../lib/anywhere/link-store.js';
import { ensureFlyProject } from '../../../lib/anywhere/fly/project.js';
import {
  countSpriteMachines,
  getSpriteMachineByLinkId,
  removeSpriteMachine,
  type SpriteMachineRecord,
  updateSpriteMachine,
  upsertSpriteMachine,
} from '../../../lib/anywhere/sprites/machine-store.js';
import {
  destroySprite,
  provisionSprite,
  type SpriteCreated,
  SpriteMachineError,
  type SpriteProvisionResult,
} from '../../../lib/anywhere/sprites/provision.js';
import { loadConfig, type RemoteConfig } from '../../../lib/config.js';
import { displayPath } from '../../../lib/projects/path-containment.js';
import { remoteEnabledHint, configYamlSetsRemoteEnabled } from '../../../lib/remote-enabled.js';
import { getGlobalConfigPath } from '../../../lib/config-yaml/load.js';
import { checkRemoteSpendCap } from '../../../lib/remote/remote-agents.js';
import { createSpritesApiClient, isSpritesAuthError } from '../../../lib/remote/sprites-api.js';
import { hasSpriteTokenSource, SPRITE_TOKEN_FIX, SpriteTokenError } from '../../../lib/remote/sprites-token.js';
import { type FlyConversation, startFlyConversation } from './fly-machine-service.js';
import { createMachineLink, MachineLinkError } from './machine-link-service.js';

export interface AddSpriteMachineInput {
  projectKey?: string;
  message?: string;
  harness?: string;
  model?: string;
  effort?: string;
}

export interface AddSpriteMachineResult {
  link: MachineLinkView;
  record: SpriteMachineRecord;
  conversation?: FlyConversation;
}

export interface SpriteRemoval {
  destroyed: boolean;
}

export interface SpriteMachineServiceDeps {
  loadConfig: () => Promise<{ remote?: RemoteConfig }>;
  hasSpriteToken: (remote: RemoteConfig | undefined) => boolean;
  /** The spend cap, counting `pending` adds that passed it but have no record yet. */
  checkCap: (config: { remote?: RemoteConfig }, pending: number) => { allowed: boolean; message?: string };
  /** `onCreated` runs as soon as the Sprite exists, before any step that can fail after it. */
  provision: (input: { projectKey?: string }, onCreated: (sprite: SpriteCreated) => Promise<void>) => Promise<SpriteProvisionResult>;
  destroy: (sprite: Pick<SpriteMachineRecord, 'spriteName' | 'org' | 'spriteId'>) => Promise<void>;
  createMachineLink: (input: Parameters<typeof createMachineLink>[0]) => Promise<{ link: MachineLink; view: MachineLinkView }>;
  removeLink: (id: string) => Promise<unknown>;
  getRecordByLinkId: (linkId: string) => Promise<SpriteMachineRecord | null>;
  upsertRecord: (record: SpriteMachineRecord) => Promise<unknown>;
  updateRecord: (id: string, patch: Partial<Omit<SpriteMachineRecord, 'id'>>) => Promise<SpriteMachineRecord | null>;
  removeRecord: (id: string) => Promise<unknown>;
  ensureProject: (sprite: Pick<SpriteMachineRecord, 'spriteName' | 'org'>, projectKey: string) => Promise<void>;
  linkFetch: (environmentId: string, path: string, init: { method: string; actor: 'operator'; body: unknown }) => Promise<{ status: number; json: unknown }>;
  /** Wake the link supervisor so it opens the new link now. */
  notifyLinksChanged: () => void;
  newId: () => string;
  now: () => string;
  log: (message: string) => void;
  /** PAN-4905: whether the global config.yaml sets `remote.enabled` (which nothing reads). */
  yamlSetsRemoteEnabled: () => Promise<boolean>;
}

const defaultDeps: Omit<SpriteMachineServiceDeps, 'notifyLinksChanged'> = {
  loadConfig,
  hasSpriteToken: (remote) => hasSpriteTokenSource(remote),
  checkCap: (config, pending) => checkRemoteSpendCap(config, { countSpriteMachines: () => countSpriteMachines() + pending }),
  provision: (input, onCreated) => provisionSprite(input, {}, { onCreated }),
  destroy: (sprite) => destroySprite(sprite.spriteName, { ref: { org: sprite.org, spriteId: sprite.spriteId } }),
  createMachineLink: (input) => createMachineLink(input),
  removeLink,
  getRecordByLinkId: getSpriteMachineByLinkId,
  upsertRecord: upsertSpriteMachine,
  updateRecord: updateSpriteMachine,
  removeRecord: removeSpriteMachine,
  ensureProject: async (sprite, projectKey) => {
    const api = await createSpritesApiClient((await loadConfig()).remote);
    await ensureFlyProject({ appName: sprite.org, machineId: sprite.spriteName }, projectKey, { api: api.execAdapter() });
  },
  linkFetch: (environmentId, path, init) => linkFetch(environmentId, path, init),
  newId: randomUUID,
  now: () => new Date().toISOString(),
  log: (message) => console.warn(`[sprite-machines] ${message}`),
  yamlSetsRemoteEnabled: () => configYamlSetsRemoteEnabled(),
};

/**
 * Adds that passed the spend cap and have no record yet; the check and the
 * increment run in one synchronous step (same rule as `fly-machine-service.ts`).
 */
let pendingProvisions = 0;

/** The early refusals: nothing is created when any of these fires. */
async function refuseEarly(input: AddSpriteMachineInput, deps: SpriteMachineServiceDeps): Promise<void> {
  const config = await deps.loadConfig();
  if (config.remote?.enabled !== true) {
    const yamlNote = (await deps.yamlSetsRemoteEnabled())
      ? ` ${displayPath(getGlobalConfigPath())} sets remote.enabled, but that file does not hold this setting.`
      : '';
    throw new SpriteMachineError('remote-disabled', `Sprites need remote turned on: ${remoteEnabledHint()}.${yamlNote}`);
  }
  if (!deps.hasSpriteToken(config.remote)) {
    throw new SpriteMachineError('no-sprite-token', `No Sprites token. ${SPRITE_TOKEN_FIX}`);
  }
  if (input.harness !== undefined && normalizeHarnessName(input.harness) !== 'claude-code') {
    throw new SpriteMachineError('harness-unsupported', `Sprites run Claude Code conversations only; ${input.harness} is not supported.`, { harness: input.harness });
  }
  if (input.message !== undefined && !input.projectKey) {
    throw new SpriteMachineError('bad-request', 'A message needs a project: pass projectKey (--project) with it.');
  }
  const cap = deps.checkCap(config, pendingProvisions);
  if (!cap.allowed) throw new SpriteMachineError('cap-reached', cap.message ?? 'The remote spend cap is reached.');
  pendingProvisions += 1;
}

export async function addSpriteMachine(
  input: AddSpriteMachineInput,
  overrides: Partial<SpriteMachineServiceDeps> & Pick<SpriteMachineServiceDeps, 'notifyLinksChanged'>,
): Promise<AddSpriteMachineResult> {
  const deps: SpriteMachineServiceDeps = { ...defaultDeps, ...overrides };
  await refuseEarly(input, deps);
  // The reserved cap slot is released once the record exists (it counts from then on) or on failure.
  let reserved = true;
  const release = (): void => {
    if (reserved) pendingProvisions -= 1;
    reserved = false;
  };
  try {
    return await provisionAndLink(input, deps, release);
  } finally {
    release();
  }
}

async function provisionAndLink(
  input: AddSpriteMachineInput,
  deps: SpriteMachineServiceDeps,
  release: () => void,
): Promise<AddSpriteMachineResult> {
  const recordId = deps.newId();
  let createdSprite: SpriteCreated | null = null;
  let sprite: SpriteProvisionResult;
  try {
    sprite = await deps.provision({ projectKey: input.projectKey }, async (created) => {
      createdSprite = created;
      await deps.upsertRecord({
        id: recordId,
        linkId: null,
        environmentId: null,
        spriteName: created.spriteName,
        spriteId: created.spriteId,
        org: created.org,
        url: created.url,
        label: `sprite-${created.spriteName.replace(/^overdeck-sprite-/, '')}`,
        projectKey: input.projectKey ?? null,
        createdAt: deps.now(),
      });
      release(); // the record counts toward the cap from here on
    });
  } catch (error) {
    // Provisioning already tried to delete its Sprite; this delete settles whether the record may go.
    if (createdSprite) await rollback(deps, createdSprite, recordId, null);
    throw error;
  }

  let linkId: string | null = null;
  try {
    let created: { link: MachineLink; view: MachineLinkView };
    try {
      created = await deps.createMachineLink({
        transport: { url: sprite.routeUrl, kind: 'public', pairingCode: sprite.pairingCode },
        bothWays: false,
        access: 'operator',
      });
    } catch (error) {
      if (error instanceof MachineLinkError && error.code === 'unreachable') {
        throw new SpriteMachineError('unreachable', `${error.message}. Home could not reach the Sprite at ${sprite.url}.`, { url: sprite.url });
      }
      throw error;
    }
    linkId = created.link.id;

    const record = await deps.updateRecord(recordId, { linkId, environmentId: created.link.environmentId });
    if (!record) throw new Error(`The Sprite record ${recordId} disappeared while linking`);
    deps.notifyLinksChanged();

    if (!input.projectKey) return { link: created.view, record };
    await deps.ensureProject({ spriteName: sprite.spriteName, org: sprite.org }, input.projectKey);
    if (input.message === undefined) return { link: created.view, record };
    const conversation = await startFlyConversation(created.link, {
      message: input.message,
      projectKey: input.projectKey,
      harness: 'claude-code',
      model: input.model,
      effort: input.effort,
    }, deps);
    return { link: created.view, record, conversation };
  } catch (error) {
    await rollback(deps, sprite, recordId, linkId);
    throw error;
  }
}

/**
 * Undo everything addSpriteMachine made. Each step logs its own failure and the
 * next still runs. The record is deleted only when the Sprite delete succeeded;
 * otherwise it stays so the sweep deletes the Sprite later.
 */
async function rollback(
  deps: SpriteMachineServiceDeps,
  sprite: Pick<SpriteMachineRecord, 'spriteName' | 'org' | 'spriteId'>,
  recordId: string,
  linkId: string | null,
): Promise<void> {
  const attempt = async (what: string, step: () => Promise<unknown>): Promise<boolean> =>
    step().then(() => true, (error: unknown) => {
      deps.log(`Rollback could not ${what}: ${(error as Error).message}`);
      return false;
    });
  const destroyed = await attempt(`delete Sprite ${sprite.spriteName}`, () => deps.destroy(sprite));
  if (linkId !== null) {
    await attempt(`remove link ${linkId}`, () => deps.removeLink(linkId));
    deps.notifyLinksChanged();
  }
  if (destroyed) await attempt(`delete record ${recordId}`, () => deps.removeRecord(recordId));
  else deps.log(`Kept the record of Sprite ${sprite.spriteName} so the sweep deletes it later`);
}

/**
 * The unlink hook: null when the link is not a Sprite. Unless `keepServer`,
 * deletes the Sprite (a 404 counts as gone); a failed delete throws and leaves
 * the record so the unlink can be retried.
 */
export async function removeSpriteMachineForLink(
  link: Pick<MachineLink, 'id'>,
  options: { keepServer: boolean },
  overrides: Partial<SpriteMachineServiceDeps> = {},
): Promise<SpriteRemoval | null> {
  const deps = { ...defaultDeps, ...overrides };
  const record = await deps.getRecordByLinkId(link.id);
  if (!record) return null;
  if (!options.keepServer) {
    try {
      await deps.destroy(record);
    } catch (error) {
      if (isSpritesAuthError(error)) {
        throw new SpriteMachineError('sprite-token-rejected', `Could not delete Sprite ${record.spriteName}: the Sprites API rejected the token (${error.statusCode}).`, { spriteName: record.spriteName });
      }
      if (error instanceof SpriteMachineError) throw error;
      if (error instanceof SpriteTokenError) throw new SpriteMachineError(error.code, `Could not delete Sprite ${record.spriteName}: ${error.message}`, { spriteName: record.spriteName });
      throw new SpriteMachineError('unreachable', `Could not delete Sprite ${record.spriteName}: ${(error as Error).message}`, { spriteName: record.spriteName });
    }
  }
  await deps.removeRecord(record.id);
  return { destroyed: !options.keepServer };
}

/** Test seam: no production caller; tests use it to clear cap reservations left by a test. */
export function _resetSpriteMachineServiceForTests(): void {
  pendingProvisions = 0;
}
