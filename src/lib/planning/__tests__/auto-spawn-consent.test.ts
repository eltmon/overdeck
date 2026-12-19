import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  autoSpawnOnFinalizeFlagPath,
  claimAutoSpawnConsentForWorkStart,
  completeAutoSpawnConsentClaim,
  readAutoSpawnConsentForRetry,
  readAutoSpawnConsentHostOverride,
  readAutoSpawnConsentWorkModel,
  readAutoSpawnConsentWorkspaceLocation,
  readAutoSpawnOnFinalizeFlagAsync,
  withAutoSpawnConsentClaim,
  writeAutoSpawnOnFinalizeFlag,
} from '../auto-spawn-consent.js';

describe('auto-spawn consent claims', () => {
  let home: string;
  let previousHome: string | undefined;
  const issueId = 'PAN-3111';

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'auto-spawn-consent-'));
    previousHome = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = home;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('persists the spent state before returning an accepted launch', async () => {
    await writeAutoSpawnOnFinalizeFlag(issueId, true);
    const operation = vi.fn(async () => 'running');

    await expect(withAutoSpawnConsentClaim(issueId, operation)).resolves.toBe('running');

    expect(operation).toHaveBeenCalledOnce();
    await expect(readAutoSpawnOnFinalizeFlagAsync(issueId)).resolves.toBe(false);
  });

  it('releases the claim when launch fails', async () => {
    await writeAutoSpawnOnFinalizeFlag(issueId, true);

    await expect(withAutoSpawnConsentClaim(issueId, async () => {
      throw new Error('tmux start failed');
    })).rejects.toThrow('tmux start failed');

    await expect(readAutoSpawnOnFinalizeFlagAsync(issueId)).resolves.toBe(true);
  });

  it('keeps the host override through a claim release, so a deferred retry still sees it', async () => {
    await writeAutoSpawnOnFinalizeFlag(issueId, true, { hostOverride: true });

    await expect(withAutoSpawnConsentClaim(issueId, async () => {
      throw new Error('stack gate refused');
    })).rejects.toThrow('stack gate refused');

    await expect(readAutoSpawnConsentHostOverride(issueId)).resolves.toBe(true);
  });

  it('allows only one launch to own a granted consent generation', async () => {
    await writeAutoSpawnOnFinalizeFlag(issueId, true);
    let firstEntered!: () => void;
    const entered = new Promise<void>((resolve) => { firstEntered = resolve; });
    let failFirst!: () => void;
    const mayFail = new Promise<void>((resolve) => { failFirst = resolve; });
    const firstOperation = vi.fn(async () => {
      firstEntered();
      await mayFail;
      throw new Error('pre-session setup failed');
    });
    const secondOperation = vi.fn(async () => 'running');

    const firstLaunch = withAutoSpawnConsentClaim(issueId, firstOperation);
    await entered;
    await expect(withAutoSpawnConsentClaim(issueId, secondOperation)).rejects.toThrow(
      'current generation is claimed',
    );
    expect(secondOperation).not.toHaveBeenCalled();

    failFirst();
    await expect(firstLaunch).rejects.toThrow('pre-session setup failed');
    expect(firstOperation).toHaveBeenCalledOnce();
    await expect(readAutoSpawnOnFinalizeFlagAsync(issueId)).resolves.toBe(true);
  });

  it('keeps consent spent when setup fails after session acceptance', async () => {
    await writeAutoSpawnOnFinalizeFlag(issueId, true);

    await expect(withAutoSpawnConsentClaim(issueId, async (accept) => {
      await accept();
      throw new Error('runtime state persistence failed');
    })).rejects.toThrow('runtime state persistence failed');

    await expect(readAutoSpawnOnFinalizeFlagAsync(issueId)).resolves.toBe(false);
  });

  it('does not let an old completion consume a newer planning generation', async () => {
    await writeAutoSpawnOnFinalizeFlag(issueId, true);
    let finishLaunch!: () => void;
    const launchMayFinish = new Promise<void>((resolve) => { finishLaunch = resolve; });
    let claimAcquired!: () => void;
    const claimed = new Promise<void>((resolve) => { claimAcquired = resolve; });

    const launch = withAutoSpawnConsentClaim(issueId, async () => {
      claimAcquired();
      await launchMayFinish;
      return 'running';
    });
    await claimed;

    await writeAutoSpawnOnFinalizeFlag(issueId, true);
    finishLaunch();
    await expect(launch).resolves.toBe('running');

    await expect(readAutoSpawnOnFinalizeFlagAsync(issueId)).resolves.toBe(true);
  });

  it('aborts before launch when existing consent state is unreadable', async () => {
    await writeAutoSpawnOnFinalizeFlag(issueId, true);
    writeFileSync(autoSpawnOnFinalizeFlagPath(issueId), '{invalid-json');
    const operation = vi.fn(async () => 'running');

    await expect(withAutoSpawnConsentClaim(issueId, operation)).rejects.toThrow();

    expect(operation).not.toHaveBeenCalled();
  });

  it('aborts before launch when the consent claim cannot be persisted', async () => {
    const blockedHome = join(home, 'not-a-directory');
    writeFileSync(blockedHome, 'blocked');
    process.env.OVERDECK_HOME = blockedHome;
    const operation = vi.fn(async () => 'running');

    await expect(withAutoSpawnConsentClaim(issueId, operation)).rejects.toThrow();

    expect(operation).not.toHaveBeenCalled();
  });

  it('returns the stored work model while consent is not spent', async () => {
    await writeAutoSpawnOnFinalizeFlag(issueId, true, { workModel: 'k3' });

    await expect(readAutoSpawnConsentWorkModel(issueId)).resolves.toBe('k3');
  });

  it('a new-cycle write self-heals an unreadable consent file instead of throwing', async () => {
    await writeAutoSpawnOnFinalizeFlag(issueId, true);
    writeFileSync(autoSpawnOnFinalizeFlagPath(issueId), '');

    await expect(
      writeAutoSpawnOnFinalizeFlag(issueId, true, { workModel: 'k3' }),
    ).resolves.toBeUndefined();
    await expect(readAutoSpawnConsentWorkModel(issueId)).resolves.toBe('k3');
  });

  it('self-heals an unreadable consent file even with no workModel option (resolveAutoSpawnOnFinalize path)', async () => {
    await writeAutoSpawnOnFinalizeFlag(issueId, true);
    writeFileSync(autoSpawnOnFinalizeFlagPath(issueId), '{invalid-json');

    await expect(writeAutoSpawnOnFinalizeFlag(issueId, true)).resolves.toBeUndefined();
    await expect(readAutoSpawnOnFinalizeFlagAsync(issueId)).resolves.toBe(true);
    await expect(readAutoSpawnConsentWorkModel(issueId)).resolves.toBeUndefined();
  });

  it('preserves the work model across a new generation, and clears it on request', async () => {
    await writeAutoSpawnOnFinalizeFlag(issueId, true, { workModel: 'k3' });

    await writeAutoSpawnOnFinalizeFlag(issueId, true);
    await expect(readAutoSpawnConsentWorkModel(issueId)).resolves.toBe('k3');

    await writeAutoSpawnOnFinalizeFlag(issueId, true, { workModel: null });
    await expect(readAutoSpawnConsentWorkModel(issueId)).resolves.toBeUndefined();
  });

  it('stops returning the work model once the claim is spent', async () => {
    await writeAutoSpawnOnFinalizeFlag(issueId, true, { workModel: 'k3' });
    const claim = await claimAutoSpawnConsentForWorkStart(issueId);
    if (!claim) throw new Error('expected a claim');

    await completeAutoSpawnConsentClaim(claim);

    await expect(readAutoSpawnConsentWorkModel(issueId)).resolves.toBeUndefined();
  });

  it('passes the granted work model on the claim into the operation', async () => {
    await writeAutoSpawnOnFinalizeFlag(issueId, true, { workModel: 'k3' });
    const operation = vi.fn(async (_accept, claim) => claim.workModel);

    await expect(withAutoSpawnConsentClaim(issueId, operation)).resolves.toBe('k3');
  });

  it('claims successfully with an undefined work model for a v2 record with none, and for a legacy record', async () => {
    await writeAutoSpawnOnFinalizeFlag(issueId, true);
    const v2Claim = await claimAutoSpawnConsentForWorkStart(issueId);
    expect(v2Claim?.workModel).toBeUndefined();
    if (v2Claim) await completeAutoSpawnConsentClaim(v2Claim);

    writeFileSync(autoSpawnOnFinalizeFlagPath(issueId), JSON.stringify({ autoSpawnOnFinalize: true }));
    const legacyClaim = await claimAutoSpawnConsentForWorkStart(issueId);
    expect(legacyClaim?.workModel).toBeUndefined();
  });
  // PAN-4683: the planning request's location travels to the post-planning start.
  describe('workspaceLocation', () => {
    it('returns the stored location', async () => {
      await writeAutoSpawnOnFinalizeFlag(issueId, true, { workspaceLocation: 'remote' });

      await expect(readAutoSpawnConsentWorkspaceLocation(issueId)).resolves.toBe('remote');
    });

    it('preserves the location across a new generation, and clears it on request', async () => {
      await writeAutoSpawnOnFinalizeFlag(issueId, true, { workModel: 'k3', workspaceLocation: 'remote' });

      await writeAutoSpawnOnFinalizeFlag(issueId, true);
      await expect(readAutoSpawnConsentWorkspaceLocation(issueId)).resolves.toBe('remote');
      await expect(readAutoSpawnConsentWorkModel(issueId)).resolves.toBe('k3');

      await writeAutoSpawnOnFinalizeFlag(issueId, true, { workspaceLocation: null });
      await expect(readAutoSpawnConsentWorkspaceLocation(issueId)).resolves.toBeUndefined();
      await expect(readAutoSpawnConsentWorkModel(issueId)).resolves.toBe('k3');
    });

    it('stops returning the location once the claim is spent', async () => {
      await writeAutoSpawnOnFinalizeFlag(issueId, true, { workspaceLocation: 'remote' });
      const claim = await claimAutoSpawnConsentForWorkStart(issueId);
      if (!claim) throw new Error('expected a claim');
      await expect(readAutoSpawnConsentWorkspaceLocation(issueId)).resolves.toBe('remote');

      await completeAutoSpawnConsentClaim(claim);

      await expect(readAutoSpawnConsentWorkspaceLocation(issueId)).resolves.toBeUndefined();
    });

    it('ignores a stored location that is not local or remote', async () => {
      await writeAutoSpawnOnFinalizeFlag(issueId, true);
      writeFileSync(autoSpawnOnFinalizeFlagPath(issueId), JSON.stringify({
        version: 2,
        generation: 'g1',
        status: 'granted',
        workspaceLocation: 'moon',
        updatedAt: new Date().toISOString(),
      }));

      await expect(readAutoSpawnConsentWorkspaceLocation(issueId)).resolves.toBeUndefined();
    });
  });

  describe('hostOverride (PAN-5498)', () => {
    it('returns the recorded override', async () => {
      await writeAutoSpawnOnFinalizeFlag(issueId, true, { hostOverride: true });

      await expect(readAutoSpawnConsentHostOverride(issueId)).resolves.toBe(true);
    });

    it('preserves the override across a rewrite with no options (resolveAutoSpawnOnFinalize path)', async () => {
      await writeAutoSpawnOnFinalizeFlag(issueId, true, { workModel: 'k3', workspaceLocation: 'local', hostOverride: true });

      await writeAutoSpawnOnFinalizeFlag(issueId, true);

      await expect(readAutoSpawnConsentHostOverride(issueId)).resolves.toBe(true);
    });

    it('clears the override when a new planning cycle runs without --host', async () => {
      await writeAutoSpawnOnFinalizeFlag(issueId, true, { hostOverride: true });

      await writeAutoSpawnOnFinalizeFlag(issueId, true, { workModel: null, workspaceLocation: 'local', hostOverride: null });

      await expect(readAutoSpawnConsentHostOverride(issueId)).resolves.toBe(false);
    });

    it('stops returning the override once the claim is spent', async () => {
      await writeAutoSpawnOnFinalizeFlag(issueId, true, { hostOverride: true });
      const claim = await claimAutoSpawnConsentForWorkStart(issueId);
      if (!claim) throw new Error('expected a claim');
      await expect(readAutoSpawnConsentHostOverride(issueId)).resolves.toBe(true);

      await completeAutoSpawnConsentClaim(claim);

      await expect(readAutoSpawnConsentHostOverride(issueId)).resolves.toBe(false);
    });

    it('does not carry a spent override into a new generation written without options', async () => {
      await writeAutoSpawnOnFinalizeFlag(issueId, true, { hostOverride: true });
      const claim = await claimAutoSpawnConsentForWorkStart(issueId);
      if (!claim) throw new Error('expected a claim');
      await completeAutoSpawnConsentClaim(claim);

      await writeAutoSpawnOnFinalizeFlag(issueId, true);

      await expect(readAutoSpawnOnFinalizeFlagAsync(issueId)).resolves.toBe(true);
      await expect(readAutoSpawnConsentHostOverride(issueId)).resolves.toBe(false);
    });

    it('ignores a stored override that is not the boolean true', async () => {
      await writeAutoSpawnOnFinalizeFlag(issueId, true);
      writeFileSync(autoSpawnOnFinalizeFlagPath(issueId), JSON.stringify({
        version: 2,
        generation: 'g1',
        status: 'granted',
        hostOverride: 'yes',
        updatedAt: new Date().toISOString(),
      }));

      await expect(readAutoSpawnConsentHostOverride(issueId)).resolves.toBe(false);
    });
  });

  // PAN-5529: what a deferred hand-off retry reads, and the claimed generation's override.
  describe('retry reads and claim ownership', () => {
    function claimedRecord(): Record<string, unknown> {
      return JSON.parse(readFileSync(autoSpawnOnFinalizeFlagPath(issueId), 'utf8')) as Record<string, unknown>;
    }

    it('reads a missing or spent record as gone, and a granted one as granted', async () => {
      await expect(readAutoSpawnConsentForRetry(issueId)).resolves.toBe('gone');
      await writeAutoSpawnOnFinalizeFlag(issueId, true);
      await expect(readAutoSpawnConsentForRetry(issueId)).resolves.toBe('granted');
      await writeAutoSpawnOnFinalizeFlag(issueId, false);
      await expect(readAutoSpawnConsentForRetry(issueId)).resolves.toBe('gone');
    });

    it('throws on an unreadable record instead of reading it as revoked', async () => {
      await writeAutoSpawnOnFinalizeFlag(issueId, true);
      writeFileSync(autoSpawnOnFinalizeFlagPath(issueId), '{not json');

      await expect(readAutoSpawnConsentForRetry(issueId)).rejects.toThrow();
    });

    it('records the claiming process and reads a claim it still holds as in flight', async () => {
      await writeAutoSpawnOnFinalizeFlag(issueId, true);
      await claimAutoSpawnConsentForWorkStart(issueId);

      expect(claimedRecord()).toMatchObject({ status: 'claimed', claimPid: process.pid });
      await expect(readAutoSpawnConsentForRetry(issueId)).resolves.toBe('in-flight');
    });

    it('returns an orphaned claim to granted once its process is gone', async () => {
      await writeAutoSpawnOnFinalizeFlag(issueId, true);
      await claimAutoSpawnConsentForWorkStart(issueId);

      await expect(readAutoSpawnConsentForRetry(issueId, () => false)).resolves.toBe('granted');

      expect(claimedRecord()).toMatchObject({ status: 'granted' });
      expect(claimedRecord()).not.toHaveProperty('claimPid');
      await expect(claimAutoSpawnConsentForWorkStart(issueId)).resolves.not.toBeNull();
    });

    it('keeps a claim with no recorded process as in flight, since nothing proves it dead', async () => {
      await writeAutoSpawnOnFinalizeFlag(issueId, true);
      writeFileSync(autoSpawnOnFinalizeFlagPath(issueId), JSON.stringify({
        version: 2, generation: 'g1', status: 'claimed', claimId: 'c1', updatedAt: new Date().toISOString(),
      }));

      await expect(readAutoSpawnConsentForRetry(issueId, () => false)).resolves.toBe('in-flight');
    });

    it('returns the claimed generation\'s host override, not one from an earlier generation', async () => {
      await writeAutoSpawnOnFinalizeFlag(issueId, true, { hostOverride: true });
      await expect(readAutoSpawnConsentHostOverride(issueId)).resolves.toBe(true);
      // A new planning cycle without --host lands between the route's read and the child's claim.
      await writeAutoSpawnOnFinalizeFlag(issueId, true, { hostOverride: false });

      const claim = await claimAutoSpawnConsentForWorkStart(issueId);

      expect(claim?.hostOverride).toBeUndefined();
    });

    it('returns the host override on a claim of the generation that granted it', async () => {
      await writeAutoSpawnOnFinalizeFlag(issueId, true, { hostOverride: true });

      await expect(claimAutoSpawnConsentForWorkStart(issueId)).resolves.toMatchObject({ hostOverride: true });
    });
  });
});
