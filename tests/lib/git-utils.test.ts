import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, existsSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { exec } from 'child_process';
import { promisify } from 'util';
import { cleanupStaleLocks } from '../../src/lib/git-utils';

const execAsync = promisify(exec);

describe('git-utils', () => {
  let testRepoPath: string;

  beforeEach(async () => {
    // Create a temporary git repository for testing
    testRepoPath = join(tmpdir(), `overdeck-git-utils-test-${Date.now()}`);
    mkdirSync(testRepoPath, { recursive: true });

    // Initialize a git repo
    await execAsync('git init', { cwd: testRepoPath });
    await execAsync('git config user.email "test@example.com"', { cwd: testRepoPath });
    await execAsync('git config user.name "Test User"', { cwd: testRepoPath });

    // Create an initial commit
    writeFileSync(join(testRepoPath, 'README.md'), '# Test Repo\n');
    await execAsync('git add .', { cwd: testRepoPath });
    await execAsync('git commit -m "Initial commit"', { cwd: testRepoPath });

    // Wait a bit to ensure git processes finish
    await new Promise(resolve => setTimeout(resolve, 100));
  });

  afterEach(() => {
    // Clean up test repo
    if (existsSync(testRepoPath)) {
      rmSync(testRepoPath, { recursive: true, force: true });
    }
  });

  describe('cleanupStaleLocks', () => {
    it('should detect and remove stale index.lock', async () => {
      // Create a fake stale lock file
      const lockFile = join(testRepoPath, '.git', 'index.lock');
      writeFileSync(lockFile, '');

      // Verify lock exists
      expect(existsSync(lockFile)).toBe(true);

      // Run cleanup
      const result = await cleanupStaleLocks(testRepoPath);

      // Debug output
      console.log('Cleanup result:', JSON.stringify(result, null, 2));

      // Should find and remove the lock
      expect(result.found).toContain(lockFile);
      expect(result.removed).toContain(lockFile);
      expect(result.errors).toHaveLength(0);

      // Lock should be gone
      expect(existsSync(lockFile)).toBe(false);
    });

    it('should return empty arrays when no locks exist', async () => {
      const result = await cleanupStaleLocks(testRepoPath);

      expect(result.found).toHaveLength(0);
      expect(result.removed).toHaveLength(0);
      expect(result.errors).toHaveLength(0);
    });

    it('should detect multiple lock files', async () => {
      // Create multiple lock files
      const indexLock = join(testRepoPath, '.git', 'index.lock');
      const refLock = join(testRepoPath, '.git', 'refs', 'heads', 'main.lock');

      writeFileSync(indexLock, '');

      // Ensure refs/heads directory exists
      const refsHeadsDir = join(testRepoPath, '.git', 'refs', 'heads');
      if (!existsSync(refsHeadsDir)) {
        mkdirSync(refsHeadsDir, { recursive: true });
      }
      writeFileSync(refLock, '');

      const result = await cleanupStaleLocks(testRepoPath);

      expect(result.found.length).toBeGreaterThanOrEqual(2);
      expect(result.removed.length).toBeGreaterThanOrEqual(2);
      expect(existsSync(indexLock)).toBe(false);
      expect(existsSync(refLock)).toBe(false);
    });

    it('looks for locks only in the given git dir, never through the workspace .git (PAN-6702)', async () => {
      // The workspace's `.git` names a decoy git dir holding a lock that is not the repository's.
      const decoy = join(testRepoPath, 'decoy-git');
      mkdirSync(join(decoy, 'refs'), { recursive: true });
      writeFileSync(join(decoy, 'index.lock'), '');
      const workspace = join(testRepoPath, 'workspace');
      mkdirSync(workspace);
      writeFileSync(join(workspace, '.git'), `gitdir: ${decoy}\n`);
      const indexLock = join(testRepoPath, '.git', 'index.lock');
      writeFileSync(indexLock, '');

      const result = await cleanupStaleLocks(workspace, { gitDir: join(testRepoPath, '.git') });

      expect(result.removed).toEqual([indexLock]);
      expect(existsSync(join(decoy, 'index.lock'))).toBe(true);
    });

    it('skips a linked worktree\'s own git dir, as it always has', async () => {
      const worktree = join(testRepoPath, 'wt');
      await execAsync(`git worktree add -q -b wt "${worktree}"`, { cwd: testRepoPath });
      const adminDir = join(testRepoPath, '.git', 'worktrees', 'wt');
      writeFileSync(join(adminDir, 'index.lock'), '');

      const result = await cleanupStaleLocks(worktree, { gitDir: adminDir });

      expect(result.found).toEqual([]);
      expect(existsSync(join(adminDir, 'index.lock'))).toBe(true);
    });
  });
});
