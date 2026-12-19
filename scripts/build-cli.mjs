import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const projectRoot = resolve(import.meta.dirname, '..');
const distDir = join(projectRoot, 'dist');
const dashboardDir = join(distDir, 'dashboard');
const promptsDir = join(distDir, 'prompts');
const cliPromptsDir = join(distDir, 'cli', 'prompts');
const preservedRoot = join(projectRoot, '.tmp', `overdeck-dashboard-${process.pid}-${Date.now()}`);
const preservedDashboardDir = join(preservedRoot, 'dashboard');
const okfViewerDir = join(distDir, 'okf-viewer');
const preservedOkfViewerDir = join(preservedRoot, 'okf-viewer');
const cliBuildHeapFlag = '--max-old-space-size=12288';

const nodeOptionsForCliBuild = (nodeOptions = '') => (
  nodeOptions.includes('--max-old-space-size=')
    ? nodeOptions
    : `${nodeOptions} ${cliBuildHeapFlag}`.trim()
);

const moveDirSync = (src, dst) => {
  try {
    renameSync(src, dst);
  } catch (error) {
    if (error?.code !== 'EXDEV') {
      throw error;
    }

    cpSync(src, dst, { recursive: true });
    rmSync(src, { recursive: true, force: true });
  }
};

const restoreDashboard = () => {
  if (!existsSync(preservedDashboardDir)) {
    return;
  }

  mkdirSync(distDir, { recursive: true });
  if (existsSync(dashboardDir)) {
    rmSync(dashboardDir, { recursive: true, force: true });
  }
  moveDirSync(preservedDashboardDir, dashboardDir);
};

// PAN-6403: the wiki viewer page is built after the CLI, like the dashboard.
const restoreOkfViewer = () => {
  if (!existsSync(preservedOkfViewerDir)) {
    return;
  }

  mkdirSync(distDir, { recursive: true });
  if (existsSync(okfViewerDir)) {
    rmSync(okfViewerDir, { recursive: true, force: true });
  }
  moveDirSync(preservedOkfViewerDir, okfViewerDir);
};

const copyMatching = (srcDir, dstDir, predicate) => {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (!entry.isFile() || !predicate(entry.name)) continue;
    cpSync(join(srcDir, entry.name), join(dstDir, entry.name));
  }
};

const copyCavemanAssets = () => {
  const cavemanSrc = join(projectRoot, 'src', 'lib', 'caveman');
  const cavemanDst = join(distDir, 'cli', 'caveman');
  const cavemanCompressSrc = join(cavemanSrc, 'compress');
  const cavemanCompressDst = join(distDir, 'cli', 'caveman-compress');

  copyMatching(cavemanSrc, cavemanDst, (name) => name.endsWith('.js') || name === 'caveman-statusline.sh');

  const skillSrc = join(cavemanSrc, 'skills', 'caveman', 'SKILL.md');
  const skillDst = join(cavemanDst, 'skills', 'caveman', 'SKILL.md');
  mkdirSync(join(cavemanDst, 'skills', 'caveman'), { recursive: true });
  cpSync(skillSrc, skillDst);

  const reviewSkillSrc = join(cavemanSrc, 'skills', 'caveman-review', 'SKILL.md');
  const reviewSkillDst = join(cavemanDst, 'skills', 'caveman-review', 'SKILL.md');
  mkdirSync(join(cavemanDst, 'skills', 'caveman-review'), { recursive: true });
  cpSync(reviewSkillSrc, reviewSkillDst);

  copyMatching(cavemanCompressSrc, cavemanCompressDst, (name) => name.endsWith('.py'));

  // Mirror at dist/caveman and dist/caveman-compress for legacy resolution paths.
  const cavemanMirror = join(distDir, 'caveman');
  const cavemanCompressMirror = join(distDir, 'caveman-compress');
  if (existsSync(cavemanMirror)) rmSync(cavemanMirror, { recursive: true, force: true });
  if (existsSync(cavemanCompressMirror)) rmSync(cavemanCompressMirror, { recursive: true, force: true });
  cpSync(cavemanDst, cavemanMirror, { recursive: true });
  cpSync(cavemanCompressDst, cavemanCompressMirror, { recursive: true });
};

const copyCloisterPrompts = () => {
  const cloisterPromptsSrc = join(projectRoot, 'src', 'lib', 'cloister', 'prompts');
  copyMatching(cloisterPromptsSrc, promptsDir, (name) => name.endsWith('.md'));
  copyMatching(cloisterPromptsSrc, cliPromptsDir, (name) => name.endsWith('.md'));
};

const runNpmScript = (scriptName) => {
  const result = spawnSync('npm', ['run', scriptName], {
    cwd: projectRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    throw new Error(`[build-cli] ${scriptName} failed with exit code ${result.status ?? 'null'}`);
  }
};

// PAN-1989: ship the vendored pi/ohmypi extension bundles inside dist/ so
// packed installs (npm pack) include them — package.json's `files` array ships
// dist/ but NOT packages/. Runtime resolution (src/lib/paths.ts) looks for these
// copies first, falling back to the raw packages/ build in a dev checkout.
const copyExtensionBundles = () => {
  const extDstDir = join(distDir, 'extensions');
  mkdirSync(extDstDir, { recursive: true });
  const bundles = [
    ['ohmypi-extension/dist/index.js', 'ohmypi.js', 'build:ohmypi-extension'],
    ['pi-extension/dist/index.js', 'pi.js', 'build:pi-extension'],
    // PAN-6669: the timelapse player IIFE for the HTML export route.
    ['timelapse/dist/timelapse.global.js', 'timelapse.global.js', 'build:timelapse'],
  ];
  for (const [src, dst, buildScript] of bundles) {
    const srcPath = join(projectRoot, 'packages', src);
    if (!existsSync(srcPath)) {
      runNpmScript(buildScript);
    }
    if (!existsSync(srcPath)) {
      throw new Error(
        `[build-cli] extension bundle missing after ${buildScript}: ${srcPath}`,
      );
    }
    cpSync(srcPath, join(extDstDir, dst));
  }
};

// PAN-3336: pan reload's activation symlinks dist/node_modules into the live
// deployment generation so the activated bundle resolves its externals. tsdown's
// `clean: true` enumerates dist/ THROUGH that symlink, and intermediate-symlink
// path resolution lands the deletions on the generation's real files — the
// node_modules/.bun store and, through the nested workspace links, the
// generation's packages/* sources (the PAN-3264 outage). Unlink the symlink
// before the clean so a primary-repo build can never reach into a generation.
// A real dist/node_modules directory is never touched; the next activation
// recreates the symlink.
const unlinkDistNodeModulesSymlink = () => {
  const nm = join(distDir, 'node_modules');
  try {
    if (lstatSync(nm).isSymbolicLink()) {
      unlinkSync(nm);
      console.log('[build-cli] removed dist/node_modules deployment symlink before clean (PAN-3336)');
    }
  } catch { /* absent — nothing to unlink */ }
};

try {
  unlinkDistNodeModulesSymlink();
  if (existsSync(dashboardDir)) {
    mkdirSync(preservedRoot, { recursive: true });
    moveDirSync(dashboardDir, preservedDashboardDir);
  }
  if (existsSync(okfViewerDir)) {
    mkdirSync(preservedRoot, { recursive: true });
    try {
      moveDirSync(okfViewerDir, preservedOkfViewerDir);
    } catch (error) {
      // The dashboard is already aside: put it back before `finally` deletes preservedRoot.
      restoreDashboard();
      throw error;
    }
  }

  const build = spawnSync('tsdown', {
    cwd: projectRoot,
    env: { ...process.env, NODE_OPTIONS: nodeOptionsForCliBuild(process.env.NODE_OPTIONS) },
    stdio: 'inherit',
    shell: true,
  });
  if (build.status !== 0) {
    restoreDashboard();
    restoreOkfViewer();
    process.exit(build.status ?? 1);
  }

  restoreDashboard();
  restoreOkfViewer();

  copyCloisterPrompts();
  copyCavemanAssets();
  copyExtensionBundles();
} finally {
  rmSync(preservedRoot, { recursive: true, force: true });
}
