import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { tmpdir } from 'os';
import { join } from 'path';
import { generateLauncherScript, type LauncherConfig  } from '../launcher-generator.js';
import { EFFORT_LEVELS } from '@overdeck/contracts';
import { resolveEffort } from '../agents/resolve-effort.js';
import { CHROME_HELPER_ARGS, chromeHelperMarker } from '../agents/worker/chrome-marker.js';
import { packageRoot } from '../paths.js';
import { panCliShimLauncherLines } from '../pan-cli-shim.js';

// Pin OVERDECK_HOME to an empty temp dir so the COLORFGBG export (derived
// from ~/.overdeck/ui-theme.json) deterministically uses the dark default
// regardless of the developer machine's synced dashboard theme. It is the
// `.overdeck` of a temp HOME: another home adds lines of its own (PAN-7850).
let tempUserHome: string;
let tempHome: string;

beforeEach(() => {
  tempUserHome = mkdtempSync(join(tmpdir(), 'pan-launcher-test-'));
  tempHome = join(tempUserHome, '.overdeck');
  mkdirSync(tempHome);
  vi.stubEnv('HOME', tempUserHome);
  vi.stubEnv('OVERDECK_HOME', tempHome);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tempUserHome, { recursive: true, force: true });
});

const DEFAULT_CONFIG: LauncherConfig = {
  role: 'work',
  workingDir: '/workspace/project',
};

// PAN-2630: the pan-cli-shim block embeds the running node's execPath and
// packageRoot, both machine-specific, so snapshots normalize them too.
function normalize(script: string): string {
  return script
    .replaceAll(tempHome, '<OVERDECK_HOME>')
    .replaceAll(process.execPath, '<NODE>')
    .replaceAll(packageRoot, '<PACKAGE_ROOT>');
}

// PAN-2630: this dev checkout has a real dist/cli/index.js, so the launcher's
// pan-cli-shim block really writes a working `pan`/`overdeck` into
// <OVERDECK_HOME>/cli-bin and prepends it to PATH — shadowing a fixture `pan`
// a test placed earlier on PATH. Pre-creating that directory read-only makes
// the shim's write fail (its `cat >` redirection errors), so the block no-ops
// per its own failure handling and leaves PATH, and the fixture, untouched.
function blockPanCliShim(): void {
  const dir = join(tempHome, 'cli-bin');
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o555);
}

function materializeGitGuard(): { script: string; wrapperPath: string; worktree: string; outside: string } {
  const realGitDir = join(tempHome, 'real-git');
  const realGitPath = join(realGitDir, 'git');
  const launcherPath = join(tempHome, 'launcher.sh');
  // PAN-3189: the guard scopes to the agent's worktree, so both it and an
  // unrelated directory (standing in for a fixture's temp repo) must exist.
  const worktree = join(tempHome, 'workspace');
  const outside = join(tempHome, 'elsewhere');
  mkdirSync(realGitDir, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(realGitPath, '#!/bin/sh\nexit 23\n');
  chmodSync(realGitPath, 0o755);

  const script = generateLauncherScript({
    ...DEFAULT_CONFIG,
    workingDir: worktree,
    changeDir: false,
    overdeckEnv: { agentId: 'agent-pan-806', issueId: 'PAN-806', sessionType: 'work' },
    baseCommand: 'true',
  });
  writeFileSync(launcherPath, script);

  const launcherResult = spawnSync('bash', [launcherPath], {
    encoding: 'utf-8',
    env: { ...process.env, PATH: `${realGitDir}:${process.env.PATH ?? ''}` },
  });
  if (launcherResult.status !== 0) {
    throw new Error(`Launcher failed: ${launcherResult.stderr}`);
  }

  return {
    script,
    wrapperPath: join(tempHome, 'agents', 'agent-pan-806', 'git-guard', 'git'),
    worktree,
    outside,
  };
}

describe('generateLauncherScript', () => {
  it('exports the spawning process home for non-remote launchers', () => {
    const script = generateLauncherScript(DEFAULT_CONFIG);
    expect(script).toContain(`export OVERDECK_HOME='${tempHome}'`);
  });

  it('omits the spawning process home from remote launchers', () => {
    const script = generateLauncherScript({ ...DEFAULT_CONFIG, spawnMode: 'remote' });
    expect(script).not.toContain('export OVERDECK_HOME=');
  });

  it.each([undefined, 'remote'] as const)('gives every launch its own id, spawn mode %s (PAN-7478)', (spawnMode) => {
    const script = generateLauncherScript({ ...DEFAULT_CONFIG, ...(spawnMode ? { spawnMode } : {}) });
    expect(script.match(/^export OVERDECK_LAUNCH_ID=.*$/gm)).toEqual(['export OVERDECK_LAUNCH_ID="$$-$RANDOM"']);
  });

  it('reflects a changed process home in non-remote launchers', () => {
    const alternateHome = join(tempHome, 'alternate home');
    process.env.OVERDECK_HOME = alternateHome;
    const script = generateLauncherScript(DEFAULT_CONFIG);
    expect(script).toContain(`export OVERDECK_HOME='${alternateHome}'`);
  });

  it('omits CLAUDE_CODE_TMPDIR from remote launchers (PAN-4998)', () => {
    const script = generateLauncherScript({ ...DEFAULT_CONFIG, spawnMode: 'remote' });
    expect(script).not.toContain('CLAUDE_CODE_TMPDIR');
  });

  it('exports CLAUDE_CODE_TMPDIR for a non-remote codex launcher (PAN-4998)', () => {
    const script = generateLauncherScript({ ...DEFAULT_CONFIG, harness: 'codex' });
    expect(script).toContain(`export CLAUDE_CODE_TMPDIR='${tempHome}/tmp'`);
  });

  it('work agent spawn (basic)', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      baseCommand: 'claude --dangerously-skip-permissions --permission-mode bypassPermissions --model claude-sonnet-4-6',
    });
    expect(normalize(script)).toMatchInlineSnapshot(`
      "#!/bin/bash
      export PATH='<OVERDECK_HOME>/tools/bin':"$PATH"
      export OVERDECK_HOST_TMUX="$TMUX" OVERDECK_HOST_TMUX_PANE="$TMUX_PANE"
      export OVERDECK_LAUNCH_ID="$$-$RANDOM"
      unset TMUX TMUX_PANE STY
      export OVERDECK_HOME='<OVERDECK_HOME>'
      mkdir -p '<OVERDECK_HOME>/tmp' && chmod 700 '<OVERDECK_HOME>/tmp' && export CLAUDE_CODE_TMPDIR='<OVERDECK_HOME>/tmp'
      command -v mkcert >/dev/null 2>&1 && export NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"
      export SKIP_DOCS_INDEX=1
      if [ -f '<PACKAGE_ROOT>/dist/cli/index.js' ] && mkdir -p '<OVERDECK_HOME>/cli-bin' 2>/dev/null \\
        && cat > '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ <<'OVERDECK_PAN_SHIM'
      #!/bin/sh
      exec '<NODE>' '<PACKAGE_ROOT>/dist/cli/index.js' "$@"
      OVERDECK_PAN_SHIM
      then
        if chmod 0755 '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ && cp -p '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ \\
          && mv -f '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck && mv -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/pan; then
          export PATH='<OVERDECK_HOME>/cli-bin':"$PATH"
        fi
        rm -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ 2>/dev/null
      fi
      if ! PAN_SKILL_SETTINGS="$(pan skills launch-settings --harness claude-code --cwd '/workspace/project' --role work)"; then echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS=''; fi
      case "$PAN_SKILL_SETTINGS" in ''|'{'*'}') ;; *) echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS='' ;; esac
      cd -- '/workspace/project'
      export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1
      set -m
      claude --dangerously-skip-permissions --permission-mode bypassPermissions --model claude-sonnet-4-6 --no-chrome \${PAN_SKILL_SETTINGS:+--settings "$PAN_SKILL_SETTINGS"}
      exit $?
      "
    `);
  });

  it('work agent with provider and caveman exports', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      providerExports: 'export ANTHROPIC_BASE_URL="http://proxy"\nexport ANTHROPIC_AUTH_TOKEN="tok"',
      cavemanExports: 'export CAVEMAN_DEFAULT_MODE="active"\n',
      baseCommand: 'claude --dangerously-skip-permissions --permission-mode bypassPermissions --model gpt-5.4',
    });
    expect(normalize(script)).toMatchInlineSnapshot(`
      "#!/bin/bash
      export PATH='<OVERDECK_HOME>/tools/bin':"$PATH"
      export OVERDECK_HOST_TMUX="$TMUX" OVERDECK_HOST_TMUX_PANE="$TMUX_PANE"
      export OVERDECK_LAUNCH_ID="$$-$RANDOM"
      unset TMUX TMUX_PANE STY
      export OVERDECK_HOME='<OVERDECK_HOME>'
      mkdir -p '<OVERDECK_HOME>/tmp' && chmod 700 '<OVERDECK_HOME>/tmp' && export CLAUDE_CODE_TMPDIR='<OVERDECK_HOME>/tmp'
      command -v mkcert >/dev/null 2>&1 && export NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"
      export SKIP_DOCS_INDEX=1
      if [ -f '<PACKAGE_ROOT>/dist/cli/index.js' ] && mkdir -p '<OVERDECK_HOME>/cli-bin' 2>/dev/null \\
        && cat > '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ <<'OVERDECK_PAN_SHIM'
      #!/bin/sh
      exec '<NODE>' '<PACKAGE_ROOT>/dist/cli/index.js' "$@"
      OVERDECK_PAN_SHIM
      then
        if chmod 0755 '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ && cp -p '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ \\
          && mv -f '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck && mv -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/pan; then
          export PATH='<OVERDECK_HOME>/cli-bin':"$PATH"
        fi
        rm -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ 2>/dev/null
      fi
      if ! PAN_SKILL_SETTINGS="$(pan skills launch-settings --harness claude-code --cwd '/workspace/project' --role work)"; then echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS=''; fi
      case "$PAN_SKILL_SETTINGS" in ''|'{'*'}') ;; *) echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS='' ;; esac
      cd -- '/workspace/project'
      export ANTHROPIC_BASE_URL="http://proxy"
      export ANTHROPIC_AUTH_TOKEN="tok"
      export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1
      export CAVEMAN_DEFAULT_MODE="active"
      set -m
      claude --dangerously-skip-permissions --permission-mode bypassPermissions --model gpt-5.4 --no-chrome \${PAN_SKILL_SETTINGS:+--settings "$PAN_SKILL_SETTINGS"}
      exit $?
      "
    `);
  });

  it('work agent resume (PAN-982: permissions via --agent frontmatter)', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      spawnMode: 'resume',
      providerExports: 'export ANTHROPIC_BASE_URL="http://proxy"',
      baseCommand: 'claude --agent pan-work-agent',
      resumeSessionId: 'sess-123',
      model: 'gpt-5.4',
    });
    expect(normalize(script)).toMatchInlineSnapshot(`
      "#!/bin/bash
      export PATH='<OVERDECK_HOME>/tools/bin':"$PATH"
      export OVERDECK_HOST_TMUX="$TMUX" OVERDECK_HOST_TMUX_PANE="$TMUX_PANE"
      export OVERDECK_LAUNCH_ID="$$-$RANDOM"
      unset TMUX TMUX_PANE STY
      export OVERDECK_HOME='<OVERDECK_HOME>'
      mkdir -p '<OVERDECK_HOME>/tmp' && chmod 700 '<OVERDECK_HOME>/tmp' && export CLAUDE_CODE_TMPDIR='<OVERDECK_HOME>/tmp'
      command -v mkcert >/dev/null 2>&1 && export NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"
      export SKIP_DOCS_INDEX=1
      if [ -f '<PACKAGE_ROOT>/dist/cli/index.js' ] && mkdir -p '<OVERDECK_HOME>/cli-bin' 2>/dev/null \\
        && cat > '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ <<'OVERDECK_PAN_SHIM'
      #!/bin/sh
      exec '<NODE>' '<PACKAGE_ROOT>/dist/cli/index.js' "$@"
      OVERDECK_PAN_SHIM
      then
        if chmod 0755 '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ && cp -p '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ \\
          && mv -f '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck && mv -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/pan; then
          export PATH='<OVERDECK_HOME>/cli-bin':"$PATH"
        fi
        rm -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ 2>/dev/null
      fi
      if ! PAN_SKILL_SETTINGS="$(pan skills launch-settings --harness claude-code --cwd '/workspace/project' --role work)"; then echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS=''; fi
      case "$PAN_SKILL_SETTINGS" in ''|'{'*'}') ;; *) echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS='' ;; esac
      cd -- '/workspace/project'
      export ANTHROPIC_BASE_URL="http://proxy"
      export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1
      set -m
      claude --agent pan-work-agent --no-chrome \${PAN_SKILL_SETTINGS:+--settings "$PAN_SKILL_SETTINGS"} --resume 'sess-123' --model 'gpt-5.4'
      exit $?
      "
    `);
  });

  it('adds the git guard only to issue-bound agent launchers', () => {
    const { script } = materializeGitGuard();
    expect(script).toContain('_OVERDECK_REAL_GIT="$(command -v git)"');
    expect(script).toContain("agents/agent-pan-806/git-guard/git");
    expect(script).toContain('export PATH="');
    expect(script).toContain('git-guard:$PATH"');

    const conversationScript = generateLauncherScript({
      ...DEFAULT_CONFIG,
      spawnMode: 'conversation',
      overdeckEnv: { agentId: 'conv-123', issueId: 'PAN-806' },
      baseCommand: 'claude',
    });
    expect(conversationScript).not.toContain('_OVERDECK_REAL_GIT');
    expect(conversationScript).not.toContain('git-guard');
  });

  it('passes the conversation session to the skill launch step (PAN-4486)', () => {
    const conversationScript = generateLauncherScript({
      ...DEFAULT_CONFIG,
      spawnMode: 'conversation',
      managedStateKey: 'conv-abc',
      baseCommand: 'claude',
    });
    expect(conversationScript).toContain(`--conversation 'conv-abc'`);
    const workScript = generateLauncherScript({ ...DEFAULT_CONFIG, spawnMode: 'work', managedStateKey: 'conv-abc', baseCommand: 'claude' });
    expect(workScript).toContain('pan skills launch-settings');
    expect(workScript).not.toContain('--conversation');
  });

  it('gives conversations a gh shim and a trailer-only git shim when ghShim is set (PAN-4343, PAN-5281)', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      spawnMode: 'conversation',
      overdeckEnv: { agentId: 'conv-123', issueId: 'PAN-806' },
      ghShim: { id: 'conv-123', denyGrantLabels: false },
      baseCommand: 'claude',
    });
    expect(script).toContain("conversations/conv-123/git-guard/gh' <<EOF");
    expect(script).toContain('git-guard:$PATH"');
    expect(script).toContain("conversations/conv-123/git-guard/git' <<EOF");
    expect(script).not.toContain('_OVERDECK_GUARD_ROOT');
  });

  it('blocks history operations and passes permitted git commands to real git', () => {
    const { wrapperPath, worktree } = materializeGitGuard();
    const run = (args: string[]) => spawnSync(wrapperPath, args, {
      cwd: worktree,
      encoding: 'utf-8',
      env: { ...process.env, OVERDECK_PAN_GIT_OP: '' },
    });

    for (const args of [
      ['rebase', 'main'],
      ['reset', '--hard', 'HEAD'],
      ['stash', 'push'],
      ['-C', worktree, 'rebase', 'main'],
      [`-C${worktree}`, 'reset', '--hard', 'HEAD'],
      ['-c', 'core.hooksPath=/tmp/hooks', 'stash', 'push'],
      ['-ccore.hooksPath=/tmp/hooks', 'rebase', 'main'],
    ]) {
      const result = run(args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Overdeck agents must not run git');
    }
    for (const args of [['status'], ['add', '.'], ['fetch', 'origin']]) {
      expect(run(args).status).toBe(23);
    }
  });

  it('leaves history operations outside the agent worktree alone (PAN-3189)', () => {
    const { wrapperPath, outside } = materializeGitGuard();
    const run = (args: string[]) => spawnSync(wrapperPath, args, {
      cwd: outside,
      encoding: 'utf-8',
      env: { ...process.env, OVERDECK_PAN_GIT_OP: '' },
    });

    for (const args of [['rebase', 'main'], ['reset', '--hard', 'HEAD'], ['stash', 'push']]) {
      const result = run(args);
      expect(result.stderr).not.toContain('Overdeck agents must not run git');
      expect(result.status).toBe(23);
    }
  });

  it('strips an inherited guard dir from PATH before installing its own (PAN-3189)', () => {
    const foreignGuardDir = join(tempHome, 'agents', 'flywheel-orchestrator', 'git-guard');
    mkdirSync(foreignGuardDir, { recursive: true });
    writeFileSync(join(foreignGuardDir, 'git'), '#!/bin/sh\nexit 77\n');
    chmodSync(join(foreignGuardDir, 'git'), 0o755);

    const worktree = join(tempHome, 'workspace');
    mkdirSync(worktree, { recursive: true });
    const launcherPath = join(tempHome, 'inherited-guard-launcher.sh');
    writeFileSync(launcherPath, generateLauncherScript({
      ...DEFAULT_CONFIG,
      workingDir: worktree,
      changeDir: false,
      overdeckEnv: { agentId: 'agent-pan-3189', issueId: 'PAN-3189', sessionType: 'work' },
      // PAN-4591: `pan skills launch-settings` now always reports the `semgrep` skill
      // hidden (Semgrep is off by default on every machine), so this real, un-mocked
      // launcher appends `--settings '...'` after baseCommand. Run through `sh -c`
      // so that and any other appended flag land on ignored positional params,
      // not as arguments to `printenv` itself.
      baseCommand: "sh -c 'printenv PATH' --",
    }));

    const result = spawnSync('bash', [launcherPath], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: `${foreignGuardDir}:${process.env.PATH ?? ''}` },
    });

    expect(result.status).toBe(0);
    const guardSegments = result.stdout.trim().split(':').filter(segment => segment.endsWith('/git-guard'));
    expect(guardSegments).toEqual([join(tempHome, 'agents', 'agent-pan-3189', 'git-guard')]);
  });

  it('passes every git command through when the pan git-op sentinel is set', () => {
    const { wrapperPath, worktree } = materializeGitGuard();
    const run = (args: string[]) => spawnSync(wrapperPath, args, {
      cwd: worktree,
      encoding: 'utf-8',
      env: { ...process.env, OVERDECK_PAN_GIT_OP: '1' },
    });

    for (const args of [['rebase', 'main'], ['reset', '--hard', 'HEAD'], ['stash', 'push']]) {
      const result = run(args);
      expect(result.status).toBe(23);
      expect(result.stderr).not.toContain('Overdeck agents must not run git');
    }
  });

  it('planning agent spawn', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'plan',
      workingDir: '/workspace/project',
      setTerminalEnv: true,
      overdeckEnv: { agentId: 'plan-abc', issueId: 'PAN-824', sessionType: 'planning' },
      providerExports: 'export ANTHROPIC_BASE_URL="http://proxy"',
      promptFile: '/tmp/init-prompt.txt',
      baseCommand: 'claude --dangerously-skip-permissions --permission-mode bypassPermissions --model claude-sonnet-4-6',
      trapHup: true,
      debugLog: '/tmp/pan-launcher-debug.log',
      keepAlive: true,
    });
    expect(normalize(script)).toMatchInlineSnapshot(`
      "#!/bin/bash
      export PATH='<OVERDECK_HOME>/tools/bin':"$PATH"
      export OVERDECK_HOST_TMUX="$TMUX" OVERDECK_HOST_TMUX_PANE="$TMUX_PANE"
      export OVERDECK_LAUNCH_ID="$$-$RANDOM"
      unset TMUX TMUX_PANE STY
      export OVERDECK_HOME='<OVERDECK_HOME>'
      mkdir -p '<OVERDECK_HOME>/tmp' && chmod 700 '<OVERDECK_HOME>/tmp' && export CLAUDE_CODE_TMPDIR='<OVERDECK_HOME>/tmp'
      command -v mkcert >/dev/null 2>&1 && export NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"
      export SKIP_DOCS_INDEX=1
      export TERM=xterm-256color
      export COLORTERM=truecolor
      export LANG=C.UTF-8
      export LC_ALL=C.UTF-8
      export COLORFGBG='15;0'
      export OVERDECK_AGENT_ID='plan-abc'
      export OVERDECK_ISSUE_ID='PAN-824'
      export OVERDECK_SESSION_TYPE='planning'
      IFS=':' read -r -a _overdeck_path_segments <<< "$PATH"
      _overdeck_kept_path=()
      for _overdeck_path_segment in "\${_overdeck_path_segments[@]}"; do
        [[ "$_overdeck_path_segment" == */git-guard ]] || _overdeck_kept_path+=("$_overdeck_path_segment")
      done
      PATH="$(IFS=':'; echo "\${_overdeck_kept_path[*]}")"
      unset _overdeck_path_segments _overdeck_kept_path _overdeck_path_segment
      _OVERDECK_REAL_GIT="$(command -v git)"
      _OVERDECK_GIT_TRAILERS=0
      case "$("$_OVERDECK_REAL_GIT" commit -h 2>&1)" in *--trailer*) _OVERDECK_GIT_TRAILERS=1 ;; esac
      _OVERDECK_TRAILER_OFF=""
      _OVERDECK_PUSH_OFF=""
      _OVERDECK_GUARD_ROOT="$(cd '/workspace/project' 2>/dev/null && pwd -P)"
      [ -n "$_OVERDECK_GUARD_ROOT" ] || _OVERDECK_GUARD_ROOT='/workspace/project'
      _OVERDECK_GUARD_COMMON="$(cd '/workspace/project' 2>/dev/null && _overdeck_c="$("$_OVERDECK_REAL_GIT" rev-parse --git-common-dir 2>/dev/null)" && [ -n "$_overdeck_c" ] && cd "$_overdeck_c" 2>/dev/null && pwd -P)" || _OVERDECK_GUARD_COMMON=""
      mkdir -p '<OVERDECK_HOME>/agents/plan-abc/git-guard'
      cat > '<OVERDECK_HOME>/agents/plan-abc/git-guard/git' <<EOF
      #!/bin/sh
      _OVERDECK_REAL_GIT="$_OVERDECK_REAL_GIT"
      _OVERDECK_GUARD_ROOT="$_OVERDECK_GUARD_ROOT"
      _OVERDECK_GIT_TRAILERS="$_OVERDECK_GIT_TRAILERS"
      _OVERDECK_GUARD_COMMON="$_OVERDECK_GUARD_COMMON"
      _OVERDECK_TRAILER_OFF="$_OVERDECK_TRAILER_OFF"
      case " \\$* " in *" push "*) touch '<OVERDECK_HOME>/agents/plan-abc/git-guard/last-write' 2>/dev/null ;; esac
      if [ "\\$OVERDECK_PAN_GIT_OP" = "1" ]; then
        exec "\\$_OVERDECK_REAL_GIT" "\\$@"
      fi
      _overdeck_git_find_command() {
        while [ "\\$#" -gt 0 ]; do
          case "\\$1" in
            -C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--attr-source)
              shift
              [ "\\$#" -gt 0 ] && shift
              ;;
            -C?*|-c?*|--git-dir=*|--work-tree=*|--namespace=*|--config-env=*|--super-prefix=*|--attr-source=*)
              shift
              ;;
            --)
              shift
              break
              ;;
            -*)
              shift
              ;;
            *)
              printf "%s\\n" "\\$1"
              return
              ;;
          esac
        done
        [ "\\$#" -gt 0 ] && printf "%s\\n" "\\$1"
      }
      _overdeck_git_target_dir() {
        _overdeck_dir="\\$(pwd -P 2>/dev/null || pwd)"
        while [ "\\$#" -gt 0 ]; do
          case "\\$1" in
            -C)
              shift
              [ "\\$#" -gt 0 ] || break
              case "\\$1" in
                /*) _overdeck_dir="\\$1" ;;
                *) _overdeck_dir="\\$_overdeck_dir/\\$1" ;;
              esac
              shift
              ;;
            -C?*)
              _overdeck_c_value="\\\${1#-C}"
              case "\\$_overdeck_c_value" in
                /*) _overdeck_dir="\\$_overdeck_c_value" ;;
                *) _overdeck_dir="\\$_overdeck_dir/\\$_overdeck_c_value" ;;
              esac
              shift
              ;;
            -c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--attr-source)
              shift
              [ "\\$#" -gt 0 ] && shift
              ;;
            -c?*|--git-dir=*|--work-tree=*|--namespace=*|--config-env=*|--super-prefix=*|--attr-source=*)
              shift
              ;;
            --)
              break
              ;;
            -*)
              shift
              ;;
            *)
              break
              ;;
          esac
        done
        if [ -d "\\$_overdeck_dir" ]; then
          (cd "\\$_overdeck_dir" 2>/dev/null && pwd -P) || printf "%s\\n" "\\$_overdeck_dir"
        else
          printf "%s\\n" "\\$_overdeck_dir"
        fi
      }
      _overdeck_common_dir() {
        _ro_dir="\\$(pwd -P 2>/dev/null || pwd)"
        _ro_gitdir=""
        _ro_worktree=""
        while [ "\\$#" -gt 0 ]; do
          case "\\$1" in
            -C)
              shift
              [ "\\$#" -gt 0 ] || break
              case "\\$1" in /*) _ro_dir="\\$1" ;; *) _ro_dir="\\$_ro_dir/\\$1" ;; esac
              shift ;;
            -C?*)
              _ro_c="\\\${1#-C}"
              case "\\$_ro_c" in /*) _ro_dir="\\$_ro_c" ;; *) _ro_dir="\\$_ro_dir/\\$_ro_c" ;; esac
              shift ;;
            --git-dir) shift; [ "\\$#" -gt 0 ] || break; _ro_gitdir="\\$1"; shift ;;
            --git-dir=*) _ro_gitdir="\\\${1#--git-dir=}"; shift ;;
            --work-tree) shift; [ "\\$#" -gt 0 ] || break; _ro_worktree="\\$1"; shift ;;
            --work-tree=*) _ro_worktree="\\\${1#--work-tree=}"; shift ;;
            -c|--namespace|--config-env|--super-prefix|--attr-source) shift; [ "\\$#" -gt 0 ] && shift ;;
            --) break ;;
            -*) shift ;;
            *) break ;;
          esac
        done
        (
          cd "\\$_ro_dir" 2>/dev/null || exit 1
          if [ -n "\\$_ro_gitdir" ]; then GIT_DIR="\\$_ro_gitdir"; export GIT_DIR; fi
          if [ -n "\\$_ro_worktree" ]; then GIT_WORK_TREE="\\$_ro_worktree"; export GIT_WORK_TREE; fi
          _ro_common="\\$("\\$_OVERDECK_REAL_GIT" rev-parse --git-common-dir 2>/dev/null)" || exit 1
          [ -n "\\$_ro_common" ] || exit 1
          cd "\\$_ro_common" 2>/dev/null && pwd -P
        )
      }
      _overdeck_git_command="\\$(_overdeck_git_find_command "\\$@")"
      _OVERDECK_TRAILER_KEY=Overdeck-Agent
      _OVERDECK_TRAILER_VALUE='plan-abc'
      _ot_on="\\$_OVERDECK_GIT_TRAILERS"
      if [ "\\$_overdeck_git_command" = "commit" ] && [ "\\$_ot_on" = "1" ] && [ -n "\\$_OVERDECK_TRAILER_OFF" ]; then
        _ot_dir="\\$(_overdeck_common_dir "\\$@")"
        if [ -n "\\$_ot_dir" ]; then
          case "\\$_OVERDECK_TRAILER_OFF" in *":\\$_ot_dir:"*) _ot_on=0 ;; esac
        fi
      fi
      if [ "\\$_overdeck_git_command" = "commit" ] && [ "\\$_ot_on" = "1" ]; then
        _ot_n=\\$#
        _ot_state=opts
        while [ "\\$_ot_n" -gt 0 ]; do
          _ot_arg="\\$1"
          shift
          _ot_n=\\$((_ot_n - 1))
          set -- "\\$@" "\\$_ot_arg"
          case "\\$_ot_state" in
            value) _ot_state=opts ;;
            opts)
              case "\\$_ot_arg" in
                -C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--attr-source) _ot_state=value ;;
                --) _ot_state=cmd ;;
                -*) ;;
                *) set -- "\\$@" --trailer "\\$_OVERDECK_TRAILER_KEY: \\$_OVERDECK_TRAILER_VALUE"; _ot_state=done ;;
              esac
              ;;
            cmd) set -- "\\$@" --trailer "\\$_OVERDECK_TRAILER_KEY: \\$_OVERDECK_TRAILER_VALUE"; _ot_state=done ;;
          esac
        done
        set -- -c "trailer.\\$_OVERDECK_TRAILER_KEY.ifexists=addIfDifferent" -c "trailer.\\$_OVERDECK_TRAILER_KEY.ifmissing=add" "\\$@"
      fi
      _OVERDECK_PUSH_OFF="$_OVERDECK_PUSH_OFF"
      if [ "\\$_overdeck_git_command" = push ] && [ -n "\\$_OVERDECK_PUSH_OFF" ]; then
        _op_push_common="\\$(_overdeck_common_dir "\\$@")"
        case "\\$_OVERDECK_PUSH_OFF" in
          all|*":\\$_op_push_common:"*) echo "Overdeck refused git push: push_policy does not let agents push this repository. Commit locally, close items with pan task done, and finish with pan done <issue>." >&2; exit 1 ;;
        esac
      fi
      _overdeck_push_refuse() {
        echo "Overdeck refused git push: \\$1 Agents may push only their own branch: never --force, never a remote delete, never the default branch. If this push is needed, stop and ask the operator." >&2
        exit 1
      }
      _overdeck_push_resolve() {
        [ "\\$_op_resolved" = 1 ] && return 0
        _op_resolved=1
        _op_cur="\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" branch --show-current 2>/dev/null)"
        _op_remote="\\\${_op_repo:-\\$_op_repo_opt}"
        if [ -z "\\$_op_remote" ] && [ -n "\\$_op_cur" ]; then
          for _op_key in "branch.\\$_op_cur.pushRemote" remote.pushDefault "branch.\\$_op_cur.remote"; do
            _op_remote="\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" config --get "\\$_op_key" 2>/dev/null)"
            [ -n "\\$_op_remote" ] && break
          done
        fi
        [ -n "\\$_op_remote" ] || _op_remote=origin
        _op_default=""
        for _op_r in "\\$_op_remote" origin; do
          _op_default="\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" symbolic-ref --quiet --short "refs/remotes/\\$_op_r/HEAD" 2>/dev/null)"
          _op_default="\\\${_op_default#"\\$_op_r"/}"
          [ -n "\\$_op_default" ] && break
        done
        _op_protected="\\\${_op_default:-main master}"
      }
      _overdeck_push_dst() {
        _op_d="\\\${1#refs/}"
        _op_d="\\\${_op_d#heads/}"
        case "\\$_op_d" in
          ""|HEAD|@) _overdeck_push_refuse "cannot tell which remote branch '\\$1' updates; name the branch explicitly." ;;
        esac
        for _op_p in \\$_op_protected; do
          [ "\\$_op_d" = "\\$_op_p" ] && _overdeck_push_refuse "\\$_op_d is the default branch of \\$_op_remote."
        done
        [ "\\$_op_d" = "\\$_op_cur" ] || _op_lease_ok=0
      }
      _overdeck_push_spec() {
        case "\\$1" in
          +*) _overdeck_push_refuse "the + in '\\$1' forces the update." ;;
          *"*"*) _overdeck_push_refuse "the wildcard refspec '\\$1' can update the default branch." ;;
          :*) _overdeck_push_refuse "'\\$1' deletes a remote branch." ;;
        esac
        _overdeck_push_resolve
        case "\\$1" in
          *:*) _op_src="\\\${1%%:*}"; _op_dst="\\\${1#*:}" ;;
          *) _op_src="\\$1"; _op_dst="" ;;
        esac
        if [ -n "\\$_op_dst" ]; then _overdeck_push_dst "\\$_op_dst"; return 0; fi
        case "\\$_op_src" in HEAD|@) _op_b="\\$_op_cur" ;; *) _op_b="\\\${_op_src#refs/heads/}" ;; esac
        _overdeck_push_dst "\\$_op_b"
        case "\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" config --get push.default 2>/dev/null)" in
          upstream|tracking)
            _op_up="\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" config --get "branch.\\$_op_b.merge" 2>/dev/null)"
            [ -n "\\$_op_up" ] && _overdeck_push_dst "\\$_op_up" ;;
        esac
        _op_map="\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" config --get-all "remote.\\$_op_remote.push" 2>/dev/null)"
        for _op_c in \\$_op_map; do
          case "\\$_op_c" in
            *:*) _overdeck_push_spec "\\$_op_c" ;;
            *) _overdeck_push_refuse "remote.\\$_op_remote.push maps '\\$_op_c' without a destination; name the destination branch." ;;
          esac
        done
      }
      _overdeck_push_check() {
        set -f
        _op_resolved=0; _op_force=0; _op_lease=0; _op_lease_ok=1
        _op_repo=""; _op_repo_opt=""; _op_pos=0; _op_value=""; _op_dashdash=0
        while [ "\\$#" -gt 0 ]; do
          case "\\$1" in
            -c|--config-env)
              shift
              [ "\\$#" -gt 0 ] || break
              _op_cfg="\\$1"; shift ;;
            -c?*) _op_cfg="\\\${1#-c}"; shift ;;
            --config-env=*) _op_cfg="\\\${1#--config-env=}"; shift ;;
            -C|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source) shift; [ "\\$#" -gt 0 ] && shift; continue ;;
            --) shift; break ;;
            -*) shift; continue ;;
            *) break ;;
          esac
          case "\\$(printf '%s' "\\$_op_cfg" | tr '[:upper:]' '[:lower:]')" in
            remote.*|push.*|branch.*) _overdeck_push_refuse "-c \\$_op_cfg changes what the push updates." ;;
          esac
        done
        [ "\\$#" -gt 0 ] && shift
        for _op_arg in "\\$@"; do
          if [ -n "\\$_op_value" ]; then
            [ "\\$_op_value" = repo ] && _op_repo_opt="\\$_op_arg"
            _op_value=""
            continue
          fi
          if [ "\\$_op_dashdash" = 0 ]; then
            case "\\$_op_arg" in
              --) _op_dashdash=1; continue ;;
              --force) _op_force=1; continue ;;
              --force-with-lease|--force-with-lease=*) _op_lease=1; continue ;;
              --delete) _overdeck_push_refuse "--delete removes a remote branch." ;;
              --mirror) _overdeck_push_refuse "--mirror force-updates and deletes remote refs." ;;
              --prune) _overdeck_push_refuse "--prune deletes remote branches." ;;
              --all|--branches) _overdeck_push_refuse "\\$_op_arg pushes every local branch, the default branch included." ;;
              --repo) _op_value=repo; continue ;;
              --repo=*) _op_repo_opt="\\\${_op_arg#--repo=}"; continue ;;
              --receive-pack|--exec|--push-option|--recurse-submodules) _op_value=skip; continue ;;
              --receive-pack=*|--exec=*|--push-option=*|--recurse-submodules=*|--signed=*) continue ;;
              --verbose|--quiet|--set-upstream|--dry-run|--porcelain|--progress|--no-progress|--atomic|--no-atomic|--thin|--no-thin|--verify|--no-verify|--follow-tags|--no-follow-tags|--tags|--signed|--no-signed|--no-recurse-submodules|--ipv4|--ipv6|--force-if-includes|--no-force-if-includes|--no-force-with-lease) continue ;;
              --*) _overdeck_push_refuse "it does not accept the option '\\$_op_arg' (spell push options out in full)." ;;
              -?*)
                _op_flags="\\\${_op_arg#-}"
                while [ -n "\\$_op_flags" ]; do
                  _op_rest="\\\${_op_flags#?}"
                  _op_flag="\\\${_op_flags%"\\$_op_rest"}"
                  case "\\$_op_flag" in
                    f) _op_force=1 ;;
                    d) _overdeck_push_refuse "-d removes a remote branch." ;;
                    o) [ -n "\\$_op_rest" ] || _op_value=skip; break ;;
                    v|q|u|n|4|6) ;;
                    *) _overdeck_push_refuse "it does not accept the option '-\\$_op_flag'." ;;
                  esac
                  _op_flags="\\$_op_rest"
                done
                continue ;;
            esac
          fi
          _op_pos=\\$((_op_pos + 1))
          if [ "\\$_op_pos" = 1 ]; then _op_repo="\\$_op_arg"; else _overdeck_push_spec "\\$_op_arg"; fi
        done
        [ "\\$_op_force" = 1 ] && _overdeck_push_refuse "--force can overwrite remote history."
        if [ "\\$_op_pos" -le 1 ]; then
          case "\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" config --get push.default 2>/dev/null)" in
            matching) _overdeck_push_refuse "push.default=matching pushes every matching branch, the default branch included; name the branch to push." ;;
          esac
          _overdeck_push_spec HEAD
        fi
        if [ "\\$_op_lease" = 1 ] && [ "\\$_op_lease_ok" != 1 ]; then
          _overdeck_push_refuse "--force-with-lease is allowed only to this worktree's own branch (\\$_op_cur)."
        fi
        set +f
      }
      case "\\$_overdeck_git_command" in
        rebase|stash|reset|commit|push|merge|cherry-pick) ;;
        *) exec "\\$_OVERDECK_REAL_GIT" "\\$@" ;;
      esac
      _overdeck_git_target="\\$(_overdeck_git_target_dir "\\$@")"
      case "\\$_overdeck_git_target" in
        "\\$_OVERDECK_GUARD_ROOT"|"\\$_OVERDECK_GUARD_ROOT"/*) ;;
        *)
          if [ "\\$_overdeck_git_command" = push ] && [ -n "\\$_OVERDECK_GUARD_COMMON" ] && [ "\\$(_overdeck_common_dir "\\$@")" = "\\$_OVERDECK_GUARD_COMMON" ]; then
            _overdeck_push_check "\\$@"
          fi
          exec "\\$_OVERDECK_REAL_GIT" "\\$@"
          ;;
      esac
      case "\\$_overdeck_git_command" in
        commit|push|merge|cherry-pick)
          _overdeck_top="\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" rev-parse --show-toplevel 2>/dev/null)"
          _overdeck_expected=""
          _overdeck_expect_attempt=0
          if [ -n "\\$_overdeck_top" ] && [ -f "\\$_overdeck_top/.git" ]; then
            case "\\$_overdeck_top" in
              */.swarm/*) _overdeck_ws="\\\${_overdeck_top%/.swarm/*}"; _overdeck_item="\\\${_overdeck_top##*/.swarm/}" ;;
              *) _overdeck_ws="\\$_overdeck_top"; _overdeck_item="" ;;
            esac
            _overdeck_ws_name="\\\${_overdeck_ws##*/}"
            case "\\$_overdeck_ws_name" in
              feature-*-strike)
                _overdeck_strike_id="\\\${_overdeck_ws_name#feature-}"
                _overdeck_strike_id="\\\${_overdeck_strike_id%-strike}"
                _overdeck_expected="strike/\\$_overdeck_strike_id"
                ;;
              feature-*-slot-[0-9]*)
                _overdeck_expected="feature/\\\${_overdeck_ws_name#feature-}"
                _overdeck_expect_attempt=1
                ;;
              feature-?*)
                _overdeck_expected="feature/\\\${_overdeck_ws_name#feature-}"
                ;;
            esac
            case "\\$_overdeck_item" in
              */*) _overdeck_expected=""; _overdeck_expect_attempt=0 ;;
              ?*)
                [ -z "\\$_overdeck_expected" ] || _overdeck_expected="\\$_overdeck_expected-\\$_overdeck_item"
                _overdeck_expect_attempt=0
                ;;
            esac
          fi
          if [ -n "\\$_overdeck_expected" ]; then
            _overdeck_branch="\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" branch --show-current 2>/dev/null)"
            _overdeck_branch_ok=0
            if [ "\\$_overdeck_branch" = "\\$_overdeck_expected" ]; then
              _overdeck_branch_ok=1
            elif [ "\\$_overdeck_expect_attempt" = 1 ]; then
              case "\\$_overdeck_branch" in
                "\\$_overdeck_expected"-attempt-[0-9]*) _overdeck_branch_ok=1 ;;
              esac
            fi
            if [ "\\$_overdeck_branch_ok" != 1 ]; then
              _overdeck_actual="branch \\$_overdeck_branch"
              [ -n "\\$_overdeck_branch" ] || _overdeck_actual="a detached HEAD"
              echo "Overdeck refused git \\$_overdeck_git_command: \\$_overdeck_top must be on branch \\$_overdeck_expected, but it is on \\$_overdeck_actual. Stop and report this via pan tell; do not commit or push from this worktree." >&2
              exit 1
            fi
          fi
          [ "\\$_overdeck_git_command" = push ] || exec "\\$_OVERDECK_REAL_GIT" "\\$@"
          ;;
      esac
      if [ "\\$_overdeck_git_command" = push ]; then
        _overdeck_push_check "\\$@"
        exec "\\$_OVERDECK_REAL_GIT" "\\$@"
      fi
      case "\\$_overdeck_git_command" in
        rebase)
          echo "Overdeck agents must not run git rebase directly. Use pan sync-main to sync main or pan done to submit." >&2
          exit 1
          ;;
        stash)
          _overdeck_stash_sub=""
          _overdeck_after_stash=0
          for _overdeck_git_arg in "\\$@"; do
            if [ "\\$_overdeck_after_stash" = "1" ]; then
              case "\\$_overdeck_git_arg" in
                -*) ;;
                *)
                  _overdeck_stash_sub="\\$_overdeck_git_arg"
                  break
                  ;;
              esac
            elif [ "\\$_overdeck_git_arg" = "stash" ]; then
              _overdeck_after_stash=1
            fi
          done
          case "\\$_overdeck_stash_sub" in
            list|show)
              ;;
            *)
              echo "Overdeck agents must not run git stash directly (read-only stash list/show are allowed). Use pan sync-main to sync main or pan done to submit." >&2
              exit 1
              ;;
          esac
          ;;
        reset)
          for _overdeck_git_arg in "\\$@"; do
            if [ "\\$_overdeck_git_arg" = "--hard" ]; then
              echo "Overdeck agents must not run git reset --hard. Commit, explicitly discard, or surface the state instead." >&2
              exit 1
            fi
          done
          ;;
      esac
      exec "\\$_OVERDECK_REAL_GIT" "\\$@"
      EOF
      chmod 0755 '<OVERDECK_HOME>/agents/plan-abc/git-guard/git'
      _OVERDECK_REAL_GH="$(command -v gh 2>/dev/null || true)"
      if [ -n "$_OVERDECK_REAL_GH" ]; then
      mkdir -p '<OVERDECK_HOME>/agents/plan-abc/git-guard/gh-stamps'
      mkdir -p '<OVERDECK_HOME>/agents/plan-abc/git-guard/gh-config'
      printf '%s\\n' 'version: "1"' 'http_unix_socket: "<OVERDECK_HOME>/sockets/github.sock"' > '<OVERDECK_HOME>/agents/plan-abc/git-guard/gh-config/config.yml'
      rm -f '<OVERDECK_HOME>/agents/plan-abc/git-guard'/gh-out.*
      cat > '<OVERDECK_HOME>/agents/plan-abc/git-guard/gh' <<EOF
      #!/bin/sh
      _OVERDECK_REAL_GH="$_OVERDECK_REAL_GH"
      _overdeck_gh_cmd=""; _overdeck_gh_sub=""; _ogs_skip=0
      for _ogs_arg in "\\$@"; do
        if [ "\\$_ogs_skip" = 1 ]; then _ogs_skip=0; continue; fi
        if [ "\\$_overdeck_gh_cmd" = api ]; then
          while :; do case "\\$_ogs_arg" in -i?*) _ogs_arg="-\\\${_ogs_arg#-i}" ;; *) break ;; esac; done
          case "\\$_ogs_arg" in
            -H|--header|-f|--raw-field|-F|--field|-q|--jq|-t|--template|-X|--method|--input|--cache|-p|--preview|--hostname)
              _ogs_skip=1; continue ;;
            ''|-*) continue ;;
          esac
        else
          case "\\$_ogs_arg" in
            --) break ;;
            ''|--help|--version|-*=*) continue ;;
            --*|-?) _ogs_skip=1; continue ;;
            -*) continue ;;
          esac
        fi
        if [ -n "\\$_overdeck_gh_cmd" ]; then _overdeck_gh_sub="\\$_ogs_arg"; break; fi
        _overdeck_gh_cmd="\\$_ogs_arg"
      done
      _overdeck_gh_api_method() {
        _ogm_method=""; _ogm_fields=0; _ogm_next=""
        for _ogm_arg in "\\$@"; do
          case "\\$_ogm_next" in
            method) _ogm_next=""; _ogm_method="\\$_ogm_arg"; continue ;;
            value) _ogm_next=""; continue ;;
          esac
          while :; do case "\\$_ogm_arg" in -i?*) _ogm_arg="-\\\${_ogm_arg#-i}" ;; *) break ;; esac; done
          case "\\$_ogm_arg" in
            -X|--method) _ogm_next=method ;;
            --method=*) _ogm_method="\\\${_ogm_arg#--method=}" ;;
            -X?*) _ogm_method="\\\${_ogm_arg#-X}"; _ogm_method="\\\${_ogm_method#=}" ;;
            -f|-F|--field|--raw-field|--input) _ogm_fields=1; _ogm_next=value ;;
            -f?*|-F?*|--field=*|--raw-field=*|--input=*) _ogm_fields=1 ;;
            -H|--header|-q|--jq|-t|--template|--cache|-p|--preview|--hostname) _ogm_next=value ;;
          esac
        done
        if [ -z "\\$_ogm_method" ]; then
          if [ "\\$_ogm_fields" = 1 ]; then _ogm_method=POST; else _ogm_method=GET; fi
        fi
        printf '%s' "\\$_ogm_method" | tr '[:lower:]' '[:upper:]'
      }
      _overdeck_gh_api_path() {
        printf '/%s/' "\\\${_overdeck_gh_sub%%[?#]*}" | tr '[:upper:]' '[:lower:]'
      }
      _overdeck_gh_api_field() {
        _ogv_arg="\\$1"
        while :; do case "\\$_ogv_arg" in -i?*) _ogv_arg="-\\\${_ogv_arg#-i}" ;; *) break ;; esac; done
        case "\\$_ogv_arg" in
          --field=*|--raw-field=*|-f=*|-F=*) _ogv_arg="\\\${_ogv_arg#*=}" ;;
          -f?*|-F?*) _ogv_arg="\\\${_ogv_arg#-?}" ;;
        esac
        printf '%s\\n' "\\$_ogv_arg"
      }
      _overdeck_gh_api_files() {
        _ogb_next=0
        for _ogb_arg in "\\$@"; do
          _ogb_file=""; _ogb_label=0
          if [ "\\$_ogb_next" = 1 ]; then
            _ogb_next=0; _ogb_file="\\$_ogb_arg"
          else
            case "\\$_ogb_arg" in
              --input) _ogb_next=1; continue ;;
              --input=*) _ogb_file="\\\${_ogb_arg#--input=}" ;;
              *=@*)
                _ogb_arg="\\$(_overdeck_gh_api_field "\\$_ogb_arg")"
                case "\\\${_ogb_arg%%=*}" in query) ;; *labels*|new_name) _ogb_label=1 ;; *) continue ;; esac
                case "\\\${_ogb_arg#*=}" in @*) _ogb_file="\\\${_ogb_arg#*=@}" ;; *) continue ;; esac ;;
              *) continue ;;
            esac
          fi
          if [ "\\$_ogb_file" != - ] && [ -f "\\$_ogb_file" ] && [ -r "\\$_ogb_file" ]; then
            if [ "\\$_ogb_label" = 1 ]; then
              printf '"%s"\\n' "\\$(tr -d '[:space:]' < "\\$_ogb_file")"
            else
              cat -- "\\$_ogb_file"
            fi
          else
            echo "overdeck-unreadable-body"
          fi
        done
      }
      _overdeck_gh_api_query() {
        for _ogq_arg in "\\$@"; do
          _ogq_arg="\\$(_overdeck_gh_api_field "\\$_ogq_arg")"
          case "\\\${_ogq_arg%%=*}" in
            query) printf '%s\\n' "\\$_ogq_arg" ;;
            *) printf '%s\\n' "\\\${_ogq_arg%%=*}" ;;
          esac
        done
        _overdeck_gh_api_files "\\$@"
      }
      _OVERDECK_REAL_GIT="$_OVERDECK_REAL_GIT"
      _OVERDECK_PUSH_OFF="$_OVERDECK_PUSH_OFF"
      if [ "\\$_overdeck_gh_cmd:\\$_overdeck_gh_sub" = "pr:create" ] && [ -n "\\$_OVERDECK_PUSH_OFF" ]; then
        _op_pr_common="\\$(_op_c="\\$("\\$_OVERDECK_REAL_GIT" rev-parse --git-common-dir 2>/dev/null)" && [ -n "\\$_op_c" ] && cd "\\$_op_c" 2>/dev/null && pwd -P)"
        case "\\$_OVERDECK_PUSH_OFF" in
          all|*":\\$_op_pr_common:"*) echo "Overdeck refused gh pr create: push_policy does not let agents push this repository. Commit locally, close items with pan task done, and finish with pan done <issue>." >&2; exit 1 ;;
        esac
      fi
      _overdeck_gh_alias_hit() {
        GH_NO_UPDATE_NOTIFIER=1 "\\$_OVERDECK_REAL_GH" alias list </dev/null 2>/dev/null | tr -d '\\042\\047\\134' | while IFS= read -r _oga_line; do
          case "\\$_oga_line" in "co: pr checkout"|" "*) continue ;; esac
          set -f; set -- \\\${_oga_line%%:*}
          case "\\$*" in
            "\\$_overdeck_gh_cmd"|"\\$_overdeck_gh_cmd \\$_overdeck_gh_sub"|"\\$_overdeck_gh_cmd \\$_overdeck_gh_sub "*) printf '%s' "\\$*"; break ;;
          esac
        done
      }
      if [ -n "\\$_overdeck_gh_cmd" ] && [ "\\$_overdeck_gh_cmd" != api ]; then
        _oga_hit="\\$(_overdeck_gh_alias_hit)"
        if [ -n "\\$_oga_hit" ]; then
          echo "Overdeck refused gh: '\\$_oga_hit' is a gh alias, and an alias can hide a command agents may not run. Run the command it stands for (see: gh alias list)." >&2
          exit 1
        fi
      fi
      _overdeck_gh_refuse() {
        echo "Overdeck refused gh: '\\$1' is an operator grant label (released, auto-merge, hold-for-uat, vetoed). Only the operator adds or removes it. Ask the operator instead of changing it." >&2
        exit 1
      }
      _overdeck_gh_refuse_unseen() {
        echo "Overdeck refused gh: \\$1, so it could change an operator grant label (released, auto-merge, hold-for-uat, vetoed). \\$2" >&2
        exit 1
      }
      _overdeck_gh_grant_in() {
        _og_list="\\$(printf '%s' "\\$1" | tr -d '[:space:]\\042' | tr '[:upper:]' '[:lower:]')"
        _og_ifs="\\$IFS"; IFS=','
        for _og_v in \\$_og_list; do
          case "\\$_og_v" in
            released|auto-merge|hold-for-uat|vetoed) IFS="\\$_og_ifs"; printf '%s\\n' "\\$_og_v"; return 0 ;;
          esac
        done
        IFS="\\$_og_ifs"
        return 1
      }
      case "\\$_overdeck_gh_cmd:\\$_overdeck_gh_sub" in
        issue:edit|issue:create|issue:new|pr:edit|pr:create|pr:new)
          _og_next=0
          for _og_arg in "\\$@"; do
            if [ "\\$_og_next" = 1 ]; then
              _og_next=0
              _og_hit="\\$(_overdeck_gh_grant_in "\\$_og_arg")" && _overdeck_gh_refuse "\\$_og_hit"
              continue
            fi
            while :; do case "\\$_og_arg" in -[defw]?*) _og_arg="-\\\${_og_arg#-?}" ;; *) break ;; esac; done
            case "\\$_og_arg" in
              --add-label|--remove-label|--label|-l) _og_next=1 ;;
              --add-label=*|--remove-label=*|--label=*)
                _og_hit="\\$(_overdeck_gh_grant_in "\\\${_og_arg#*=}")" && _overdeck_gh_refuse "\\$_og_hit" ;;
              -l?*)
                _og_v="\\\${_og_arg#-l}"; _og_v="\\\${_og_v#=}"
                _og_hit="\\$(_overdeck_gh_grant_in "\\$_og_v")" && _overdeck_gh_refuse "\\$_og_hit" ;;
              --recover|--recover=*)
                _overdeck_gh_refuse_unseen "a --recover file can carry labels" "Pass the title, body and labels as flags instead." ;;
            esac
          done
          ;;
        label:edit|label:delete)
          _og_next=0
          for _og_arg in "\\$@"; do
            if [ "\\$_og_next" = 1 ]; then _og_next=0; continue; fi
            case "\\$_og_arg" in
              -d|--description|-c|--color|-R|--repo) _og_next=1; continue ;;
              --name=*) _og_arg="\\\${_og_arg#--name=}" ;;
              -n?*) _og_arg="\\\${_og_arg#-n}"; _og_arg="\\\${_og_arg#=}" ;;
            esac
            _og_hit="\\$(_overdeck_gh_grant_in "\\$_og_arg")" && _overdeck_gh_refuse "\\$_og_hit"
          done
          ;;
        api:*)
          _og_method="\\$(_overdeck_gh_api_method "\\$@")"
          if [ "\\$_og_method" != GET ]; then
            _og_hit=""; _og_set=0
            _og_path="\\$(_overdeck_gh_api_path)"
            case "\\$_og_path" in
              */labels/?*)
                _og_v="\\\${_og_path##*/labels/}"
                _og_hit="\\$(_overdeck_gh_grant_in "\\\${_og_v%%/*}")" ;;
            esac
            for _og_arg in "\\$@"; do
              case "\\$_og_arg" in *=*) ;; *) continue ;; esac
              _og_low="\\$(_overdeck_gh_api_field "\\$_og_arg" | tr '[:upper:]' '[:lower:]')"
              case "\\\${_og_low%%=*}" in
                *labels*|new_name)
                  _og_set=1
                  case "\\\${_og_low#*=}" in
                    *released*) _og_hit=released ;;
                    *auto-merge*) _og_hit=auto-merge ;;
                    *hold-for-uat*) _og_hit=hold-for-uat ;;
                    *vetoed*) _og_hit=vetoed ;;
                  esac
                  ;;
              esac
            done
            [ -z "\\$_og_hit" ] || _overdeck_gh_refuse "\\$_og_hit"
            _og_kind=""
            case "\\$_og_path" in
              */graphql/) _og_kind=graphql ;;
              */labels/*) _og_kind=rest ;;
              */issues/*/?*/) ;;
              */issues/*) _og_kind=rest ;;
            esac
            if [ -n "\\$_og_kind" ]; then
              _og_files="\\$(_overdeck_gh_api_files "\\$@")"
              case "\\$_og_files" in
                *overdeck-unreadable-body*)
                  _overdeck_gh_refuse_unseen "the shim cannot read this request's body" "Pass it as fields, or with --input and a regular file." ;;
              esac
              if [ "\\$_og_kind" = graphql ]; then
                case "\\$(_overdeck_gh_api_query "\\$@")" in
                  *addLabelsToLabelable*|*removeLabelsFromLabelable*|*clearLabelsFromLabelable*|*updateLabel*|*deleteLabel*|*labelIds*)
                    _overdeck_gh_refuse_unseen "a GraphQL label write names the label by id" "Use gh issue edit or gh pr edit with --add-label or --remove-label." ;;
                esac
              else
                case "\\$(printf '%s' "\\$_og_files" | tr '[:upper:]' '[:lower:]')" in
                  *'"released"'*) _overdeck_gh_refuse released ;;
                  *'"auto-merge"'*) _overdeck_gh_refuse auto-merge ;;
                  *'"hold-for-uat"'*) _overdeck_gh_refuse hold-for-uat ;;
                  *'"vetoed"'*) _overdeck_gh_refuse vetoed ;;
                  *'"labels"'*) _og_set=1 ;;
                esac
                case "\\$_og_method:\\$_og_path" in
                  PUT:*/issues/*/labels/|DELETE:*/issues/*/labels/) _og_set=2 ;;
                  PATCH:*/labels/*) ;;
                  PATCH:*) [ "\\$_og_set" = 0 ] || _og_set=2 ;;
                esac
                [ "\\$_og_set" != 2 ] ||
                  _overdeck_gh_refuse_unseen "this call replaces every label on the issue" "Use gh issue edit or gh pr edit with --add-label or --remove-label."
              fi
            fi
          fi
          ;;
      esac
      _overdeck_gh_refuse_op() {
        echo "Overdeck refused gh \\$1: only the operator and the merge role may \\$2. Ask the operator instead." >&2
        exit 1
      }
      case "\\$_overdeck_gh_cmd:\\$_overdeck_gh_sub" in
        release:*) _overdeck_gh_refuse_op release "publish, edit or delete releases" ;;
        pr:merge) _overdeck_gh_refuse_op "pr merge" "merge pull requests" ;;
        repo:delete) _overdeck_gh_refuse_op "repo delete" "delete repositories" ;;
        api:*)
          _ogd_method="\\$(_overdeck_gh_api_method "\\$@")"
          [ "\\$_ogd_method" = DELETE ] && _overdeck_gh_refuse_op "api DELETE" "send DELETE requests to the GitHub API"
          if [ "\\$_ogd_method" != GET ]; then
            case "\\$(_overdeck_gh_api_path)" in
              */graphql/)
                case "\\$(_overdeck_gh_api_query "\\$@")" in
                  *mergePullRequest*|*enablePullRequestAutoMerge*|*enqueuePullRequest*|*mergeBranch*)
                    _overdeck_gh_refuse_op "api graphql" "merge pull requests" ;;
                esac ;;
              */contents/*|*/git/*) ;;
              */pulls/*/merge/*|*/merges/) _overdeck_gh_refuse_op "api merge" "merge pull requests" ;;
              */repos/*/*/releases/*|*/repositories/*/releases/*) _overdeck_gh_refuse_op "api releases" "publish, edit or delete releases" ;;
            esac
          fi ;;
      esac
      _overdeck_gh_refuse_watch() {
        echo "Overdeck: gh \\$1 polls GitHub every few seconds and is refused. Use: pan pr wait <pr> --until checks   (or: pan ci wait <branch> --commit <sha>). It waits on webhooks without polling." >&2
        exit 1
      }
      case "\\$_overdeck_gh_cmd \\$_overdeck_gh_sub" in
        "run watch") _overdeck_gh_refuse_watch "run watch" ;;
        "pr checks")
          for _ogw_arg in "\\$@"; do
            case "\\$_ogw_arg" in --watch|--watch=*) _overdeck_gh_refuse_watch "pr checks --watch" ;; esac
          done ;;
      esac
      _overdeck_gh_is_read() {
        case "\\$_overdeck_gh_cmd \\$_overdeck_gh_sub" in
          "pr view"|"pr checks"|"pr list"|"pr status"|"run list") return 0 ;;
          "run view")
            for _ogr_arg in "\\$@"; do
              case "\\$_ogr_arg" in --log|--log=*|--log-failed|--log-failed=*) return 1 ;; esac
            done
            return 0 ;;
          "api graphql"|"api /graphql")
            _ogr_query=0; _ogr_next=0
            for _ogr_arg in "\\$@"; do
              if [ "\\$_ogr_next" = 1 ]; then
                _ogr_next=0; _ogr_field="\\$_ogr_arg"
              else
                case "\\$_ogr_arg" in
                  -f|-F|--field|--raw-field) _ogr_next=1; continue ;;
                  -f?*|-F?*) _ogr_field="\\\${_ogr_arg#-?}"; _ogr_field="\\\${_ogr_field#=}" ;;
                  --field=*|--raw-field=*) _ogr_field="\\\${_ogr_arg#*=}" ;;
                  *) continue ;;
                esac
              fi
              case "\\$_ogr_field" in
                query=@*|query=*mutation*) return 1 ;;
                query=?*) _ogr_query=1 ;;
              esac
            done
            [ "\\$_ogr_query" = 1 ] ;;
          "api "*/logs|"api "*/logs[?]*) return 1 ;;
          "api "?*) [ "\\$(_overdeck_gh_api_method "\\$@")" = GET ] ;;
          *) return 1 ;;
        esac
      }
      if [ "\\$OVERDECK_GH_METERED" != "1" ] && _overdeck_gh_is_read "\\$@"; then
        _ogr_key="\\$(printf '%s\\0' "\\$PWD" "\\$@" | cksum 2>/dev/null | cut -d' ' -f1)"
        _ogr_now="\\$(date +%s 2>/dev/null)"
        case "\\$_ogr_key:\\$_ogr_now" in
          :*|*:|*[!0-9:]*) ;;
          *)
            for _ogr_dir in '<OVERDECK_HOME>/agents/plan-abc/git-guard/gh-stamps' '<OVERDECK_HOME>/tmp/gh-stamps/plan-abc'; do
              _ogr_last="\\$(cat "\\$_ogr_dir/\\$_ogr_key" 2>/dev/null)"
              case "\\$_ogr_last" in ''|0*|*[!0-9]*) _ogr_last=0 ;; esac
              _ogr_age=\\$((_ogr_now - _ogr_last))
              if [ "\\$_ogr_age" -ge 0 ] && [ "\\$_ogr_age" -lt 30 ]; then
                echo "Overdeck: the same gh read ran less than 30 s ago. To wait for a PR, run: pan pr wait <pr> --until checks|review|merged|mergeable. For CI: pan ci wait <branch> --commit <sha>." >&2
                exit 1
              fi
              [ -d "\\$_ogr_dir" ] || mkdir -p "\\$_ogr_dir" 2>/dev/null
              { printf '%s\\n' "\\$_ogr_now" > "\\$_ogr_dir/\\$_ogr_key"; } 2>/dev/null && break
            done ;;
        esac
      fi
      _overdeck_gh_is_served() {
        for _ogd_arg in "\\$@"; do case "\\$_ogd_arg" in --web|--web=*|-w|--input|--input=*|*=@-) return 1 ;; esac; done
        case "\\$_overdeck_gh_cmd \\$_overdeck_gh_sub" in
          "issue view"|"issue list"|"repo view"|"release view"|"release list"|"label list") return 0 ;;
        esac
        _overdeck_gh_is_read "\\$@"
      }
      _ogd_use=1
      _overdeck_gh_is_served "\\$@" || { _ogd_use=0; [ "\\$_overdeck_gh_cmd \\$_overdeck_gh_sub" = "run view" ] || touch '<OVERDECK_HOME>/agents/plan-abc/git-guard/last-write' 2>/dev/null; }
      [ -z "\\$GH_TOKEN\\$GITHUB_TOKEN\\$GH_HOST\\$GH_REPO\\$GH_CONFIG_DIR\\$GH_DEBUG\\$GH_ENTERPRISE_TOKEN\\$GITHUB_ENTERPRISE_TOKEN" ] || _ogd_use=0
      [ "\\$OVERDECK_GH_METERED" != "1" ] && [ ! -t 1 ] || _ogd_use=0
      if [ "\\$_ogd_use" = 1 ] && [ -S '<OVERDECK_HOME>/sockets/github.sock' ] && _ogd_out="\\$(mktemp '<OVERDECK_HOME>/agents/plan-abc/git-guard'/gh-out.XXXXXX 2>/dev/null)" && _ogd_err="\\$(mktemp '<OVERDECK_HOME>/agents/plan-abc/git-guard'/gh-out.XXXXXX 2>/dev/null)"; then
        _ogd_mode=kept
        [ -e '<OVERDECK_HOME>/agents/plan-abc/git-guard/last-write' ] && [ -z "\\$(find '<OVERDECK_HOME>/agents/plan-abc/git-guard/last-write' -mmin +15 2>/dev/null)" ] && _ogd_mode=fresh
        rm -f '<OVERDECK_HOME>/github-quota/asks/plan-abc' 2>/dev/null
        GH_CONFIG_DIR='<OVERDECK_HOME>/agents/plan-abc/git-guard/gh-config' GH_NO_UPDATE_NOTIFIER=1 GH_TOKEN="overdeck.plan-abc.\\$_ogd_mode" "\\$_OVERDECK_REAL_GH" "\\$@" > "\\$_ogd_out" 2> "\\$_ogd_err"
        _ogd_code=\\$?
        if [ "\\$_ogd_code" -eq 0 ] || ! grep -qE 'overdeck-ask-directly|dial unix|read unix|write unix|unexpected EOF|https://api[.]github[.]com/[^ ]*: EOF|known GitHub host|gh auth login' "\\$_ogd_err" 2>/dev/null; then
          cat "\\$_ogd_out"
          cat "\\$_ogd_err" >&2
          _ogd_age="\\$(cat '<OVERDECK_HOME>/github-quota/asks/plan-abc' 2>/dev/null)"
          case "\\$_ogd_age" in ''|*[!0-9]*) ;; *) echo "Overdeck: GitHub answered this \\$_ogd_age s ago." >&2 ;; esac
          rm -f "\\$_ogd_out" "\\$_ogd_err" '<OVERDECK_HOME>/github-quota/asks/plan-abc' 2>/dev/null
          exit "\\$_ogd_code"
        fi
        rm -f "\\$_ogd_out" "\\$_ogd_err"
      fi
      _overdeck_gh_op="\\$_overdeck_gh_cmd"
      case "\\$_overdeck_gh_cmd:\\$_overdeck_gh_sub" in
        api:*|*:) ;;
        *)
          case "\\$_overdeck_gh_sub" in
            *[!A-Za-z0-9_-]*) ;;
            *) _overdeck_gh_op="\\$_overdeck_gh_cmd \\$_overdeck_gh_sub" ;;
          esac ;;
      esac
      case "\\$_overdeck_gh_cmd" in *[!A-Za-z0-9_-]*) _overdeck_gh_op="" ;; esac
      _overdeck_gh_family=other
      case "\\$_overdeck_gh_cmd" in
        run|workflow) _overdeck_gh_family=actions ;;
        search) _overdeck_gh_family=search ;;
        pr|issue|repo|release) _overdeck_gh_family=graphql ;;
        api)
          _ogf_path="\\\${_overdeck_gh_sub%%[?#]*}"
          case "\\$_ogf_path" in http://*|https://*) _ogf_path="\\\${_ogf_path#*://}"; _ogf_path="\\\${_ogf_path#*/}" ;; esac
          case "/\\\${_ogf_path#/}" in
            /) ;;
            /graphql) _overdeck_gh_family=graphql ;;
            */actions|*/actions/*) _overdeck_gh_family=actions ;;
            */check-runs|*/check-runs/*|*/check-suites|*/check-suites/*|*/status|*/status/*|*/statuses|*/statuses/*) _overdeck_gh_family=checks ;;
            /search/*) _overdeck_gh_family=search ;;
            *) _overdeck_gh_family=core ;;
          esac ;;
      esac
      case "\\$_overdeck_gh_family" in graphql|other) _overdeck_gh_bucket=graphql ;; *) _overdeck_gh_bucket=rest ;; esac
      if [ "\\$OVERDECK_GH_METERED" != "1" ]; then
      _ogl_line="\\$(printf '{"ts":"%s","pid":%s,"kind":"call","caller":"agent","agent":"%s","pool":"user","bucket":"%s","cost":1,"estimated":true,"outcome":"unknown","op":"%s","family":"%s"}' "\\$(date -u +%Y-%m-%dT%H:%M:%SZ)" "\\$\\$" 'plan-abc' "\\$_overdeck_gh_bucket" "\\$_overdeck_gh_op" "\\$_overdeck_gh_family")"
      _ogl_file="ledger-\\$(date -u +%Y%m%d%H).jsonl"
      for _ogl_dir in '<OVERDECK_HOME>/github-quota' '<OVERDECK_HOME>/agent-caches/agent/plan-abc/github-quota'; do
        [ -d "\\$_ogl_dir" ] || mkdir -p "\\$_ogl_dir" 2>/dev/null
        { printf '%s\\n' "\\$_ogl_line" >> "\\$_ogl_dir/\\$_ogl_file"; } 2>/dev/null && break
      done
      fi
      exec "\\$_OVERDECK_REAL_GH" "\\$@"
      EOF
      chmod 0755 '<OVERDECK_HOME>/agents/plan-abc/git-guard/gh'
      fi
      export PATH="<OVERDECK_HOME>/agents/plan-abc/git-guard:$PATH"
      if [ -f '<PACKAGE_ROOT>/dist/cli/index.js' ] && mkdir -p '<OVERDECK_HOME>/cli-bin' 2>/dev/null \\
        && cat > '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ <<'OVERDECK_PAN_SHIM'
      #!/bin/sh
      exec '<NODE>' '<PACKAGE_ROOT>/dist/cli/index.js' "$@"
      OVERDECK_PAN_SHIM
      then
        if chmod 0755 '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ && cp -p '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ \\
          && mv -f '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck && mv -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/pan; then
          export PATH='<OVERDECK_HOME>/cli-bin':"$PATH"
        fi
        rm -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ 2>/dev/null
      fi
      { mkdir -p '<OVERDECK_HOME>/launch/plan-abc' && : > '<OVERDECK_HOME>/launch/plan-abc/launched-skills.json'; } 2>/dev/null || true
      { mkdir -p '<OVERDECK_HOME>/launch/plan-abc' && : > '<OVERDECK_HOME>/launch/plan-abc/available-skills.md'; } 2>/dev/null || true
      if ! PAN_SKILL_SETTINGS="$(pan skills launch-settings --harness claude-code --cwd '/workspace/project' --issue 'PAN-824' --role plan --plugin-link '<OVERDECK_HOME>/launch/plan-abc/skill-packs' --launch-record '<OVERDECK_HOME>/launch/plan-abc/launched-skills.json')"; then echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS=''; fi
      case "$PAN_SKILL_SETTINGS" in ''|'{'*'}') ;; *) echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS='' ;; esac
      if [ -d '<OVERDECK_HOME>/launch/plan-abc/skill-packs' ]; then PAN_SKILL_PLUGIN_DIR='<OVERDECK_HOME>/launch/plan-abc/skill-packs'; else PAN_SKILL_PLUGIN_DIR=''; fi
      if [ -f '<OVERDECK_HOME>/launch/plan-abc/deft.env' ]; then while IFS= read -r PAN_DEFT_LINE; do case "$PAN_DEFT_LINE" in DEFT_DIRECTIVE_DISABLE=1) export DEFT_DIRECTIVE_DISABLE=1 ;; DEFT_ORCHESTRATOR=overdeck) export DEFT_ORCHESTRATOR=overdeck ;; DEFT_RUN_SUMMARY_PATH=overdeck) export DEFT_RUN_SUMMARY_PATH='/workspace/project/.overdeck/deft-run-summary.jsonl' ;; esac; done < '<OVERDECK_HOME>/launch/plan-abc/deft.env'; fi
      cd -- '/workspace/project'
      export ANTHROPIC_BASE_URL="http://proxy"
      export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1
      IFS=':' read -r -a _overdeck_path_segments <<< "$PATH"
      _overdeck_kept_path=()
      for _overdeck_path_segment in "\${_overdeck_path_segments[@]}"; do
        [[ "$_overdeck_path_segment" == */git-guard ]] || _overdeck_kept_path+=("$_overdeck_path_segment")
      done
      PATH="$(IFS=':'; echo "\${_overdeck_kept_path[*]}")"
      unset _overdeck_path_segments _overdeck_kept_path _overdeck_path_segment
      export PATH="<OVERDECK_HOME>/agents/plan-abc/git-guard:$PATH"
      trap '' HUP
      prompt=$(cat '/tmp/init-prompt.txt')
      echo "[launcher] Claude starting at $(date)" >> '/tmp/pan-launcher-debug.log'
      set -m
      claude --dangerously-skip-permissions --permission-mode bypassPermissions --model claude-sonnet-4-6 --no-chrome \${PAN_SKILL_SETTINGS:+--settings "$PAN_SKILL_SETTINGS"} \${PAN_SKILL_PLUGIN_DIR:+--plugin-dir "$PAN_SKILL_PLUGIN_DIR"} "$prompt"
      CLAUDE_EXIT=$?
      echo "[launcher] Claude exited with code $CLAUDE_EXIT at $(date)" >> '/tmp/pan-launcher-debug.log'
      echo ""
      echo "Planning agent has exited. Session kept alive for review."
      echo "Click 'Done' in the dashboard when ready to hand off to implementation."
      echo "[launcher] Keep-alive loop starting at $(date)" >> '/tmp/pan-launcher-debug.log'
      while true; do sleep 60; done
      "
    `);
  });

  it('review role script supports specialist-style prompt launch', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'review',
      workingDir: '/workspace/project',
      setPipefail: true,
      unsetProviderEnv: true,
      providerExports: 'export ANTHROPIC_BASE_URL="http://proxy"',
      overdeckEnv: { agentId: 'spec-123', issueId: 'PAN-824', sessionType: 'correctness-review' },
      cavemanExports: 'export CAVEMAN_DEFAULT_MODE="active"\n',
      promptFile: '/tmp/prompt.md',
      baseCommand: 'claude',
      permissionFlags: ['--dangerously-skip-permissions', '--permission-mode', 'bypassPermissions'],
      sessionId: 'sess-abc',
      model: 'claude-sonnet-4-6',
    });
    expect(normalize(script)).toMatchInlineSnapshot(`
      "#!/bin/bash
      export PATH='<OVERDECK_HOME>/tools/bin':"$PATH"
      export OVERDECK_HOST_TMUX="$TMUX" OVERDECK_HOST_TMUX_PANE="$TMUX_PANE"
      export OVERDECK_LAUNCH_ID="$$-$RANDOM"
      unset TMUX TMUX_PANE STY
      export OVERDECK_HOME='<OVERDECK_HOME>'
      mkdir -p '<OVERDECK_HOME>/tmp' && chmod 700 '<OVERDECK_HOME>/tmp' && export CLAUDE_CODE_TMPDIR='<OVERDECK_HOME>/tmp'
      set -o pipefail
      command -v mkcert >/dev/null 2>&1 && export NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"
      export SKIP_DOCS_INDEX=1
      export OVERDECK_AGENT_ID='spec-123'
      export OVERDECK_ISSUE_ID='PAN-824'
      export OVERDECK_SESSION_TYPE='correctness-review'
      IFS=':' read -r -a _overdeck_path_segments <<< "$PATH"
      _overdeck_kept_path=()
      for _overdeck_path_segment in "\${_overdeck_path_segments[@]}"; do
        [[ "$_overdeck_path_segment" == */git-guard ]] || _overdeck_kept_path+=("$_overdeck_path_segment")
      done
      PATH="$(IFS=':'; echo "\${_overdeck_kept_path[*]}")"
      unset _overdeck_path_segments _overdeck_kept_path _overdeck_path_segment
      _OVERDECK_REAL_GIT="$(command -v git)"
      _OVERDECK_GIT_TRAILERS=0
      case "$("$_OVERDECK_REAL_GIT" commit -h 2>&1)" in *--trailer*) _OVERDECK_GIT_TRAILERS=1 ;; esac
      _OVERDECK_TRAILER_OFF=""
      _OVERDECK_PUSH_OFF=""
      _OVERDECK_GUARD_ROOT="$(cd '/workspace/project' 2>/dev/null && pwd -P)"
      [ -n "$_OVERDECK_GUARD_ROOT" ] || _OVERDECK_GUARD_ROOT='/workspace/project'
      _OVERDECK_GUARD_COMMON="$(cd '/workspace/project' 2>/dev/null && _overdeck_c="$("$_OVERDECK_REAL_GIT" rev-parse --git-common-dir 2>/dev/null)" && [ -n "$_overdeck_c" ] && cd "$_overdeck_c" 2>/dev/null && pwd -P)" || _OVERDECK_GUARD_COMMON=""
      mkdir -p '<OVERDECK_HOME>/agents/spec-123/git-guard'
      cat > '<OVERDECK_HOME>/agents/spec-123/git-guard/git' <<EOF
      #!/bin/sh
      _OVERDECK_REAL_GIT="$_OVERDECK_REAL_GIT"
      _OVERDECK_GUARD_ROOT="$_OVERDECK_GUARD_ROOT"
      _OVERDECK_GIT_TRAILERS="$_OVERDECK_GIT_TRAILERS"
      _OVERDECK_GUARD_COMMON="$_OVERDECK_GUARD_COMMON"
      _OVERDECK_TRAILER_OFF="$_OVERDECK_TRAILER_OFF"
      case " \\$* " in *" push "*) touch '<OVERDECK_HOME>/agents/spec-123/git-guard/last-write' 2>/dev/null ;; esac
      if [ "\\$OVERDECK_PAN_GIT_OP" = "1" ]; then
        exec "\\$_OVERDECK_REAL_GIT" "\\$@"
      fi
      _overdeck_git_find_command() {
        while [ "\\$#" -gt 0 ]; do
          case "\\$1" in
            -C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--attr-source)
              shift
              [ "\\$#" -gt 0 ] && shift
              ;;
            -C?*|-c?*|--git-dir=*|--work-tree=*|--namespace=*|--config-env=*|--super-prefix=*|--attr-source=*)
              shift
              ;;
            --)
              shift
              break
              ;;
            -*)
              shift
              ;;
            *)
              printf "%s\\n" "\\$1"
              return
              ;;
          esac
        done
        [ "\\$#" -gt 0 ] && printf "%s\\n" "\\$1"
      }
      _overdeck_git_target_dir() {
        _overdeck_dir="\\$(pwd -P 2>/dev/null || pwd)"
        while [ "\\$#" -gt 0 ]; do
          case "\\$1" in
            -C)
              shift
              [ "\\$#" -gt 0 ] || break
              case "\\$1" in
                /*) _overdeck_dir="\\$1" ;;
                *) _overdeck_dir="\\$_overdeck_dir/\\$1" ;;
              esac
              shift
              ;;
            -C?*)
              _overdeck_c_value="\\\${1#-C}"
              case "\\$_overdeck_c_value" in
                /*) _overdeck_dir="\\$_overdeck_c_value" ;;
                *) _overdeck_dir="\\$_overdeck_dir/\\$_overdeck_c_value" ;;
              esac
              shift
              ;;
            -c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--attr-source)
              shift
              [ "\\$#" -gt 0 ] && shift
              ;;
            -c?*|--git-dir=*|--work-tree=*|--namespace=*|--config-env=*|--super-prefix=*|--attr-source=*)
              shift
              ;;
            --)
              break
              ;;
            -*)
              shift
              ;;
            *)
              break
              ;;
          esac
        done
        if [ -d "\\$_overdeck_dir" ]; then
          (cd "\\$_overdeck_dir" 2>/dev/null && pwd -P) || printf "%s\\n" "\\$_overdeck_dir"
        else
          printf "%s\\n" "\\$_overdeck_dir"
        fi
      }
      _overdeck_common_dir() {
        _ro_dir="\\$(pwd -P 2>/dev/null || pwd)"
        _ro_gitdir=""
        _ro_worktree=""
        while [ "\\$#" -gt 0 ]; do
          case "\\$1" in
            -C)
              shift
              [ "\\$#" -gt 0 ] || break
              case "\\$1" in /*) _ro_dir="\\$1" ;; *) _ro_dir="\\$_ro_dir/\\$1" ;; esac
              shift ;;
            -C?*)
              _ro_c="\\\${1#-C}"
              case "\\$_ro_c" in /*) _ro_dir="\\$_ro_c" ;; *) _ro_dir="\\$_ro_dir/\\$_ro_c" ;; esac
              shift ;;
            --git-dir) shift; [ "\\$#" -gt 0 ] || break; _ro_gitdir="\\$1"; shift ;;
            --git-dir=*) _ro_gitdir="\\\${1#--git-dir=}"; shift ;;
            --work-tree) shift; [ "\\$#" -gt 0 ] || break; _ro_worktree="\\$1"; shift ;;
            --work-tree=*) _ro_worktree="\\\${1#--work-tree=}"; shift ;;
            -c|--namespace|--config-env|--super-prefix|--attr-source) shift; [ "\\$#" -gt 0 ] && shift ;;
            --) break ;;
            -*) shift ;;
            *) break ;;
          esac
        done
        (
          cd "\\$_ro_dir" 2>/dev/null || exit 1
          if [ -n "\\$_ro_gitdir" ]; then GIT_DIR="\\$_ro_gitdir"; export GIT_DIR; fi
          if [ -n "\\$_ro_worktree" ]; then GIT_WORK_TREE="\\$_ro_worktree"; export GIT_WORK_TREE; fi
          _ro_common="\\$("\\$_OVERDECK_REAL_GIT" rev-parse --git-common-dir 2>/dev/null)" || exit 1
          [ -n "\\$_ro_common" ] || exit 1
          cd "\\$_ro_common" 2>/dev/null && pwd -P
        )
      }
      _overdeck_git_command="\\$(_overdeck_git_find_command "\\$@")"
      _OVERDECK_TRAILER_KEY=Overdeck-Agent
      _OVERDECK_TRAILER_VALUE='spec-123'
      _ot_on="\\$_OVERDECK_GIT_TRAILERS"
      if [ "\\$_overdeck_git_command" = "commit" ] && [ "\\$_ot_on" = "1" ] && [ -n "\\$_OVERDECK_TRAILER_OFF" ]; then
        _ot_dir="\\$(_overdeck_common_dir "\\$@")"
        if [ -n "\\$_ot_dir" ]; then
          case "\\$_OVERDECK_TRAILER_OFF" in *":\\$_ot_dir:"*) _ot_on=0 ;; esac
        fi
      fi
      if [ "\\$_overdeck_git_command" = "commit" ] && [ "\\$_ot_on" = "1" ]; then
        _ot_n=\\$#
        _ot_state=opts
        while [ "\\$_ot_n" -gt 0 ]; do
          _ot_arg="\\$1"
          shift
          _ot_n=\\$((_ot_n - 1))
          set -- "\\$@" "\\$_ot_arg"
          case "\\$_ot_state" in
            value) _ot_state=opts ;;
            opts)
              case "\\$_ot_arg" in
                -C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--attr-source) _ot_state=value ;;
                --) _ot_state=cmd ;;
                -*) ;;
                *) set -- "\\$@" --trailer "\\$_OVERDECK_TRAILER_KEY: \\$_OVERDECK_TRAILER_VALUE"; _ot_state=done ;;
              esac
              ;;
            cmd) set -- "\\$@" --trailer "\\$_OVERDECK_TRAILER_KEY: \\$_OVERDECK_TRAILER_VALUE"; _ot_state=done ;;
          esac
        done
        set -- -c "trailer.\\$_OVERDECK_TRAILER_KEY.ifexists=addIfDifferent" -c "trailer.\\$_OVERDECK_TRAILER_KEY.ifmissing=add" "\\$@"
      fi
      _OVERDECK_PUSH_OFF="$_OVERDECK_PUSH_OFF"
      if [ "\\$_overdeck_git_command" = push ] && [ -n "\\$_OVERDECK_PUSH_OFF" ]; then
        _op_push_common="\\$(_overdeck_common_dir "\\$@")"
        case "\\$_OVERDECK_PUSH_OFF" in
          all|*":\\$_op_push_common:"*) echo "Overdeck refused git push: push_policy does not let agents push this repository. Commit locally, close items with pan task done, and finish with pan done <issue>." >&2; exit 1 ;;
        esac
      fi
      _overdeck_push_refuse() {
        echo "Overdeck refused git push: \\$1 Agents may push only their own branch: never --force, never a remote delete, never the default branch. If this push is needed, stop and ask the operator." >&2
        exit 1
      }
      _overdeck_push_resolve() {
        [ "\\$_op_resolved" = 1 ] && return 0
        _op_resolved=1
        _op_cur="\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" branch --show-current 2>/dev/null)"
        _op_remote="\\\${_op_repo:-\\$_op_repo_opt}"
        if [ -z "\\$_op_remote" ] && [ -n "\\$_op_cur" ]; then
          for _op_key in "branch.\\$_op_cur.pushRemote" remote.pushDefault "branch.\\$_op_cur.remote"; do
            _op_remote="\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" config --get "\\$_op_key" 2>/dev/null)"
            [ -n "\\$_op_remote" ] && break
          done
        fi
        [ -n "\\$_op_remote" ] || _op_remote=origin
        _op_default=""
        for _op_r in "\\$_op_remote" origin; do
          _op_default="\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" symbolic-ref --quiet --short "refs/remotes/\\$_op_r/HEAD" 2>/dev/null)"
          _op_default="\\\${_op_default#"\\$_op_r"/}"
          [ -n "\\$_op_default" ] && break
        done
        _op_protected="\\\${_op_default:-main master}"
      }
      _overdeck_push_dst() {
        _op_d="\\\${1#refs/}"
        _op_d="\\\${_op_d#heads/}"
        case "\\$_op_d" in
          ""|HEAD|@) _overdeck_push_refuse "cannot tell which remote branch '\\$1' updates; name the branch explicitly." ;;
        esac
        for _op_p in \\$_op_protected; do
          [ "\\$_op_d" = "\\$_op_p" ] && _overdeck_push_refuse "\\$_op_d is the default branch of \\$_op_remote."
        done
        [ "\\$_op_d" = "\\$_op_cur" ] || _op_lease_ok=0
      }
      _overdeck_push_spec() {
        case "\\$1" in
          +*) _overdeck_push_refuse "the + in '\\$1' forces the update." ;;
          *"*"*) _overdeck_push_refuse "the wildcard refspec '\\$1' can update the default branch." ;;
          :*) _overdeck_push_refuse "'\\$1' deletes a remote branch." ;;
        esac
        _overdeck_push_resolve
        case "\\$1" in
          *:*) _op_src="\\\${1%%:*}"; _op_dst="\\\${1#*:}" ;;
          *) _op_src="\\$1"; _op_dst="" ;;
        esac
        if [ -n "\\$_op_dst" ]; then _overdeck_push_dst "\\$_op_dst"; return 0; fi
        case "\\$_op_src" in HEAD|@) _op_b="\\$_op_cur" ;; *) _op_b="\\\${_op_src#refs/heads/}" ;; esac
        _overdeck_push_dst "\\$_op_b"
        case "\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" config --get push.default 2>/dev/null)" in
          upstream|tracking)
            _op_up="\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" config --get "branch.\\$_op_b.merge" 2>/dev/null)"
            [ -n "\\$_op_up" ] && _overdeck_push_dst "\\$_op_up" ;;
        esac
        _op_map="\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" config --get-all "remote.\\$_op_remote.push" 2>/dev/null)"
        for _op_c in \\$_op_map; do
          case "\\$_op_c" in
            *:*) _overdeck_push_spec "\\$_op_c" ;;
            *) _overdeck_push_refuse "remote.\\$_op_remote.push maps '\\$_op_c' without a destination; name the destination branch." ;;
          esac
        done
      }
      _overdeck_push_check() {
        set -f
        _op_resolved=0; _op_force=0; _op_lease=0; _op_lease_ok=1
        _op_repo=""; _op_repo_opt=""; _op_pos=0; _op_value=""; _op_dashdash=0
        while [ "\\$#" -gt 0 ]; do
          case "\\$1" in
            -c|--config-env)
              shift
              [ "\\$#" -gt 0 ] || break
              _op_cfg="\\$1"; shift ;;
            -c?*) _op_cfg="\\\${1#-c}"; shift ;;
            --config-env=*) _op_cfg="\\\${1#--config-env=}"; shift ;;
            -C|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source) shift; [ "\\$#" -gt 0 ] && shift; continue ;;
            --) shift; break ;;
            -*) shift; continue ;;
            *) break ;;
          esac
          case "\\$(printf '%s' "\\$_op_cfg" | tr '[:upper:]' '[:lower:]')" in
            remote.*|push.*|branch.*) _overdeck_push_refuse "-c \\$_op_cfg changes what the push updates." ;;
          esac
        done
        [ "\\$#" -gt 0 ] && shift
        for _op_arg in "\\$@"; do
          if [ -n "\\$_op_value" ]; then
            [ "\\$_op_value" = repo ] && _op_repo_opt="\\$_op_arg"
            _op_value=""
            continue
          fi
          if [ "\\$_op_dashdash" = 0 ]; then
            case "\\$_op_arg" in
              --) _op_dashdash=1; continue ;;
              --force) _op_force=1; continue ;;
              --force-with-lease|--force-with-lease=*) _op_lease=1; continue ;;
              --delete) _overdeck_push_refuse "--delete removes a remote branch." ;;
              --mirror) _overdeck_push_refuse "--mirror force-updates and deletes remote refs." ;;
              --prune) _overdeck_push_refuse "--prune deletes remote branches." ;;
              --all|--branches) _overdeck_push_refuse "\\$_op_arg pushes every local branch, the default branch included." ;;
              --repo) _op_value=repo; continue ;;
              --repo=*) _op_repo_opt="\\\${_op_arg#--repo=}"; continue ;;
              --receive-pack|--exec|--push-option|--recurse-submodules) _op_value=skip; continue ;;
              --receive-pack=*|--exec=*|--push-option=*|--recurse-submodules=*|--signed=*) continue ;;
              --verbose|--quiet|--set-upstream|--dry-run|--porcelain|--progress|--no-progress|--atomic|--no-atomic|--thin|--no-thin|--verify|--no-verify|--follow-tags|--no-follow-tags|--tags|--signed|--no-signed|--no-recurse-submodules|--ipv4|--ipv6|--force-if-includes|--no-force-if-includes|--no-force-with-lease) continue ;;
              --*) _overdeck_push_refuse "it does not accept the option '\\$_op_arg' (spell push options out in full)." ;;
              -?*)
                _op_flags="\\\${_op_arg#-}"
                while [ -n "\\$_op_flags" ]; do
                  _op_rest="\\\${_op_flags#?}"
                  _op_flag="\\\${_op_flags%"\\$_op_rest"}"
                  case "\\$_op_flag" in
                    f) _op_force=1 ;;
                    d) _overdeck_push_refuse "-d removes a remote branch." ;;
                    o) [ -n "\\$_op_rest" ] || _op_value=skip; break ;;
                    v|q|u|n|4|6) ;;
                    *) _overdeck_push_refuse "it does not accept the option '-\\$_op_flag'." ;;
                  esac
                  _op_flags="\\$_op_rest"
                done
                continue ;;
            esac
          fi
          _op_pos=\\$((_op_pos + 1))
          if [ "\\$_op_pos" = 1 ]; then _op_repo="\\$_op_arg"; else _overdeck_push_spec "\\$_op_arg"; fi
        done
        [ "\\$_op_force" = 1 ] && _overdeck_push_refuse "--force can overwrite remote history."
        if [ "\\$_op_pos" -le 1 ]; then
          case "\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" config --get push.default 2>/dev/null)" in
            matching) _overdeck_push_refuse "push.default=matching pushes every matching branch, the default branch included; name the branch to push." ;;
          esac
          _overdeck_push_spec HEAD
        fi
        if [ "\\$_op_lease" = 1 ] && [ "\\$_op_lease_ok" != 1 ]; then
          _overdeck_push_refuse "--force-with-lease is allowed only to this worktree's own branch (\\$_op_cur)."
        fi
        set +f
      }
      case "\\$_overdeck_git_command" in
        rebase|stash|reset|commit|push|merge|cherry-pick) ;;
        *) exec "\\$_OVERDECK_REAL_GIT" "\\$@" ;;
      esac
      _overdeck_git_target="\\$(_overdeck_git_target_dir "\\$@")"
      case "\\$_overdeck_git_target" in
        "\\$_OVERDECK_GUARD_ROOT"|"\\$_OVERDECK_GUARD_ROOT"/*) ;;
        *)
          if [ "\\$_overdeck_git_command" = push ] && [ -n "\\$_OVERDECK_GUARD_COMMON" ] && [ "\\$(_overdeck_common_dir "\\$@")" = "\\$_OVERDECK_GUARD_COMMON" ]; then
            _overdeck_push_check "\\$@"
          fi
          exec "\\$_OVERDECK_REAL_GIT" "\\$@"
          ;;
      esac
      case "\\$_overdeck_git_command" in
        commit|push|merge|cherry-pick)
          _overdeck_top="\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" rev-parse --show-toplevel 2>/dev/null)"
          _overdeck_expected=""
          _overdeck_expect_attempt=0
          if [ -n "\\$_overdeck_top" ] && [ -f "\\$_overdeck_top/.git" ]; then
            case "\\$_overdeck_top" in
              */.swarm/*) _overdeck_ws="\\\${_overdeck_top%/.swarm/*}"; _overdeck_item="\\\${_overdeck_top##*/.swarm/}" ;;
              *) _overdeck_ws="\\$_overdeck_top"; _overdeck_item="" ;;
            esac
            _overdeck_ws_name="\\\${_overdeck_ws##*/}"
            case "\\$_overdeck_ws_name" in
              feature-*-strike)
                _overdeck_strike_id="\\\${_overdeck_ws_name#feature-}"
                _overdeck_strike_id="\\\${_overdeck_strike_id%-strike}"
                _overdeck_expected="strike/\\$_overdeck_strike_id"
                ;;
              feature-*-slot-[0-9]*)
                _overdeck_expected="feature/\\\${_overdeck_ws_name#feature-}"
                _overdeck_expect_attempt=1
                ;;
              feature-?*)
                _overdeck_expected="feature/\\\${_overdeck_ws_name#feature-}"
                ;;
            esac
            case "\\$_overdeck_item" in
              */*) _overdeck_expected=""; _overdeck_expect_attempt=0 ;;
              ?*)
                [ -z "\\$_overdeck_expected" ] || _overdeck_expected="\\$_overdeck_expected-\\$_overdeck_item"
                _overdeck_expect_attempt=0
                ;;
            esac
          fi
          if [ -n "\\$_overdeck_expected" ]; then
            _overdeck_branch="\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_overdeck_git_target" branch --show-current 2>/dev/null)"
            _overdeck_branch_ok=0
            if [ "\\$_overdeck_branch" = "\\$_overdeck_expected" ]; then
              _overdeck_branch_ok=1
            elif [ "\\$_overdeck_expect_attempt" = 1 ]; then
              case "\\$_overdeck_branch" in
                "\\$_overdeck_expected"-attempt-[0-9]*) _overdeck_branch_ok=1 ;;
              esac
            fi
            if [ "\\$_overdeck_branch_ok" != 1 ]; then
              _overdeck_actual="branch \\$_overdeck_branch"
              [ -n "\\$_overdeck_branch" ] || _overdeck_actual="a detached HEAD"
              echo "Overdeck refused git \\$_overdeck_git_command: \\$_overdeck_top must be on branch \\$_overdeck_expected, but it is on \\$_overdeck_actual. Stop and report this via pan tell; do not commit or push from this worktree." >&2
              exit 1
            fi
          fi
          [ "\\$_overdeck_git_command" = push ] || exec "\\$_OVERDECK_REAL_GIT" "\\$@"
          ;;
      esac
      if [ "\\$_overdeck_git_command" = push ]; then
        _overdeck_push_check "\\$@"
        exec "\\$_OVERDECK_REAL_GIT" "\\$@"
      fi
      case "\\$_overdeck_git_command" in
        rebase)
          echo "Overdeck agents must not run git rebase directly. Use pan sync-main to sync main or pan done to submit." >&2
          exit 1
          ;;
        stash)
          _overdeck_stash_sub=""
          _overdeck_after_stash=0
          for _overdeck_git_arg in "\\$@"; do
            if [ "\\$_overdeck_after_stash" = "1" ]; then
              case "\\$_overdeck_git_arg" in
                -*) ;;
                *)
                  _overdeck_stash_sub="\\$_overdeck_git_arg"
                  break
                  ;;
              esac
            elif [ "\\$_overdeck_git_arg" = "stash" ]; then
              _overdeck_after_stash=1
            fi
          done
          case "\\$_overdeck_stash_sub" in
            list|show)
              ;;
            *)
              echo "Overdeck agents must not run git stash directly (read-only stash list/show are allowed). Use pan sync-main to sync main or pan done to submit." >&2
              exit 1
              ;;
          esac
          ;;
        reset)
          for _overdeck_git_arg in "\\$@"; do
            if [ "\\$_overdeck_git_arg" = "--hard" ]; then
              echo "Overdeck agents must not run git reset --hard. Commit, explicitly discard, or surface the state instead." >&2
              exit 1
            fi
          done
          ;;
      esac
      exec "\\$_OVERDECK_REAL_GIT" "\\$@"
      EOF
      chmod 0755 '<OVERDECK_HOME>/agents/spec-123/git-guard/git'
      _OVERDECK_REAL_GH="$(command -v gh 2>/dev/null || true)"
      if [ -n "$_OVERDECK_REAL_GH" ]; then
      mkdir -p '<OVERDECK_HOME>/agents/spec-123/git-guard/gh-stamps'
      mkdir -p '<OVERDECK_HOME>/agents/spec-123/git-guard/gh-config'
      printf '%s\\n' 'version: "1"' 'http_unix_socket: "<OVERDECK_HOME>/sockets/github.sock"' > '<OVERDECK_HOME>/agents/spec-123/git-guard/gh-config/config.yml'
      rm -f '<OVERDECK_HOME>/agents/spec-123/git-guard'/gh-out.*
      cat > '<OVERDECK_HOME>/agents/spec-123/git-guard/gh' <<EOF
      #!/bin/sh
      _OVERDECK_REAL_GH="$_OVERDECK_REAL_GH"
      _overdeck_gh_cmd=""; _overdeck_gh_sub=""; _ogs_skip=0
      for _ogs_arg in "\\$@"; do
        if [ "\\$_ogs_skip" = 1 ]; then _ogs_skip=0; continue; fi
        if [ "\\$_overdeck_gh_cmd" = api ]; then
          while :; do case "\\$_ogs_arg" in -i?*) _ogs_arg="-\\\${_ogs_arg#-i}" ;; *) break ;; esac; done
          case "\\$_ogs_arg" in
            -H|--header|-f|--raw-field|-F|--field|-q|--jq|-t|--template|-X|--method|--input|--cache|-p|--preview|--hostname)
              _ogs_skip=1; continue ;;
            ''|-*) continue ;;
          esac
        else
          case "\\$_ogs_arg" in
            --) break ;;
            ''|--help|--version|-*=*) continue ;;
            --*|-?) _ogs_skip=1; continue ;;
            -*) continue ;;
          esac
        fi
        if [ -n "\\$_overdeck_gh_cmd" ]; then _overdeck_gh_sub="\\$_ogs_arg"; break; fi
        _overdeck_gh_cmd="\\$_ogs_arg"
      done
      _overdeck_gh_api_method() {
        _ogm_method=""; _ogm_fields=0; _ogm_next=""
        for _ogm_arg in "\\$@"; do
          case "\\$_ogm_next" in
            method) _ogm_next=""; _ogm_method="\\$_ogm_arg"; continue ;;
            value) _ogm_next=""; continue ;;
          esac
          while :; do case "\\$_ogm_arg" in -i?*) _ogm_arg="-\\\${_ogm_arg#-i}" ;; *) break ;; esac; done
          case "\\$_ogm_arg" in
            -X|--method) _ogm_next=method ;;
            --method=*) _ogm_method="\\\${_ogm_arg#--method=}" ;;
            -X?*) _ogm_method="\\\${_ogm_arg#-X}"; _ogm_method="\\\${_ogm_method#=}" ;;
            -f|-F|--field|--raw-field|--input) _ogm_fields=1; _ogm_next=value ;;
            -f?*|-F?*|--field=*|--raw-field=*|--input=*) _ogm_fields=1 ;;
            -H|--header|-q|--jq|-t|--template|--cache|-p|--preview|--hostname) _ogm_next=value ;;
          esac
        done
        if [ -z "\\$_ogm_method" ]; then
          if [ "\\$_ogm_fields" = 1 ]; then _ogm_method=POST; else _ogm_method=GET; fi
        fi
        printf '%s' "\\$_ogm_method" | tr '[:lower:]' '[:upper:]'
      }
      _overdeck_gh_api_path() {
        printf '/%s/' "\\\${_overdeck_gh_sub%%[?#]*}" | tr '[:upper:]' '[:lower:]'
      }
      _overdeck_gh_api_field() {
        _ogv_arg="\\$1"
        while :; do case "\\$_ogv_arg" in -i?*) _ogv_arg="-\\\${_ogv_arg#-i}" ;; *) break ;; esac; done
        case "\\$_ogv_arg" in
          --field=*|--raw-field=*|-f=*|-F=*) _ogv_arg="\\\${_ogv_arg#*=}" ;;
          -f?*|-F?*) _ogv_arg="\\\${_ogv_arg#-?}" ;;
        esac
        printf '%s\\n' "\\$_ogv_arg"
      }
      _overdeck_gh_api_files() {
        _ogb_next=0
        for _ogb_arg in "\\$@"; do
          _ogb_file=""; _ogb_label=0
          if [ "\\$_ogb_next" = 1 ]; then
            _ogb_next=0; _ogb_file="\\$_ogb_arg"
          else
            case "\\$_ogb_arg" in
              --input) _ogb_next=1; continue ;;
              --input=*) _ogb_file="\\\${_ogb_arg#--input=}" ;;
              *=@*)
                _ogb_arg="\\$(_overdeck_gh_api_field "\\$_ogb_arg")"
                case "\\\${_ogb_arg%%=*}" in query) ;; *labels*|new_name) _ogb_label=1 ;; *) continue ;; esac
                case "\\\${_ogb_arg#*=}" in @*) _ogb_file="\\\${_ogb_arg#*=@}" ;; *) continue ;; esac ;;
              *) continue ;;
            esac
          fi
          if [ "\\$_ogb_file" != - ] && [ -f "\\$_ogb_file" ] && [ -r "\\$_ogb_file" ]; then
            if [ "\\$_ogb_label" = 1 ]; then
              printf '"%s"\\n' "\\$(tr -d '[:space:]' < "\\$_ogb_file")"
            else
              cat -- "\\$_ogb_file"
            fi
          else
            echo "overdeck-unreadable-body"
          fi
        done
      }
      _overdeck_gh_api_query() {
        for _ogq_arg in "\\$@"; do
          _ogq_arg="\\$(_overdeck_gh_api_field "\\$_ogq_arg")"
          case "\\\${_ogq_arg%%=*}" in
            query) printf '%s\\n' "\\$_ogq_arg" ;;
            *) printf '%s\\n' "\\\${_ogq_arg%%=*}" ;;
          esac
        done
        _overdeck_gh_api_files "\\$@"
      }
      _OVERDECK_REAL_GIT="$_OVERDECK_REAL_GIT"
      _OVERDECK_PUSH_OFF="$_OVERDECK_PUSH_OFF"
      if [ "\\$_overdeck_gh_cmd:\\$_overdeck_gh_sub" = "pr:create" ] && [ -n "\\$_OVERDECK_PUSH_OFF" ]; then
        _op_pr_common="\\$(_op_c="\\$("\\$_OVERDECK_REAL_GIT" rev-parse --git-common-dir 2>/dev/null)" && [ -n "\\$_op_c" ] && cd "\\$_op_c" 2>/dev/null && pwd -P)"
        case "\\$_OVERDECK_PUSH_OFF" in
          all|*":\\$_op_pr_common:"*) echo "Overdeck refused gh pr create: push_policy does not let agents push this repository. Commit locally, close items with pan task done, and finish with pan done <issue>." >&2; exit 1 ;;
        esac
      fi
      _overdeck_gh_refuse_text() {
        echo "Overdeck does not show a reviewer or a tester GitHub comments, reviews, discussions or issue text through gh: anyone can write them. Run: pan review discussion <number>   (an issue or a pull request; --repo <owner/name> for another repository). It shows the text of the accounts Overdeck trusts and says how much it left out. It does not read GitHub Discussions. For other fields, ask gh for them by name, without body, comments and reviews: gh pr view <number> --json headRefOid,mergeable"
        echo "Overdeck refused this gh read. Its output says what to run instead." >&2
        exit 1
      }
      _overdeck_gh_json_fields() {
        _ogj_next=0
        for _ogj_arg in "\\$@"; do
          if [ "\\$_ogj_next" = 1 ]; then _ogj_next=0; printf ',%s,' "\\$_ogj_arg"; continue; fi
          case "\\$_ogj_arg" in --json) _ogj_next=1 ;; --json=*) printf ',%s,' "\\\${_ogj_arg#--json=}" ;; esac
        done | tr -d '\\\\042 '
      }
      _overdeck_gh_check_review_read() {
        _ogt_comments=0; _ogt_page=1
        for _ogt_arg in "\\$@"; do
          case "\\$_ogt_arg" in
            --help|-h) return 0 ;;
            --comments|--comments=*|-c*|-wc*) _ogt_comments=1 ;;
            --web|-w) _ogt_page=0 ;;
          esac
        done
        case "\\$_overdeck_gh_cmd:\\$_overdeck_gh_sub" in
          status:*|project:item-list|discussion:view|discussion:list|discussion:ls) _overdeck_gh_refuse_text ;;
          pr:view|pr:list|pr:ls|pr:status|issue:view|issue:list|issue:ls|issue:status|search:*)
            _ogt_fields="\\$(_overdeck_gh_json_fields "\\$@")"
            case "\\$_overdeck_gh_sub:\\$_ogt_comments" in view:1) _overdeck_gh_refuse_text ;; esac
            case "\\$_ogt_fields" in *,comments,*|*,reviews,*|*,latestReviews,*) _overdeck_gh_refuse_text ;; esac
            case "\\$_overdeck_gh_cmd:\\$_ogt_fields" in issue:*,body,*|search:*,body,*) _overdeck_gh_refuse_text ;; esac
            case "\\$_overdeck_gh_sub:\\$_ogt_page:\\$_ogt_fields" in view:1:) _overdeck_gh_refuse_text ;; esac ;;
          api:*)
            _ogt_path="\\$(_overdeck_gh_api_path)"
            case "\\$_ogt_path" in
              */graphql/)
                case "\\$(_overdeck_gh_api_query "\\$@")" in
                  *overdeck-unreadable-body*) _overdeck_gh_refuse_text ;;
                  *mutation*) ;;
                  *body*) _overdeck_gh_refuse_text ;;
                esac
                return 0 ;;
            esac
            [ "\\$(_overdeck_gh_api_method "\\$@")" = GET ] || return 0
            case "\\$_ogt_path" in
              */repos/*/*/contents/*|*/repos/*/*/git/*|*/repos/*/*/compare/*|*/repos/*/*/branches/*|*/repos/*/*/actions/*) ;;
              */comments/*|*/reviews/*|*/timeline/*|*/discussions/*) _overdeck_gh_refuse_text ;;
              */issues/[0-9]*/labels/*|*/issues/[0-9]*/assignees/*|*/issues/[0-9]*/events/*|*/issues/[0-9]*/reactions/*) ;;
              */issues/*|*/events/*) _overdeck_gh_refuse_text ;;
            esac ;;
        esac
      }
      if [ "\\$OVERDECK_GH_METERED" != "1" ]; then _overdeck_gh_check_review_read "\\$@"; fi
      _overdeck_gh_alias_hit() {
        GH_NO_UPDATE_NOTIFIER=1 "\\$_OVERDECK_REAL_GH" alias list </dev/null 2>/dev/null | tr -d '\\042\\047\\134' | while IFS= read -r _oga_line; do
          case "\\$_oga_line" in "co: pr checkout"|" "*) continue ;; esac
          set -f; set -- \\\${_oga_line%%:*}
          case "\\$*" in
            "\\$_overdeck_gh_cmd"|"\\$_overdeck_gh_cmd \\$_overdeck_gh_sub"|"\\$_overdeck_gh_cmd \\$_overdeck_gh_sub "*) printf '%s' "\\$*"; break ;;
          esac
        done
      }
      if [ -n "\\$_overdeck_gh_cmd" ] && [ "\\$_overdeck_gh_cmd" != api ]; then
        _oga_hit="\\$(_overdeck_gh_alias_hit)"
        if [ -n "\\$_oga_hit" ]; then
          echo "Overdeck refused gh: '\\$_oga_hit' is a gh alias, and an alias can hide a command agents may not run. Run the command it stands for (see: gh alias list)." >&2
          exit 1
        fi
      fi
      _overdeck_gh_refuse() {
        echo "Overdeck refused gh: '\\$1' is an operator grant label (released, auto-merge, hold-for-uat, vetoed). Only the operator adds or removes it. Ask the operator instead of changing it." >&2
        exit 1
      }
      _overdeck_gh_refuse_unseen() {
        echo "Overdeck refused gh: \\$1, so it could change an operator grant label (released, auto-merge, hold-for-uat, vetoed). \\$2" >&2
        exit 1
      }
      _overdeck_gh_grant_in() {
        _og_list="\\$(printf '%s' "\\$1" | tr -d '[:space:]\\042' | tr '[:upper:]' '[:lower:]')"
        _og_ifs="\\$IFS"; IFS=','
        for _og_v in \\$_og_list; do
          case "\\$_og_v" in
            released|auto-merge|hold-for-uat|vetoed) IFS="\\$_og_ifs"; printf '%s\\n' "\\$_og_v"; return 0 ;;
          esac
        done
        IFS="\\$_og_ifs"
        return 1
      }
      case "\\$_overdeck_gh_cmd:\\$_overdeck_gh_sub" in
        issue:edit|issue:create|issue:new|pr:edit|pr:create|pr:new)
          _og_next=0
          for _og_arg in "\\$@"; do
            if [ "\\$_og_next" = 1 ]; then
              _og_next=0
              _og_hit="\\$(_overdeck_gh_grant_in "\\$_og_arg")" && _overdeck_gh_refuse "\\$_og_hit"
              continue
            fi
            while :; do case "\\$_og_arg" in -[defw]?*) _og_arg="-\\\${_og_arg#-?}" ;; *) break ;; esac; done
            case "\\$_og_arg" in
              --add-label|--remove-label|--label|-l) _og_next=1 ;;
              --add-label=*|--remove-label=*|--label=*)
                _og_hit="\\$(_overdeck_gh_grant_in "\\\${_og_arg#*=}")" && _overdeck_gh_refuse "\\$_og_hit" ;;
              -l?*)
                _og_v="\\\${_og_arg#-l}"; _og_v="\\\${_og_v#=}"
                _og_hit="\\$(_overdeck_gh_grant_in "\\$_og_v")" && _overdeck_gh_refuse "\\$_og_hit" ;;
              --recover|--recover=*)
                _overdeck_gh_refuse_unseen "a --recover file can carry labels" "Pass the title, body and labels as flags instead." ;;
            esac
          done
          ;;
        label:edit|label:delete)
          _og_next=0
          for _og_arg in "\\$@"; do
            if [ "\\$_og_next" = 1 ]; then _og_next=0; continue; fi
            case "\\$_og_arg" in
              -d|--description|-c|--color|-R|--repo) _og_next=1; continue ;;
              --name=*) _og_arg="\\\${_og_arg#--name=}" ;;
              -n?*) _og_arg="\\\${_og_arg#-n}"; _og_arg="\\\${_og_arg#=}" ;;
            esac
            _og_hit="\\$(_overdeck_gh_grant_in "\\$_og_arg")" && _overdeck_gh_refuse "\\$_og_hit"
          done
          ;;
        api:*)
          _og_method="\\$(_overdeck_gh_api_method "\\$@")"
          if [ "\\$_og_method" != GET ]; then
            _og_hit=""; _og_set=0
            _og_path="\\$(_overdeck_gh_api_path)"
            case "\\$_og_path" in
              */labels/?*)
                _og_v="\\\${_og_path##*/labels/}"
                _og_hit="\\$(_overdeck_gh_grant_in "\\\${_og_v%%/*}")" ;;
            esac
            for _og_arg in "\\$@"; do
              case "\\$_og_arg" in *=*) ;; *) continue ;; esac
              _og_low="\\$(_overdeck_gh_api_field "\\$_og_arg" | tr '[:upper:]' '[:lower:]')"
              case "\\\${_og_low%%=*}" in
                *labels*|new_name)
                  _og_set=1
                  case "\\\${_og_low#*=}" in
                    *released*) _og_hit=released ;;
                    *auto-merge*) _og_hit=auto-merge ;;
                    *hold-for-uat*) _og_hit=hold-for-uat ;;
                    *vetoed*) _og_hit=vetoed ;;
                  esac
                  ;;
              esac
            done
            [ -z "\\$_og_hit" ] || _overdeck_gh_refuse "\\$_og_hit"
            _og_kind=""
            case "\\$_og_path" in
              */graphql/) _og_kind=graphql ;;
              */labels/*) _og_kind=rest ;;
              */issues/*/?*/) ;;
              */issues/*) _og_kind=rest ;;
            esac
            if [ -n "\\$_og_kind" ]; then
              _og_files="\\$(_overdeck_gh_api_files "\\$@")"
              case "\\$_og_files" in
                *overdeck-unreadable-body*)
                  _overdeck_gh_refuse_unseen "the shim cannot read this request's body" "Pass it as fields, or with --input and a regular file." ;;
              esac
              if [ "\\$_og_kind" = graphql ]; then
                case "\\$(_overdeck_gh_api_query "\\$@")" in
                  *addLabelsToLabelable*|*removeLabelsFromLabelable*|*clearLabelsFromLabelable*|*updateLabel*|*deleteLabel*|*labelIds*)
                    _overdeck_gh_refuse_unseen "a GraphQL label write names the label by id" "Use gh issue edit or gh pr edit with --add-label or --remove-label." ;;
                esac
              else
                case "\\$(printf '%s' "\\$_og_files" | tr '[:upper:]' '[:lower:]')" in
                  *'"released"'*) _overdeck_gh_refuse released ;;
                  *'"auto-merge"'*) _overdeck_gh_refuse auto-merge ;;
                  *'"hold-for-uat"'*) _overdeck_gh_refuse hold-for-uat ;;
                  *'"vetoed"'*) _overdeck_gh_refuse vetoed ;;
                  *'"labels"'*) _og_set=1 ;;
                esac
                case "\\$_og_method:\\$_og_path" in
                  PUT:*/issues/*/labels/|DELETE:*/issues/*/labels/) _og_set=2 ;;
                  PATCH:*/labels/*) ;;
                  PATCH:*) [ "\\$_og_set" = 0 ] || _og_set=2 ;;
                esac
                [ "\\$_og_set" != 2 ] ||
                  _overdeck_gh_refuse_unseen "this call replaces every label on the issue" "Use gh issue edit or gh pr edit with --add-label or --remove-label."
              fi
            fi
          fi
          ;;
      esac
      _overdeck_gh_refuse_op() {
        echo "Overdeck refused gh \\$1: only the operator and the merge role may \\$2. Ask the operator instead." >&2
        exit 1
      }
      case "\\$_overdeck_gh_cmd:\\$_overdeck_gh_sub" in
        release:*) _overdeck_gh_refuse_op release "publish, edit or delete releases" ;;
        pr:merge) _overdeck_gh_refuse_op "pr merge" "merge pull requests" ;;
        repo:delete) _overdeck_gh_refuse_op "repo delete" "delete repositories" ;;
        api:*)
          _ogd_method="\\$(_overdeck_gh_api_method "\\$@")"
          [ "\\$_ogd_method" = DELETE ] && _overdeck_gh_refuse_op "api DELETE" "send DELETE requests to the GitHub API"
          if [ "\\$_ogd_method" != GET ]; then
            case "\\$(_overdeck_gh_api_path)" in
              */graphql/)
                case "\\$(_overdeck_gh_api_query "\\$@")" in
                  *mergePullRequest*|*enablePullRequestAutoMerge*|*enqueuePullRequest*|*mergeBranch*)
                    _overdeck_gh_refuse_op "api graphql" "merge pull requests" ;;
                esac ;;
              */contents/*|*/git/*) ;;
              */pulls/*/merge/*|*/merges/) _overdeck_gh_refuse_op "api merge" "merge pull requests" ;;
              */repos/*/*/releases/*|*/repositories/*/releases/*) _overdeck_gh_refuse_op "api releases" "publish, edit or delete releases" ;;
            esac
          fi ;;
      esac
      _overdeck_gh_refuse_watch() {
        echo "Overdeck: gh \\$1 polls GitHub every few seconds and is refused. Use: pan pr wait <pr> --until checks   (or: pan ci wait <branch> --commit <sha>). It waits on webhooks without polling." >&2
        exit 1
      }
      case "\\$_overdeck_gh_cmd \\$_overdeck_gh_sub" in
        "run watch") _overdeck_gh_refuse_watch "run watch" ;;
        "pr checks")
          for _ogw_arg in "\\$@"; do
            case "\\$_ogw_arg" in --watch|--watch=*) _overdeck_gh_refuse_watch "pr checks --watch" ;; esac
          done ;;
      esac
      _overdeck_gh_is_read() {
        case "\\$_overdeck_gh_cmd \\$_overdeck_gh_sub" in
          "pr view"|"pr checks"|"pr list"|"pr status"|"run list") return 0 ;;
          "run view")
            for _ogr_arg in "\\$@"; do
              case "\\$_ogr_arg" in --log|--log=*|--log-failed|--log-failed=*) return 1 ;; esac
            done
            return 0 ;;
          "api graphql"|"api /graphql")
            _ogr_query=0; _ogr_next=0
            for _ogr_arg in "\\$@"; do
              if [ "\\$_ogr_next" = 1 ]; then
                _ogr_next=0; _ogr_field="\\$_ogr_arg"
              else
                case "\\$_ogr_arg" in
                  -f|-F|--field|--raw-field) _ogr_next=1; continue ;;
                  -f?*|-F?*) _ogr_field="\\\${_ogr_arg#-?}"; _ogr_field="\\\${_ogr_field#=}" ;;
                  --field=*|--raw-field=*) _ogr_field="\\\${_ogr_arg#*=}" ;;
                  *) continue ;;
                esac
              fi
              case "\\$_ogr_field" in
                query=@*|query=*mutation*) return 1 ;;
                query=?*) _ogr_query=1 ;;
              esac
            done
            [ "\\$_ogr_query" = 1 ] ;;
          "api "*/logs|"api "*/logs[?]*) return 1 ;;
          "api "?*) [ "\\$(_overdeck_gh_api_method "\\$@")" = GET ] ;;
          *) return 1 ;;
        esac
      }
      if [ "\\$OVERDECK_GH_METERED" != "1" ] && _overdeck_gh_is_read "\\$@"; then
        _ogr_key="\\$(printf '%s\\0' "\\$PWD" "\\$@" | cksum 2>/dev/null | cut -d' ' -f1)"
        _ogr_now="\\$(date +%s 2>/dev/null)"
        case "\\$_ogr_key:\\$_ogr_now" in
          :*|*:|*[!0-9:]*) ;;
          *)
            for _ogr_dir in '<OVERDECK_HOME>/agents/spec-123/git-guard/gh-stamps' '<OVERDECK_HOME>/tmp/gh-stamps/spec-123'; do
              _ogr_last="\\$(cat "\\$_ogr_dir/\\$_ogr_key" 2>/dev/null)"
              case "\\$_ogr_last" in ''|0*|*[!0-9]*) _ogr_last=0 ;; esac
              _ogr_age=\\$((_ogr_now - _ogr_last))
              if [ "\\$_ogr_age" -ge 0 ] && [ "\\$_ogr_age" -lt 30 ]; then
                echo "Overdeck: the same gh read ran less than 30 s ago. To wait for a PR, run: pan pr wait <pr> --until checks|review|merged|mergeable. For CI: pan ci wait <branch> --commit <sha>." >&2
                exit 1
              fi
              [ -d "\\$_ogr_dir" ] || mkdir -p "\\$_ogr_dir" 2>/dev/null
              { printf '%s\\n' "\\$_ogr_now" > "\\$_ogr_dir/\\$_ogr_key"; } 2>/dev/null && break
            done ;;
        esac
      fi
      _overdeck_gh_is_served() {
        for _ogd_arg in "\\$@"; do case "\\$_ogd_arg" in --web|--web=*|-w|--input|--input=*|*=@-) return 1 ;; esac; done
        case "\\$_overdeck_gh_cmd \\$_overdeck_gh_sub" in
          "issue view"|"issue list"|"repo view"|"release view"|"release list"|"label list") return 0 ;;
        esac
        _overdeck_gh_is_read "\\$@"
      }
      _ogd_use=1
      _overdeck_gh_is_served "\\$@" || { _ogd_use=0; [ "\\$_overdeck_gh_cmd \\$_overdeck_gh_sub" = "run view" ] || touch '<OVERDECK_HOME>/agents/spec-123/git-guard/last-write' 2>/dev/null; }
      [ -z "\\$GH_TOKEN\\$GITHUB_TOKEN\\$GH_HOST\\$GH_REPO\\$GH_CONFIG_DIR\\$GH_DEBUG\\$GH_ENTERPRISE_TOKEN\\$GITHUB_ENTERPRISE_TOKEN" ] || _ogd_use=0
      [ "\\$OVERDECK_GH_METERED" != "1" ] && [ ! -t 1 ] || _ogd_use=0
      if [ "\\$_ogd_use" = 1 ] && [ -S '<OVERDECK_HOME>/sockets/github.sock' ] && _ogd_out="\\$(mktemp '<OVERDECK_HOME>/agents/spec-123/git-guard'/gh-out.XXXXXX 2>/dev/null)" && _ogd_err="\\$(mktemp '<OVERDECK_HOME>/agents/spec-123/git-guard'/gh-out.XXXXXX 2>/dev/null)"; then
        _ogd_mode=kept
        [ -e '<OVERDECK_HOME>/agents/spec-123/git-guard/last-write' ] && [ -z "\\$(find '<OVERDECK_HOME>/agents/spec-123/git-guard/last-write' -mmin +15 2>/dev/null)" ] && _ogd_mode=fresh
        rm -f '<OVERDECK_HOME>/github-quota/asks/spec-123' 2>/dev/null
        GH_CONFIG_DIR='<OVERDECK_HOME>/agents/spec-123/git-guard/gh-config' GH_NO_UPDATE_NOTIFIER=1 GH_TOKEN="overdeck.spec-123.\\$_ogd_mode" "\\$_OVERDECK_REAL_GH" "\\$@" > "\\$_ogd_out" 2> "\\$_ogd_err"
        _ogd_code=\\$?
        if [ "\\$_ogd_code" -eq 0 ] || ! grep -qE 'overdeck-ask-directly|dial unix|read unix|write unix|unexpected EOF|https://api[.]github[.]com/[^ ]*: EOF|known GitHub host|gh auth login' "\\$_ogd_err" 2>/dev/null; then
          cat "\\$_ogd_out"
          cat "\\$_ogd_err" >&2
          _ogd_age="\\$(cat '<OVERDECK_HOME>/github-quota/asks/spec-123' 2>/dev/null)"
          case "\\$_ogd_age" in ''|*[!0-9]*) ;; *) echo "Overdeck: GitHub answered this \\$_ogd_age s ago." >&2 ;; esac
          rm -f "\\$_ogd_out" "\\$_ogd_err" '<OVERDECK_HOME>/github-quota/asks/spec-123' 2>/dev/null
          exit "\\$_ogd_code"
        fi
        rm -f "\\$_ogd_out" "\\$_ogd_err"
      fi
      _overdeck_gh_op="\\$_overdeck_gh_cmd"
      case "\\$_overdeck_gh_cmd:\\$_overdeck_gh_sub" in
        api:*|*:) ;;
        *)
          case "\\$_overdeck_gh_sub" in
            *[!A-Za-z0-9_-]*) ;;
            *) _overdeck_gh_op="\\$_overdeck_gh_cmd \\$_overdeck_gh_sub" ;;
          esac ;;
      esac
      case "\\$_overdeck_gh_cmd" in *[!A-Za-z0-9_-]*) _overdeck_gh_op="" ;; esac
      _overdeck_gh_family=other
      case "\\$_overdeck_gh_cmd" in
        run|workflow) _overdeck_gh_family=actions ;;
        search) _overdeck_gh_family=search ;;
        pr|issue|repo|release) _overdeck_gh_family=graphql ;;
        api)
          _ogf_path="\\\${_overdeck_gh_sub%%[?#]*}"
          case "\\$_ogf_path" in http://*|https://*) _ogf_path="\\\${_ogf_path#*://}"; _ogf_path="\\\${_ogf_path#*/}" ;; esac
          case "/\\\${_ogf_path#/}" in
            /) ;;
            /graphql) _overdeck_gh_family=graphql ;;
            */actions|*/actions/*) _overdeck_gh_family=actions ;;
            */check-runs|*/check-runs/*|*/check-suites|*/check-suites/*|*/status|*/status/*|*/statuses|*/statuses/*) _overdeck_gh_family=checks ;;
            /search/*) _overdeck_gh_family=search ;;
            *) _overdeck_gh_family=core ;;
          esac ;;
      esac
      case "\\$_overdeck_gh_family" in graphql|other) _overdeck_gh_bucket=graphql ;; *) _overdeck_gh_bucket=rest ;; esac
      if [ "\\$OVERDECK_GH_METERED" != "1" ]; then
      _ogl_line="\\$(printf '{"ts":"%s","pid":%s,"kind":"call","caller":"agent","agent":"%s","pool":"user","bucket":"%s","cost":1,"estimated":true,"outcome":"unknown","op":"%s","family":"%s"}' "\\$(date -u +%Y-%m-%dT%H:%M:%SZ)" "\\$\\$" 'spec-123' "\\$_overdeck_gh_bucket" "\\$_overdeck_gh_op" "\\$_overdeck_gh_family")"
      _ogl_file="ledger-\\$(date -u +%Y%m%d%H).jsonl"
      for _ogl_dir in '<OVERDECK_HOME>/github-quota' '<OVERDECK_HOME>/agent-caches/agent/spec-123/github-quota'; do
        [ -d "\\$_ogl_dir" ] || mkdir -p "\\$_ogl_dir" 2>/dev/null
        { printf '%s\\n' "\\$_ogl_line" >> "\\$_ogl_dir/\\$_ogl_file"; } 2>/dev/null && break
      done
      fi
      exec "\\$_OVERDECK_REAL_GH" "\\$@"
      EOF
      chmod 0755 '<OVERDECK_HOME>/agents/spec-123/git-guard/gh'
      fi
      export PATH="<OVERDECK_HOME>/agents/spec-123/git-guard:$PATH"
      if [ -f '<PACKAGE_ROOT>/dist/cli/index.js' ] && mkdir -p '<OVERDECK_HOME>/cli-bin' 2>/dev/null \\
        && cat > '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ <<'OVERDECK_PAN_SHIM'
      #!/bin/sh
      exec '<NODE>' '<PACKAGE_ROOT>/dist/cli/index.js' "$@"
      OVERDECK_PAN_SHIM
      then
        if chmod 0755 '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ && cp -p '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ \\
          && mv -f '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck && mv -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/pan; then
          export PATH='<OVERDECK_HOME>/cli-bin':"$PATH"
        fi
        rm -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ 2>/dev/null
      fi
      { mkdir -p '<OVERDECK_HOME>/launch/spec-123' && : > '<OVERDECK_HOME>/launch/spec-123/launched-skills.json'; } 2>/dev/null || true
      { mkdir -p '<OVERDECK_HOME>/launch/spec-123' && : > '<OVERDECK_HOME>/launch/spec-123/available-skills.md'; } 2>/dev/null || true
      if ! PAN_SKILL_SETTINGS="$(pan skills launch-settings --harness claude-code --cwd '/workspace/project' --issue 'PAN-824' --role review --plugin-link '<OVERDECK_HOME>/launch/spec-123/skill-packs' --launch-record '<OVERDECK_HOME>/launch/spec-123/launched-skills.json')"; then echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS=''; fi
      case "$PAN_SKILL_SETTINGS" in ''|'{'*'}') ;; *) echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS='' ;; esac
      if [ -d '<OVERDECK_HOME>/launch/spec-123/skill-packs' ]; then PAN_SKILL_PLUGIN_DIR='<OVERDECK_HOME>/launch/spec-123/skill-packs'; else PAN_SKILL_PLUGIN_DIR=''; fi
      if [ -f '<OVERDECK_HOME>/launch/spec-123/deft.env' ]; then while IFS= read -r PAN_DEFT_LINE; do case "$PAN_DEFT_LINE" in DEFT_DIRECTIVE_DISABLE=1) export DEFT_DIRECTIVE_DISABLE=1 ;; DEFT_ORCHESTRATOR=overdeck) export DEFT_ORCHESTRATOR=overdeck ;; DEFT_RUN_SUMMARY_PATH=overdeck) export DEFT_RUN_SUMMARY_PATH='/workspace/project/.overdeck/deft-run-summary.jsonl' ;; esac; done < '<OVERDECK_HOME>/launch/spec-123/deft.env'; fi
      cd -- '/workspace/project'
      unset ANTHROPIC_API_KEY
      unset ANTHROPIC_BASE_URL
      unset ANTHROPIC_AUTH_TOKEN
      unset OPENAI_API_KEY
      unset GEMINI_API_KEY
      unset API_TIMEOUT_MS
      unset CLAUDE_CODE_API_KEY_HELPER_TTL_MS
      unset CLAUDE_CODE_AUTO_COMPACT_WINDOW
      unset CLAUDE_CODE_MAX_CONTEXT_TOKENS
      export ANTHROPIC_BASE_URL="http://proxy"
      export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1
      export CAVEMAN_DEFAULT_MODE="active"
      IFS=':' read -r -a _overdeck_path_segments <<< "$PATH"
      _overdeck_kept_path=()
      for _overdeck_path_segment in "\${_overdeck_path_segments[@]}"; do
        [[ "$_overdeck_path_segment" == */git-guard ]] || _overdeck_kept_path+=("$_overdeck_path_segment")
      done
      PATH="$(IFS=':'; echo "\${_overdeck_kept_path[*]}")"
      unset _overdeck_path_segments _overdeck_kept_path _overdeck_path_segment
      export PATH="<OVERDECK_HOME>/agents/spec-123/git-guard:$PATH"
      prompt=$(cat '/tmp/prompt.md')
      set -m
      claude --no-chrome \${PAN_SKILL_SETTINGS:+--settings "$PAN_SKILL_SETTINGS"} \${PAN_SKILL_PLUGIN_DIR:+--plugin-dir "$PAN_SKILL_PLUGIN_DIR"} --dangerously-skip-permissions --permission-mode bypassPermissions --session-id 'sess-abc' --model 'claude-sonnet-4-6' "$prompt"
      exit $?
      "
    `);
  });

  it('supports prompt files on stdin for headless launchers', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'review',
      promptFile: '/tmp/prompt.md',
      promptFileMode: 'stdin',
      baseCommand: 'claude --print --dangerously-skip-permissions --permission-mode bypassPermissions --model claude-sonnet-4-6',
      sessionId: 'sess-abc',
    });

    expect(script).not.toContain('prompt=$(cat');
    expect(script).toContain("set -m\nclaude --print --dangerously-skip-permissions --permission-mode bypassPermissions --model claude-sonnet-4-6 --no-chrome ${PAN_SKILL_SETTINGS:+--settings \"$PAN_SKILL_SETTINGS\"} ${PAN_SKILL_PLUGIN_DIR:+--plugin-dir \"$PAN_SKILL_PLUGIN_DIR\"} --session-id 'sess-abc' < '/tmp/prompt.md'");
  });

  it('sends only the errors of the harness to the file of a host (PAN-8476)', () => {
    const config = { ...DEFAULT_CONFIG, spawnMode: 'conversation' as const, harness: 'codex' as const, codexMode: 'app-server' as const, codexEffort: 'high' };
    const lines = generateLauncherScript({ ...config, stderrFile: '/home/it\'s me/launch-stderr.log' }).split('\n');
    const at = lines.indexOf("exec 2>'/home/it'\\''s me/launch-stderr.log'");
    expect(at).toBeGreaterThan(-1);
    expect(lines.findIndex((line) => line.includes('codex-app-server-host.js'))).toBeGreaterThan(at);
    expect(generateLauncherScript(config)).not.toContain('exec 2>');
  });

  it('review sub-role launcher owns the synthesis signal (PAN-977)', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'review',
      promptFile: '/agents/agent-pan-1-review-security/initial-prompt.md',
      promptFileMode: 'stdin',
      trapHup: true,
      baseCommand: 'claude --print --dangerously-skip-permissions --permission-mode bypassPermissions --model gpt-5.5',
      sessionId: 'sess-rev',
      reviewSignal: {
        agentId: 'agent-pan-1-review-security',
        synthesisAgentId: 'agent-pan-1-review',
        subRole: 'security',
        outputPath: '/agents/agent-pan-1-review-security/review-security.md',
        signalMarkerPath: '/agents/agent-pan-1-review-security/reviewer-signaled',
        launcherPidPath: '/agents/agent-pan-1-review-security/reviewer-launcher.pid',
        timeoutSeconds: 1800,
      },
    });

    // NOT exec — the launcher's bash process must outlive claude so it can
    // signal synthesis deterministically on exit.
    expect(script).not.toContain('exec claude');
    // HUP-immune: the launcher survives the tmux session being reaped.
    expect(script).toContain("trap '' HUP");
    // Writes its own pid for Deacon's liveness check, removes it after signaling.
    expect(script).toContain("echo $$ > '/agents/agent-pan-1-review-security/reviewer-launcher.pid'");
    expect(script).toContain("timeout 1800 claude --print");
    expect(script).toContain("--session-id 'sess-rev' < '/agents/agent-pan-1-review-security/initial-prompt.md'");
    expect(script).toContain('CLAUDE_EXIT=$?');
    expect(script).toContain('if [ "$CLAUDE_EXIT" = "124" ]; then');
    expect(script).toContain('pan tell \'agent-pan-1-review\' "REVIEWER_TIMEOUT security reviewer exceeded 1800s deadline" || true');
    expect(script).toContain('elif [ -s \'/agents/agent-pan-1-review-security/review-security.md\' ]; then');
    expect(script).toContain('pan tell \'agent-pan-1-review\' "REVIEWER_READY security /agents/agent-pan-1-review-security/review-security.md" || true');
    expect(script).toContain('pan tell \'agent-pan-1-review\' "REVIEWER_FAILED security reviewer exited (code $CLAUDE_EXIT) without writing report" || true');
    // PAN-3848 (W26, FR-21): the launcher writes the reviewer's stopped state on
    // exit — after the signal `fi`, before the signal-marker touch. PAN-3848
    // (F5): the write is retried, never swallowed with `|| true`.
    const fiIndex = script.indexOf('pan tell \'agent-pan-1-review\' "REVIEWER_FAILED');
    const exitLineIndex = script.indexOf('pan admin agents exited \'agent-pan-1-review-security\' --code "$CLAUDE_EXIT"');
    const touchIndex = script.indexOf("touch '/agents/agent-pan-1-review-security/reviewer-signaled'");
    expect(exitLineIndex).toBeGreaterThan(-1);
    expect(exitLineIndex).toBeGreaterThan(fiIndex);
    expect(exitLineIndex).toBeLessThan(touchIndex);
    expect(script).toContain('for PAN_EXIT_ATTEMPT in 1 2 3; do');
    expect(script).not.toContain('pan admin agents exited \'agent-pan-1-review-security\' --code "$CLAUDE_EXIT" || true');
    expect(script).toContain("touch '/agents/agent-pan-1-review-security/reviewer-signaled'");
    expect(script).toContain("rm -f '/agents/agent-pan-1-review-security/reviewer-launcher.pid'");
  });

  it('work role identity prompt launch', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      workingDir: '/workspace/project',
      unsetProviderEnv: true,
      providerExports: 'export ANTHROPIC_BASE_URL="http://proxy"',
      promptFile: '/tmp/identity.md',
      baseCommand: 'claude',
      permissionFlags: ['--dangerously-skip-permissions', '--permission-mode', 'bypassPermissions'],
      sessionId: 'sess-xyz',
      model: 'claude-sonnet-4-6',
    });
    expect(normalize(script)).toMatchInlineSnapshot(`
      "#!/bin/bash
      export PATH='<OVERDECK_HOME>/tools/bin':"$PATH"
      export OVERDECK_HOST_TMUX="$TMUX" OVERDECK_HOST_TMUX_PANE="$TMUX_PANE"
      export OVERDECK_LAUNCH_ID="$$-$RANDOM"
      unset TMUX TMUX_PANE STY
      export OVERDECK_HOME='<OVERDECK_HOME>'
      mkdir -p '<OVERDECK_HOME>/tmp' && chmod 700 '<OVERDECK_HOME>/tmp' && export CLAUDE_CODE_TMPDIR='<OVERDECK_HOME>/tmp'
      command -v mkcert >/dev/null 2>&1 && export NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"
      export SKIP_DOCS_INDEX=1
      if [ -f '<PACKAGE_ROOT>/dist/cli/index.js' ] && mkdir -p '<OVERDECK_HOME>/cli-bin' 2>/dev/null \\
        && cat > '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ <<'OVERDECK_PAN_SHIM'
      #!/bin/sh
      exec '<NODE>' '<PACKAGE_ROOT>/dist/cli/index.js' "$@"
      OVERDECK_PAN_SHIM
      then
        if chmod 0755 '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ && cp -p '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ \\
          && mv -f '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck && mv -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/pan; then
          export PATH='<OVERDECK_HOME>/cli-bin':"$PATH"
        fi
        rm -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ 2>/dev/null
      fi
      { mkdir -p '<OVERDECK_HOME>/launch/sess-xyz' && : > '<OVERDECK_HOME>/launch/sess-xyz/launched-skills.json'; } 2>/dev/null || true
      { mkdir -p '<OVERDECK_HOME>/launch/sess-xyz' && : > '<OVERDECK_HOME>/launch/sess-xyz/available-skills.md'; } 2>/dev/null || true
      if ! PAN_SKILL_SETTINGS="$(pan skills launch-settings --harness claude-code --cwd '/workspace/project' --role work --plugin-link '<OVERDECK_HOME>/launch/sess-xyz/skill-packs' --launch-record '<OVERDECK_HOME>/launch/sess-xyz/launched-skills.json')"; then echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS=''; fi
      case "$PAN_SKILL_SETTINGS" in ''|'{'*'}') ;; *) echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS='' ;; esac
      if [ -d '<OVERDECK_HOME>/launch/sess-xyz/skill-packs' ]; then PAN_SKILL_PLUGIN_DIR='<OVERDECK_HOME>/launch/sess-xyz/skill-packs'; else PAN_SKILL_PLUGIN_DIR=''; fi
      if [ -f '<OVERDECK_HOME>/launch/sess-xyz/deft.env' ]; then while IFS= read -r PAN_DEFT_LINE; do case "$PAN_DEFT_LINE" in DEFT_DIRECTIVE_DISABLE=1) export DEFT_DIRECTIVE_DISABLE=1 ;; DEFT_ORCHESTRATOR=overdeck) export DEFT_ORCHESTRATOR=overdeck ;; DEFT_RUN_SUMMARY_PATH=overdeck) export DEFT_RUN_SUMMARY_PATH='/workspace/project/.overdeck/deft-run-summary.jsonl' ;; esac; done < '<OVERDECK_HOME>/launch/sess-xyz/deft.env'; fi
      cd -- '/workspace/project'
      unset ANTHROPIC_API_KEY
      unset ANTHROPIC_BASE_URL
      unset ANTHROPIC_AUTH_TOKEN
      unset OPENAI_API_KEY
      unset GEMINI_API_KEY
      unset API_TIMEOUT_MS
      unset CLAUDE_CODE_API_KEY_HELPER_TTL_MS
      unset CLAUDE_CODE_AUTO_COMPACT_WINDOW
      unset CLAUDE_CODE_MAX_CONTEXT_TOKENS
      export ANTHROPIC_BASE_URL="http://proxy"
      export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1
      prompt=$(cat '/tmp/identity.md')
      set -m
      claude --no-chrome \${PAN_SKILL_SETTINGS:+--settings "$PAN_SKILL_SETTINGS"} \${PAN_SKILL_PLUGIN_DIR:+--plugin-dir "$PAN_SKILL_PLUGIN_DIR"} --dangerously-skip-permissions --permission-mode bypassPermissions --session-id 'sess-xyz' --model 'claude-sonnet-4-6' "$prompt"
      exit $?
      "
    `);
  });

  it('review agent', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'review',
      workingDir: '/workspace/project',
      setPipefail: true,
      unsetOverdeckEnv: true,
      providerExports: 'export ANTHROPIC_BASE_URL="http://proxy"',
      baseCommand: 'claude --dangerously-skip-permissions --permission-mode bypassPermissions --model claude-sonnet-4-6',
    });
    expect(normalize(script)).toMatchInlineSnapshot(`
      "#!/bin/bash
      export PATH='<OVERDECK_HOME>/tools/bin':"$PATH"
      export OVERDECK_HOST_TMUX="$TMUX" OVERDECK_HOST_TMUX_PANE="$TMUX_PANE"
      export OVERDECK_LAUNCH_ID="$$-$RANDOM"
      unset TMUX TMUX_PANE STY
      export OVERDECK_HOME='<OVERDECK_HOME>'
      mkdir -p '<OVERDECK_HOME>/tmp' && chmod 700 '<OVERDECK_HOME>/tmp' && export CLAUDE_CODE_TMPDIR='<OVERDECK_HOME>/tmp'
      set -o pipefail
      command -v mkcert >/dev/null 2>&1 && export NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"
      export SKIP_DOCS_INDEX=1
      if [ -f '<PACKAGE_ROOT>/dist/cli/index.js' ] && mkdir -p '<OVERDECK_HOME>/cli-bin' 2>/dev/null \\
        && cat > '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ <<'OVERDECK_PAN_SHIM'
      #!/bin/sh
      exec '<NODE>' '<PACKAGE_ROOT>/dist/cli/index.js' "$@"
      OVERDECK_PAN_SHIM
      then
        if chmod 0755 '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ && cp -p '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ \\
          && mv -f '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck && mv -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/pan; then
          export PATH='<OVERDECK_HOME>/cli-bin':"$PATH"
        fi
        rm -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ 2>/dev/null
      fi
      if ! PAN_SKILL_SETTINGS="$(pan skills launch-settings --harness claude-code --cwd '/workspace/project' --role review)"; then echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS=''; fi
      case "$PAN_SKILL_SETTINGS" in ''|'{'*'}') ;; *) echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS='' ;; esac
      cd -- '/workspace/project'
      export ANTHROPIC_BASE_URL="http://proxy"
      export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1
      unset OVERDECK_AGENT_ID OVERDECK_ISSUE_ID OVERDECK_SESSION_TYPE
      set -m
      claude --dangerously-skip-permissions --permission-mode bypassPermissions --model claude-sonnet-4-6 --no-chrome \${PAN_SKILL_SETTINGS:+--settings "$PAN_SKILL_SETTINGS"}
      exit $?
      "
    `);
  });

  it('conversation panel (new session)', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      spawnMode: 'conversation',
      workingDir: '/workspace/project',
      setTerminalEnv: true,
      overdeckEnv: { issueId: 'PAN-824' },
      extraEnvExports: ['export ANTHROPIC_BASE_URL="http://proxy"'],
      trapHup: true,
      baseCommand: 'claude',
      sessionId: 'sess-conv',
      extraArgs: '--effort "high"',
      keepAlive: true,
    });
    expect(normalize(script)).toMatchInlineSnapshot(`
      "#!/bin/bash
      export PATH='<OVERDECK_HOME>/tools/bin':"$PATH"
      export OVERDECK_HOST_TMUX="$TMUX" OVERDECK_HOST_TMUX_PANE="$TMUX_PANE"
      export OVERDECK_LAUNCH_ID="$$-$RANDOM"
      unset TMUX TMUX_PANE STY
      export OVERDECK_HOME='<OVERDECK_HOME>'
      mkdir -p '<OVERDECK_HOME>/tmp' && chmod 700 '<OVERDECK_HOME>/tmp' && export CLAUDE_CODE_TMPDIR='<OVERDECK_HOME>/tmp'
      command -v mkcert >/dev/null 2>&1 && export NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"
      export SKIP_DOCS_INDEX=1
      export TERM=xterm-256color
      export COLORTERM=truecolor
      export LANG=C.UTF-8
      export LC_ALL=C.UTF-8
      export COLORFGBG='15;0'
      export OVERDECK_ISSUE_ID='PAN-824'
      export ANTHROPIC_BASE_URL="http://proxy"
      if [ -f '<PACKAGE_ROOT>/dist/cli/index.js' ] && mkdir -p '<OVERDECK_HOME>/cli-bin' 2>/dev/null \\
        && cat > '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ <<'OVERDECK_PAN_SHIM'
      #!/bin/sh
      exec '<NODE>' '<PACKAGE_ROOT>/dist/cli/index.js' "$@"
      OVERDECK_PAN_SHIM
      then
        if chmod 0755 '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ && cp -p '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ \\
          && mv -f '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck && mv -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/pan; then
          export PATH='<OVERDECK_HOME>/cli-bin':"$PATH"
        fi
        rm -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ 2>/dev/null
      fi
      { mkdir -p '<OVERDECK_HOME>/launch/sess-conv' && : > '<OVERDECK_HOME>/launch/sess-conv/launched-skills.json'; } 2>/dev/null || true
      { mkdir -p '<OVERDECK_HOME>/launch/sess-conv' && : > '<OVERDECK_HOME>/launch/sess-conv/available-skills.md'; } 2>/dev/null || true
      if ! PAN_SKILL_SETTINGS="$(pan skills launch-settings --harness claude-code --cwd '/workspace/project' --issue 'PAN-824' --plugin-link '<OVERDECK_HOME>/launch/sess-conv/skill-packs' --launch-record '<OVERDECK_HOME>/launch/sess-conv/launched-skills.json')"; then echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS=''; fi
      case "$PAN_SKILL_SETTINGS" in ''|'{'*'}') ;; *) echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS='' ;; esac
      if [ -d '<OVERDECK_HOME>/launch/sess-conv/skill-packs' ]; then PAN_SKILL_PLUGIN_DIR='<OVERDECK_HOME>/launch/sess-conv/skill-packs'; else PAN_SKILL_PLUGIN_DIR=''; fi
      if [ -f '<OVERDECK_HOME>/launch/sess-conv/deft.env' ]; then while IFS= read -r PAN_DEFT_LINE; do case "$PAN_DEFT_LINE" in DEFT_DIRECTIVE_DISABLE=1) export DEFT_DIRECTIVE_DISABLE=1 ;; DEFT_ORCHESTRATOR=overdeck) export DEFT_ORCHESTRATOR=overdeck ;; DEFT_RUN_SUMMARY_PATH=overdeck) export DEFT_RUN_SUMMARY_PATH='/workspace/project/.overdeck/deft-run-summary.jsonl' ;; esac; done < '<OVERDECK_HOME>/launch/sess-conv/deft.env'; fi
      cd -- '/workspace/project'
      export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1
      trap '' HUP
      set -m
      claude \${PAN_SKILL_SETTINGS:+--settings "$PAN_SKILL_SETTINGS"} \${PAN_SKILL_PLUGIN_DIR:+--plugin-dir "$PAN_SKILL_PLUGIN_DIR"} --session-id 'sess-conv' --effort "high"
      echo ""
      echo "Conversation session ended. Close this panel or click Resume to start a new session."
      while true; do sleep 60; done
      "
    `);
  });

  it('conversation panel runs Claude Code as its own foreground job and exits with it (Herdr, PAN-3921)', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      spawnMode: 'conversation',
      workingDir: '/workspace/project',
      baseCommand: 'claude',
      sessionId: 'sess-conv',
      keepAlive: false,
      execConversationHarness: true,
    });
    expect(script).toContain("set -m\nclaude ${PAN_SKILL_SETTINGS:+--settings \"$PAN_SKILL_SETTINGS\"} ${PAN_SKILL_PLUGIN_DIR:+--plugin-dir \"$PAN_SKILL_PLUGIN_DIR\"} --session-id 'sess-conv'\nexit $?\n");
    expect(script).not.toContain('exec claude');
    expect(script).not.toContain('while true; do sleep 60; done');
  });

  it('conversation panel (resume)', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      spawnMode: 'conversation',
      workingDir: '/workspace/project',
      setTerminalEnv: true,
      trapHup: true,
      baseCommand: 'claude',
      resumeSessionId: 'sess-resume',
      keepAlive: true,
    });
    expect(normalize(script)).toMatchInlineSnapshot(`
      "#!/bin/bash
      export PATH='<OVERDECK_HOME>/tools/bin':"$PATH"
      export OVERDECK_HOST_TMUX="$TMUX" OVERDECK_HOST_TMUX_PANE="$TMUX_PANE"
      export OVERDECK_LAUNCH_ID="$$-$RANDOM"
      unset TMUX TMUX_PANE STY
      export OVERDECK_HOME='<OVERDECK_HOME>'
      mkdir -p '<OVERDECK_HOME>/tmp' && chmod 700 '<OVERDECK_HOME>/tmp' && export CLAUDE_CODE_TMPDIR='<OVERDECK_HOME>/tmp'
      command -v mkcert >/dev/null 2>&1 && export NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"
      export SKIP_DOCS_INDEX=1
      export TERM=xterm-256color
      export COLORTERM=truecolor
      export LANG=C.UTF-8
      export LC_ALL=C.UTF-8
      export COLORFGBG='15;0'
      if [ -f '<PACKAGE_ROOT>/dist/cli/index.js' ] && mkdir -p '<OVERDECK_HOME>/cli-bin' 2>/dev/null \\
        && cat > '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ <<'OVERDECK_PAN_SHIM'
      #!/bin/sh
      exec '<NODE>' '<PACKAGE_ROOT>/dist/cli/index.js' "$@"
      OVERDECK_PAN_SHIM
      then
        if chmod 0755 '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ && cp -p '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ \\
          && mv -f '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck && mv -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/pan; then
          export PATH='<OVERDECK_HOME>/cli-bin':"$PATH"
        fi
        rm -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ 2>/dev/null
      fi
      if ! PAN_SKILL_SETTINGS="$(pan skills launch-settings --harness claude-code --cwd '/workspace/project')"; then echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS=''; fi
      case "$PAN_SKILL_SETTINGS" in ''|'{'*'}') ;; *) echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS='' ;; esac
      cd -- '/workspace/project'
      export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1
      trap '' HUP
      set -m
      claude \${PAN_SKILL_SETTINGS:+--settings "$PAN_SKILL_SETTINGS"} --resume 'sess-resume'
      echo ""
      echo "Conversation session ended. Close this panel or click Resume to start a new session."
      while true; do sleep 60; done
      "
    `);
  });

  it('remote agent', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      spawnMode: 'remote',
      workingDir: '/workspace/project',
      setRemotePath: true,
      promptFile: '/workspace/.pan/prompts/agent.md',
      baseCommand: 'claude --dangerously-skip-permissions --permission-mode bypassPermissions --model claude-sonnet-4-6',
      changeDir: false,
    });
    expect(normalize(script)).toMatchInlineSnapshot(`
      "#!/bin/bash
      export OVERDECK_HOST_TMUX="$TMUX" OVERDECK_HOST_TMUX_PANE="$TMUX_PANE"
      export OVERDECK_LAUNCH_ID="$$-$RANDOM"
      unset TMUX TMUX_PANE STY
      command -v mkcert >/dev/null 2>&1 && export NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"
      export SKIP_DOCS_INDEX=1
      export PATH="/usr/local/bin:$PATH"
      export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1
      prompt=$(cat '/workspace/.pan/prompts/agent.md')
      set -m
      claude --dangerously-skip-permissions --permission-mode bypassPermissions --model claude-sonnet-4-6 "$prompt"
      exit $?
      "
    `);
  });

  // PAN-4256: a remote work agent's resolved --effort reaches the launcher
  // via extraArgs, the same path local launches use.
  it('remote agent with a resolved --effort', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      spawnMode: 'remote',
      workingDir: '/workspace',
      setRemotePath: true,
      promptFile: '/workspace/.pan/prompts/agent.md',
      baseCommand: 'claude',
      model: 'claude-sonnet-4-6',
      changeDir: false,
      extraArgs: '--effort medium',
    });
    expect(script).toContain('--effort medium');
  });

  it('runtime adapter', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      workingDir: '/workspace/project',
      promptFile: '/tmp/init-prompt.txt',
      baseCommand: 'claude --dangerously-skip-permissions --permission-mode bypassPermissions',
    });
    expect(normalize(script)).toMatchInlineSnapshot(`
      "#!/bin/bash
      export PATH='<OVERDECK_HOME>/tools/bin':"$PATH"
      export OVERDECK_HOST_TMUX="$TMUX" OVERDECK_HOST_TMUX_PANE="$TMUX_PANE"
      export OVERDECK_LAUNCH_ID="$$-$RANDOM"
      unset TMUX TMUX_PANE STY
      export OVERDECK_HOME='<OVERDECK_HOME>'
      mkdir -p '<OVERDECK_HOME>/tmp' && chmod 700 '<OVERDECK_HOME>/tmp' && export CLAUDE_CODE_TMPDIR='<OVERDECK_HOME>/tmp'
      command -v mkcert >/dev/null 2>&1 && export NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"
      export SKIP_DOCS_INDEX=1
      if [ -f '<PACKAGE_ROOT>/dist/cli/index.js' ] && mkdir -p '<OVERDECK_HOME>/cli-bin' 2>/dev/null \\
        && cat > '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ <<'OVERDECK_PAN_SHIM'
      #!/bin/sh
      exec '<NODE>' '<PACKAGE_ROOT>/dist/cli/index.js' "$@"
      OVERDECK_PAN_SHIM
      then
        if chmod 0755 '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ && cp -p '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ \\
          && mv -f '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck && mv -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/pan; then
          export PATH='<OVERDECK_HOME>/cli-bin':"$PATH"
        fi
        rm -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ 2>/dev/null
      fi
      if ! PAN_SKILL_SETTINGS="$(pan skills launch-settings --harness claude-code --cwd '/workspace/project' --role work)"; then echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS=''; fi
      case "$PAN_SKILL_SETTINGS" in ''|'{'*'}') ;; *) echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS='' ;; esac
      cd -- '/workspace/project'
      export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1
      prompt=$(cat '/tmp/init-prompt.txt')
      set -m
      claude --dangerously-skip-permissions --permission-mode bypassPermissions --no-chrome \${PAN_SKILL_SETTINGS:+--settings "$PAN_SKILL_SETTINGS"} "$prompt"
      exit $?
      "
    `);
  });

  it('planning continuation', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      workingDir: '/workspace/project',
      baseCommand: 'claude --dangerously-skip-permissions --permission-mode bypassPermissions --model claude-sonnet-4-6',
      promptInline: 'Please read the continuation prompt and continue.',
    });
    expect(normalize(script)).toMatchInlineSnapshot(`
      "#!/bin/bash
      export PATH='<OVERDECK_HOME>/tools/bin':"$PATH"
      export OVERDECK_HOST_TMUX="$TMUX" OVERDECK_HOST_TMUX_PANE="$TMUX_PANE"
      export OVERDECK_LAUNCH_ID="$$-$RANDOM"
      unset TMUX TMUX_PANE STY
      export OVERDECK_HOME='<OVERDECK_HOME>'
      mkdir -p '<OVERDECK_HOME>/tmp' && chmod 700 '<OVERDECK_HOME>/tmp' && export CLAUDE_CODE_TMPDIR='<OVERDECK_HOME>/tmp'
      command -v mkcert >/dev/null 2>&1 && export NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"
      export SKIP_DOCS_INDEX=1
      if [ -f '<PACKAGE_ROOT>/dist/cli/index.js' ] && mkdir -p '<OVERDECK_HOME>/cli-bin' 2>/dev/null \\
        && cat > '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ <<'OVERDECK_PAN_SHIM'
      #!/bin/sh
      exec '<NODE>' '<PACKAGE_ROOT>/dist/cli/index.js' "$@"
      OVERDECK_PAN_SHIM
      then
        if chmod 0755 '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ && cp -p '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ \\
          && mv -f '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck && mv -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/pan; then
          export PATH='<OVERDECK_HOME>/cli-bin':"$PATH"
        fi
        rm -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ 2>/dev/null
      fi
      if ! PAN_SKILL_SETTINGS="$(pan skills launch-settings --harness claude-code --cwd '/workspace/project' --role work)"; then echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS=''; fi
      case "$PAN_SKILL_SETTINGS" in ''|'{'*'}') ;; *) echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS='' ;; esac
      cd -- '/workspace/project'
      export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1
      set -m
      claude --dangerously-skip-permissions --permission-mode bypassPermissions --model claude-sonnet-4-6 --no-chrome \${PAN_SKILL_SETTINGS:+--settings "$PAN_SKILL_SETTINGS"} 'Please read the continuation prompt and continue.'
      exit $?
      "
    `);
  });

  it('escapeForBase64 escapes $ characters', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      spawnMode: 'remote',
      workingDir: '/workspace/project',
      setRemotePath: true,
      promptFile: '/workspace/.pan/prompts/agent.md',
      baseCommand: 'claude --model claude-sonnet-4-6',
      changeDir: false,
      escapeForBase64: true,
    });
    expect(script).toMatch(/\\\$PATH/);
    expect(script).toMatch(/\\\$\(cat/);
    expect(script).toMatch(/"\\\$prompt"/);
    expect(script).not.toMatch(/[^\\]\$PATH/);
    expect(script).not.toMatch(/[^\\]\$\(cat/);
    expect(script).not.toMatch(/[^\\]\$prompt"/);
  });

  it('work agent without changeDir', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      changeDir: false,
      baseCommand: 'claude --model claude-sonnet-4-6',
    });
    expect(normalize(script)).toMatchInlineSnapshot(`
      "#!/bin/bash
      export PATH='<OVERDECK_HOME>/tools/bin':"$PATH"
      export OVERDECK_HOST_TMUX="$TMUX" OVERDECK_HOST_TMUX_PANE="$TMUX_PANE"
      export OVERDECK_LAUNCH_ID="$$-$RANDOM"
      unset TMUX TMUX_PANE STY
      export OVERDECK_HOME='<OVERDECK_HOME>'
      mkdir -p '<OVERDECK_HOME>/tmp' && chmod 700 '<OVERDECK_HOME>/tmp' && export CLAUDE_CODE_TMPDIR='<OVERDECK_HOME>/tmp'
      command -v mkcert >/dev/null 2>&1 && export NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"
      export SKIP_DOCS_INDEX=1
      if [ -f '<PACKAGE_ROOT>/dist/cli/index.js' ] && mkdir -p '<OVERDECK_HOME>/cli-bin' 2>/dev/null \\
        && cat > '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ <<'OVERDECK_PAN_SHIM'
      #!/bin/sh
      exec '<NODE>' '<PACKAGE_ROOT>/dist/cli/index.js' "$@"
      OVERDECK_PAN_SHIM
      then
        if chmod 0755 '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ && cp -p '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ \\
          && mv -f '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck && mv -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/pan; then
          export PATH='<OVERDECK_HOME>/cli-bin':"$PATH"
        fi
        rm -f '<OVERDECK_HOME>/cli-bin'/pan.tmp.$$ '<OVERDECK_HOME>/cli-bin'/overdeck.tmp.$$ 2>/dev/null
      fi
      if ! PAN_SKILL_SETTINGS="$(pan skills launch-settings --harness claude-code --cwd '/workspace/project' --role work)"; then echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS=''; fi
      case "$PAN_SKILL_SETTINGS" in ''|'{'*'}') ;; *) echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS='' ;; esac
      export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1
      set -m
      claude --model claude-sonnet-4-6 --no-chrome \${PAN_SKILL_SETTINGS:+--settings "$PAN_SKILL_SETTINGS"}
      exit $?
      "
    `);
  });

  // --- PAN-982: --agent flag surfaces in generated launcher scripts ---
  // When getAgentRuntimeBaseCommand() emits `claude --agent pan-<type>-agent`,
  // the generator must pass it through verbatim into the exec line.

  it('appends workspace and briefing system prompt files without adding model flags', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      baseCommand: 'claude --agent pan-work-agent',
      appendSystemPromptFiles: [
        '/workspace/project/.pan/context/workspace.md',
        '/home/u/.overdeck/session-context.md',
      ],
    });

    expect(script.match(/--append-system-prompt-file/g)).toHaveLength(1);
    expect(script).toContain("'/workspace/project/.pan/context/workspace.md' '/home/u/.overdeck/session-context.md'");
    expect(script).not.toMatch(/--model/);
  });

  it('work agent with --agent flag (Anthropic model — no --model, no permission flags)', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      baseCommand: 'claude --agent pan-work-agent',
    });
    expect(script).toContain('claude --agent pan-work-agent');
    expect(script).not.toContain('exec claude');
    expect(script).not.toMatch(/--model/);
    expect(script).not.toMatch(/--dangerously-skip-permissions/);
    expect(script).not.toMatch(/--permission-mode/);
  });

  it('work agent with --agent flag and --model override (non-Anthropic)', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      providerExports: 'export ANTHROPIC_BASE_URL="http://proxy"',
      baseCommand: 'claude --agent pan-work-agent --model gpt-5.4',
    });
    expect(script).toContain('--agent pan-work-agent');
    expect(script).toContain('--model gpt-5.4');
    expect(script).not.toMatch(/--dangerously-skip-permissions/);
  });

  it('planning agent with --agent flag', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'plan',
      promptFile: '/tmp/init-prompt.txt',
      baseCommand: 'claude --agent pan-planning-agent',
      keepAlive: true,
    });
    expect(script).toContain('claude --agent pan-planning-agent');
    expect(script).not.toMatch(/--dangerously-skip-permissions/);
  });

  it('resume agent preserves --agent across --resume', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      spawnMode: 'resume',
      baseCommand: 'claude --agent pan-work-agent',
      resumeSessionId: 'sess-123',
    });
    expect(script).toContain('--agent pan-work-agent');
    expect(script).toContain("--resume 'sess-123'");
    expect(script).not.toMatch(/--dangerously-skip-permissions/);
    expect(script).not.toMatch(/--permission-mode/);
  });

  it('review role with --agent flag', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'review',
      promptFile: '/tmp/prompt.md',
      baseCommand: 'claude --agent pan-review-agent',
      sessionId: 'sess-abc',
    });
    expect(script).toContain('--agent pan-review-agent');
    expect(script).toContain("--session-id 'sess-abc'");
    expect(script).not.toMatch(/--dangerously-skip-permissions/);
  });

  it('--agent with --name produces both flags', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      baseCommand: 'claude --agent pan-work-agent --name agent-pan-982',
    });
    expect(script).toContain('--agent pan-work-agent');
    expect(script).toContain('--name agent-pan-982');
  });

  it('wraps work agent claude command in the PTY supervisor', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      baseCommand: 'claude --agent pan-work-agent',
      sessionId: 'sess-supervisor',
      model: 'gpt-5.5',
      useSupervisor: true,
      supervisorScriptPath: '/opt/pan dist/pty-supervisor.js',
    });
    // PAN-2630's pan-cli-shim block also embeds a literal `exec '<node>'
    // '<bundle>' "$@"` line; it's the only exec line that forwards its own
    // args verbatim, so excluding lines ending in that placeholder isolates
    // the supervisor-wrapped command this test is actually checking.
    const execLines = script.split('\n').filter((line) => line.startsWith('exec ') && !line.endsWith('"$@"'));
    expect(execLines).toEqual([
      "exec node '/opt/pan dist/pty-supervisor.js' claude --agent pan-work-agent --no-chrome ${PAN_SKILL_SETTINGS:+--settings \"$PAN_SKILL_SETTINGS\"} ${PAN_SKILL_PLUGIN_DIR:+--plugin-dir \"$PAN_SKILL_PLUGIN_DIR\"} --session-id 'sess-supervisor' --model 'gpt-5.5'",
    ]);
  });

  it('wraps conversation claude command while preserving post-exit behavior', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      spawnMode: 'conversation',
      workingDir: '/workspace/project',
      setTerminalEnv: true,
      trapHup: true,
      baseCommand: 'claude',
      sessionId: 'sess-conv',
      extraArgs: '--effort "high"',
      keepAlive: true,
      useSupervisor: true,
      supervisorScriptPath: '/opt/pty-supervisor.js',
    });
    expect(script).toContain("node '/opt/pty-supervisor.js' claude ${PAN_SKILL_SETTINGS:+--settings \"$PAN_SKILL_SETTINGS\"} ${PAN_SKILL_PLUGIN_DIR:+--plugin-dir \"$PAN_SKILL_PLUGIN_DIR\"} --session-id 'sess-conv' --effort \"high\"");
    expect(script).toContain('echo "Conversation session ended. Close this panel or click Resume to start a new session."');
    expect(script).toContain('while true; do sleep 60; done');
    expect(script).not.toContain('exec node');
  });

  it('leaves work and conversation launchers byte-identical when supervisor is disabled', () => {
    const workConfig: LauncherConfig = {
      ...DEFAULT_CONFIG,
      role: 'work',
      baseCommand: 'claude --agent pan-work-agent',
      sessionId: 'sess-work',
    };
    expect(generateLauncherScript({ ...workConfig, useSupervisor: false })).toBe(
      generateLauncherScript(workConfig),
    );

    const conversationConfig: LauncherConfig = {
      ...DEFAULT_CONFIG,
      role: 'work',
      spawnMode: 'conversation',
      baseCommand: 'claude',
      resumeSessionId: 'sess-conv',
      keepAlive: true,
    };
    expect(generateLauncherScript({ ...conversationConfig, useSupervisor: false })).toBe(
      generateLauncherScript(conversationConfig),
    );
  });

  it('requires supervisorScriptPath when supervisor wrapping is enabled', () => {
    expect(() =>
      generateLauncherScript({
        ...DEFAULT_CONFIG,
        role: 'work',
        baseCommand: 'claude',
        useSupervisor: true,
      }),
    ).toThrow(/supervisorScriptPath/);
  });

  it('quotes supervisorScriptPath in the emitted exec line', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      baseCommand: 'claude',
      useSupervisor: true,
      supervisorScriptPath: "/tmp/pan's supervisor.js",
    });
    expect(script).toContain("exec node '/tmp/pan'\\''s supervisor.js' claude");
  });

  it('ignores supervisor wrapping for ohmypi launchers and review sub-role launchers', () => {
    const piScript = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'ohmypi',
      piEffort: 'high',
      piExtensionPath: '/x/dist/index.js',
      piFifoPath: '/x/rpc.in',
      piSessionDir: '/x/sessions',
      useSupervisor: true,
      supervisorScriptPath: '/opt/pty-supervisor.js',
    });
    // PAN-2108: rpc path runs omp without `exec` so the launcher bash survives
    // to record omp's exit; the supervisor is still skipped for ohmypi.
    expect(piScript).toContain('omp --mode rpc');
    expect(piScript).not.toContain('exec omp');
    expect(piScript).not.toContain('pty-supervisor.js');

    const reviewScript = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'review',
      promptFile: '/tmp/prompt.md',
      promptFileMode: 'stdin',
      baseCommand: 'claude --print',
      sessionId: 'sess-review',
      useSupervisor: true,
      supervisorScriptPath: '/opt/pty-supervisor.js',
      reviewSignal: {
        agentId: 'agent-pan-1-review-security',
        synthesisAgentId: 'agent-pan-1-review',
        subRole: 'security',
        outputPath: '/tmp/review.md',
        signalMarkerPath: '/tmp/reviewer-signaled',
        launcherPidPath: '/tmp/reviewer-launcher.pid',
        timeoutSeconds: 1800,
      },
    });
    expect(reviewScript).toContain('timeout 1800 claude --print');
    expect(reviewScript).not.toContain('pty-supervisor.js');
  });

  it('PAN-3848 (W26, FR-21): a reviewer exit makes the launcher report `pan admin agents exited` — no patrol needed', () => {
    // Fixture: a stub `pan` on PATH records its argv, and the reviewer command
    // exits 7. Running the generated launcher must emit the exit report —
    // the transition writes its own state. The verb's state write itself is
    // covered by tests/unit/cli/admin-agents-exited.test.ts.
    const binDir = join(tempHome, 'bin');
    mkdirSync(binDir, { recursive: true });
    const panLog = join(tempHome, 'pan-calls.log');
    writeFileSync(join(binDir, 'pan'), `#!/bin/sh\necho "$@" >> '${panLog}'\nexit 0\n`);
    chmodSync(join(binDir, 'pan'), 0o755);
    writeFileSync(join(binDir, 'fake-claude'), '#!/bin/sh\nexit 7\n');
    chmodSync(join(binDir, 'fake-claude'), 0o755);

    const launcherPath = join(tempHome, 'reviewer-launcher.sh');
    const markerPath = join(tempHome, 'reviewer-signaled');
    writeFileSync(launcherPath, generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'review',
      workingDir: tempHome,
      changeDir: false,
      trapHup: true,
      baseCommand: 'fake-claude',
      reviewSignal: {
        agentId: 'agent-pan-1-review-security',
        synthesisAgentId: 'agent-pan-1-review',
        subRole: 'security',
        outputPath: join(tempHome, 'review-security.md'),
        signalMarkerPath: markerPath,
        launcherPidPath: join(tempHome, 'reviewer-launcher.pid'),
        timeoutSeconds: 60,
      },
    }));

    blockPanCliShim();
    const result = spawnSync('bash', [launcherPath], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
    });

    expect(result.status).toBe(0);
    const calls = readFileSync(panLog, 'utf8');
    // No report file → REVIEWER_FAILED branch, then the exit report with the
    // reviewer's own agent id and the real exit code.
    expect(calls).toContain('admin agents exited agent-pan-1-review-security --code 7');
    expect(existsSync(markerPath)).toBe(true);
  });

  it('PAN-3848 (F5): the launcher retries a failed reviewer-exit write before giving up', () => {
    // Fixture: the stub `pan` fails the first `admin agents exited` call
    // (transient state-store failure), then succeeds. The launcher must
    // retry the exit transition — not swallow the first failure — and still
    // touch the signal marker.
    const binDir = join(tempHome, 'bin-retry');
    mkdirSync(binDir, { recursive: true });
    const panLog = join(tempHome, 'pan-calls-retry.log');
    const attemptCounter = join(tempHome, 'exited-attempts');
    writeFileSync(join(binDir, 'pan'),
      `#!/bin/sh\n`
      + `echo "$@" >> '${panLog}'\n`
      + `case "$*" in\n`
      + `  *"admin agents exited"*) n=$(cat '${attemptCounter}' 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > '${attemptCounter}'; [ "$n" -lt 2 ] && exit 1;;\n`
      + `esac\n`
      + `exit 0\n`);
    chmodSync(join(binDir, 'pan'), 0o755);
    writeFileSync(join(binDir, 'fake-claude'), '#!/bin/sh\nexit 7\n');
    chmodSync(join(binDir, 'fake-claude'), 0o755);

    const launcherPath = join(tempHome, 'reviewer-launcher-retry.sh');
    const markerPath = join(tempHome, 'reviewer-signaled-retry');
    writeFileSync(launcherPath, generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'review',
      workingDir: tempHome,
      changeDir: false,
      trapHup: true,
      baseCommand: 'fake-claude',
      reviewSignal: {
        agentId: 'agent-pan-1-review-security',
        synthesisAgentId: 'agent-pan-1-review',
        subRole: 'security',
        outputPath: join(tempHome, 'review-security.md'),
        signalMarkerPath: markerPath,
        launcherPidPath: join(tempHome, 'reviewer-launcher.pid'),
        timeoutSeconds: 60,
      },
    }));

    blockPanCliShim();
    const result = spawnSync('bash', [launcherPath], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
    });

    expect(result.status).toBe(0);
    // Two attempts: the first failure retried, the second succeeded.
    expect(readFileSync(attemptCounter, 'utf8').trim()).toBe('2');
    expect(readFileSync(panLog, 'utf8').split('\n')
      .filter((line) => line.includes('admin agents exited'))).toHaveLength(2);
    expect(existsSync(markerPath)).toBe(true);
  });
});

describe('generateLauncherWrapper', () => {




  describe('channels bridge args', () => {
    const FIXTURE_CONFIG: LauncherConfig = {
      ...DEFAULT_CONFIG,
      role: 'work',
      baseCommand:
        'claude --dangerously-skip-permissions --permission-mode bypassPermissions --model claude-sonnet-4-6',
      sessionId: 'sess-abc',
    };

    it('flag-off: omits channels bridge arguments', () => {
      const script = generateLauncherScript(FIXTURE_CONFIG);
      expect(script).toBe(
        [
          '#!/bin/bash',
          `export PATH='${tempHome}/tools/bin':"$PATH"`,
          'export OVERDECK_HOST_TMUX="$TMUX" OVERDECK_HOST_TMUX_PANE="$TMUX_PANE"',
          'export OVERDECK_LAUNCH_ID="$$-$RANDOM"',
          'unset TMUX TMUX_PANE STY',
          `export OVERDECK_HOME='${tempHome}'`,
          `mkdir -p '${tempHome}/tmp' && chmod 700 '${tempHome}/tmp' && export CLAUDE_CODE_TMPDIR='${tempHome}/tmp'`,
          'command -v mkcert >/dev/null 2>&1 && export NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"',
          'export SKIP_DOCS_INDEX=1',
          ...panCliShimLauncherLines(),
          `{ mkdir -p '${tempHome}/launch/sess-abc' && : > '${tempHome}/launch/sess-abc/launched-skills.json'; } 2>/dev/null || true`,
          `{ mkdir -p '${tempHome}/launch/sess-abc' && : > '${tempHome}/launch/sess-abc/available-skills.md'; } 2>/dev/null || true`,
          `if ! PAN_SKILL_SETTINGS="$(pan skills launch-settings --harness claude-code --cwd '/workspace/project' --role work --plugin-link '${tempHome}/launch/sess-abc/skill-packs' --launch-record '${tempHome}/launch/sess-abc/launched-skills.json')"; then echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS=''; fi`,
          `case "$PAN_SKILL_SETTINGS" in ''|'{'*'}') ;; *) echo "[launcher] WARNING: skill overrides not applied" >&2; PAN_SKILL_SETTINGS='' ;; esac`,
          `if [ -d '${tempHome}/launch/sess-abc/skill-packs' ]; then PAN_SKILL_PLUGIN_DIR='${tempHome}/launch/sess-abc/skill-packs'; else PAN_SKILL_PLUGIN_DIR=''; fi`,
          `if [ -f '${tempHome}/launch/sess-abc/deft.env' ]; then while IFS= read -r PAN_DEFT_LINE; do case "$PAN_DEFT_LINE" in DEFT_DIRECTIVE_DISABLE=1) export DEFT_DIRECTIVE_DISABLE=1 ;; DEFT_ORCHESTRATOR=overdeck) export DEFT_ORCHESTRATOR=overdeck ;; DEFT_RUN_SUMMARY_PATH=overdeck) export DEFT_RUN_SUMMARY_PATH='/workspace/project/.overdeck/deft-run-summary.jsonl' ;; esac; done < '${tempHome}/launch/sess-abc/deft.env'; fi`,
          "cd -- '/workspace/project'",
          'export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1',
          'set -m',
          "claude --dangerously-skip-permissions --permission-mode bypassPermissions --model claude-sonnet-4-6 --no-chrome ${PAN_SKILL_SETTINGS:+--settings \"$PAN_SKILL_SETTINGS\"} ${PAN_SKILL_PLUGIN_DIR:+--plugin-dir \"$PAN_SKILL_PLUGIN_DIR\"} --session-id 'sess-abc'",
          'exit $?',
          '',
        ].join('\n'),
      );
    });

    it('flag-on: appends --mcp-config and --dangerously-load-development-channels before --session-id', () => {
      const script = generateLauncherScript({
        ...FIXTURE_CONFIG,
        channelsBridgeMcpConfig: '/tmp/agent-x/.mcp.json',
      });
      expect(script).toContain(
        "--mcp-config '/tmp/agent-x/.mcp.json' --dangerously-load-development-channels server:overdeck-bridge --session-id 'sess-abc'",
      );
      // Must NOT enable strict-mcp-config (project MCP servers must keep loading)
      expect(script).not.toContain('--strict-mcp-config');
    });

    it('flag-on with custom server name: uses the override', () => {
      const script = generateLauncherScript({
        ...FIXTURE_CONFIG,
        channelsBridgeMcpConfig: '/tmp/x/.mcp.json',
        channelsBridgeServerName: 'custom-bridge',
      });
      expect(script).toContain('server:custom-bridge');
      expect(script).not.toContain('server:overdeck-bridge');
    });

    it('flag-on for review role: same flags applied before session/model', () => {
      const script = generateLauncherScript({
        ...DEFAULT_CONFIG,
        role: 'review',
        baseCommand: 'claude',
        sessionId: 'sess-spec',
        model: 'claude-sonnet-4-6',
        channelsBridgeMcpConfig: '/tmp/agent-y/.mcp.json',
      });
      expect(script).toContain(
        "claude --no-chrome ${PAN_SKILL_SETTINGS:+--settings \"$PAN_SKILL_SETTINGS\"} ${PAN_SKILL_PLUGIN_DIR:+--plugin-dir \"$PAN_SKILL_PLUGIN_DIR\"} --mcp-config '/tmp/agent-y/.mcp.json' --dangerously-load-development-channels server:overdeck-bridge --session-id 'sess-spec' --model 'claude-sonnet-4-6'",
      );
      expect(script).not.toContain('--strict-mcp-config');
    });
  });
});

describe('generateLauncherScript — ohmypi harness (PAN-1989)', () => {
  // ─── ohmypi harness tests ──────────────────────────────────────────────────

  it('ohmypi: emits omp --mode rpc with --extension, no --no-context-files, and stdin from fifo (AC1)', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'ohmypi',
      piEffort: 'high',
      model: 'anthropic/claude-sonnet-4-6',
      piExtensionPath: '/abs/packages/ohmypi-extension/dist/index.js',
      piFifoPath: '/home/u/.overdeck/agents/agent-pan-1989/rpc.in',
      piSessionDir: '/home/u/.overdeck/agents/agent-pan-1989/sessions',
      promptFile: '/tmp/prompt.txt',
    });
    // Binary is omp, not pi. PAN-2108: the rpc path no longer uses `exec` so the
    // launcher bash outlives omp and can record its exit (silent-death trace).
    expect(script).toMatch(/\bomp --mode rpc/);
    expect(script).not.toMatch(/exec omp/);
    expect(script).not.toMatch(/exec pi --mode/);
    // --no-context-files REMOVED in omp (docs/ohmypi-contract.md).
    expect(script).not.toMatch(/--no-context-files/);
    // Extension and session-dir still present.
    expect(script).toMatch(/--extension '\/abs\/packages\/ohmypi-extension\/dist\/index.js'/);
    expect(script).toMatch(/--session-dir '\/home\/u\/\.overdeck\/agents\/agent-pan-1989\/sessions'/);
    // FIFO redirection is `<>` (non-blocking), same as pi.
    expect(script).toMatch(/<> '\/home\/u\/\.overdeck\/agents\/agent-pan-1989\/rpc\.in'/);
    expect(script).toMatch(/>> '\/home\/u\/\.overdeck\/agents\/agent-pan-1989\/output\.log' 2>&1/);
    // PAN-2108: omp's exit code + timestamp recorded to exit-status on death, and
    // the launcher exits with omp's code so `#{pane_exit_status}` reflects it too.
    expect(script).toMatch(/__omp_exit=\$\?/);
    expect(script).toMatch(/> '\/home\/u\/\.overdeck\/agents\/agent-pan-1989\/exit-status'/);
    expect(script).toMatch(/exit \$__omp_exit/);
  });

  it('ohmypi: uses --resume (not --session) for resumeSessionId (AC1, contract)', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      spawnMode: 'resume',
      harness: 'ohmypi',
      piEffort: 'high',
      model: 'gpt-5.4-mini',
      piExtensionPath: '/x/dist/index.js',
      piFifoPath: '/x/rpc.in',
      piSessionDir: '/x/sessions',
      resumeSessionId: 'sess-omp-456',
    });
    expect(script).toMatch(/--resume 'sess-omp-456'/);
    expect(script).not.toMatch(/--session 'sess-omp-456'/);
  });

  it('ohmypi: wrapWithSupervisor skips supervisor wrapping for ohmypi harness (AC3)', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'ohmypi',
      piEffort: 'high',
      piExtensionPath: '/x/dist/index.js',
      piFifoPath: '/x/rpc.in',
      piSessionDir: '/x/sessions',
      useSupervisor: true,
      supervisorScriptPath: '/opt/pty-supervisor.js',
    });
    expect(script).toMatch(/\bomp --mode rpc/);
    expect(script).not.toMatch(/exec omp/);
    expect(script).not.toContain('pty-supervisor.js');
  });

  it('ohmypi: tui mode omits --mode rpc and FIFO redirect (AC2)', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      agentType: 'conversation',
      harness: 'ohmypi',
      piEffort: 'high',
      piMode: 'tui',
      model: 'gpt-5.4-mini',
      piSessionDir: '/x/sessions',
      piExtensionPath: '/x/dist/index.js',
    });
    expect(script).not.toMatch(/--mode rpc/);
    expect(script).not.toMatch(/<> /);
    expect(script).toMatch(/--session-dir '\/x\/sessions'/);
    expect(script).toMatch(/--extension '\/x\/dist\/index.js'/);
    expect(script).not.toMatch(/--no-context-files/);
    expect(script).toMatch(/\bomp\b/);
  });

  it.each(EFFORT_LEVELS)('ohmypi launch argv carries the resolved effort %s (max clamps to xhigh)', (level) => {
    const piEffort = resolveEffort({ explicit: level, model: 'claude-fable-5', harness: 'ohmypi' }).effort;
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'ohmypi',
      piEffort,
      piExtensionPath: '/x/dist/index.js',
      piFifoPath: '/x/rpc.in',
      piSessionDir: '/x/sessions',
    });
    const expected = level === 'max' ? 'xhigh' : level;
    expect(script).toMatch(new RegExp(`--thinking '${expected}'`));
  });

  it('ohmypi launcher without piEffort throws', () => {
    expect(() => generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'ohmypi',
      piExtensionPath: '/x/dist/index.js',
      piFifoPath: '/x/rpc.in',
      piSessionDir: '/x/sessions',
    })).toThrow('ohmypi launcher requires piEffort');
  });

  // ─── Codex harness tests (PAN-1574) ───────────────────────────────────────────

  it('codex exec mode emits approval_policy=never and workspace sandbox', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      model: 'codex-4o',
      codexMode: 'exec',
    });
    expect(script).toMatch(/codex exec/);
    expect(script).toMatch(/-m 'codex-4o'/);
    expect(script).toMatch(/-c approval_policy=never/);
    expect(script).toMatch(/-s workspace/);
    expect(script).toMatch(/--skip-git-repo-check/);
  });

  it('codex work-tui mode emits interactive codex with only -m (approval/sandbox from config.toml)', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      model: 'codex-4o',
      codexMode: 'work-tui',
    });
    // PAN-1803: approval_policy/sandbox_mode come from the seeded config.toml
    // (Settings-driven), NOT CLI flags that would override the user's choice.
    expect(script).toMatch(/^exec codex -m 'codex-4o'$/m);
    expect(script).not.toMatch(/codex exec/);
    expect(script).not.toMatch(/approval_policy=never/);
    expect(script).not.toMatch(/-s workspace-write/);
  });

  it('codex work-tui mode RESUMES the thread when resumeSessionId is set (PAN-1988)', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      model: 'codex-4o',
      codexMode: 'work-tui',
      resumeSessionId: '019ee5e7-thread-abc',
    });
    // The work-tui branch MUST apply `codex resume <id>`. Dropping it (the original bug) made every
    // re-dispatch open a FRESH codex session and re-research the whole diff, losing prior context.
    expect(script).toMatch(/^exec codex resume -m 'codex-4o' '019ee5e7-thread-abc'$/m);
  });

  it('codex work-tui mode can be wrapped by the PTY supervisor', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      model: 'codex-4o',
      codexMode: 'work-tui',
      useSupervisor: true,
      supervisorScriptPath: '/dist/pty-supervisor.js',
    });
    expect(script).toMatch(/^exec node '\/dist\/pty-supervisor\.js' codex -m 'codex-4o'$/m);
    expect(script).not.toMatch(/codex exec/);
  });

  it('codex app-server mode launches the host without the PTY supervisor', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      codexMode: 'app-server',
      codexEffort: 'high',
      spawnMode: 'conversation',
      useSupervisor: true,
      supervisorScriptPath: '/dist/pty-supervisor.js',
    });
    expect(script).toMatch(/^node '.+\/dist\/codex-app-server-host\.js' --effort 'high'$/m);
    expect(script).not.toMatch(/pty-supervisor/);
    expect(script).not.toMatch(/codex exec/);
    expect(script).not.toMatch(/ -m /);
  });

  it('codex app-server mode resumes by thread id', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      codexMode: 'app-server',
      codexEffort: 'high',
      resumeSessionId: '019ee5e7-thread-abc',
    });
    expect(script).toMatch(/^exec node '.+\/dist\/codex-app-server-host\.js' --effort 'high' --resume '019ee5e7-thread-abc'$/m);
  });

  it('codex app-server conversations expose the native endpoint only when asked (PAN-3835)', () => {
    const conversation = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      codexMode: 'app-server',
      codexEffort: 'high',
      codexNativeEndpoint: true,
      resumeSessionId: '019ee5e7-thread-abc',
    });
    expect(conversation).toMatch(/^exec node '.+\/dist\/codex-app-server-host\.js' --effort 'high' --resume '019ee5e7-thread-abc' --native-endpoint$/m);

    const workAgent = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      codexMode: 'app-server',
      codexEffort: 'high',
    });
    expect(workAgent).not.toMatch(/--native-endpoint/);
  });

  it.each(EFFORT_LEVELS)('codex app-server launch argv carries the resolved effort %s', (level) => {
    const codexEffort = resolveEffort({ explicit: level, model: 'gpt-5.6-sol', harness: 'codex' }).effort;
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      codexMode: 'app-server',
      codexEffort,
    });
    expect(script).toContain(`codex-app-server-host.js' --effort '${level}'`);
  });

  it('codex app-server launcher requires codexEffort', () => {
    expect(() => generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      codexMode: 'app-server',
    })).toThrow('codex app-server launcher requires codexEffort');
  });

  it('acp mode launches the authenticated host in an isolated provider environment', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'acp',
      acpAgentId: 'agent-pan-2858',
      acpProvider: 'kimi',
      acpWorkspace: '/workspace/project',
      acpBinaryPath: '/opt/kimi code/bin/kimi',
      acpContextFile: '/home/user/.overdeck/agents/agent-pan-2858/acp-context.md',
      model: 'kimi-for-coding',
      resumeSessionId: 'kimi-session-2858',
      overdeckEnv: { agentId: 'agent-pan-2858' },
      unsetProviderEnv: true,
      useSupervisor: true,
      supervisorScriptPath: '/dist/pty-supervisor.js',
    });

    expect(script).toMatch(/export OVERDECK_AGENT_ID='agent-pan-2858'/);
    expect(script).toMatch(
      /^exec node '.+\/dist\/acp-host\.js' --agent 'agent-pan-2858' --provider 'kimi' --workspace '\/workspace\/project' --binary-path '\/opt\/kimi code\/bin\/kimi' --resume 'kimi-session-2858' --model 'kimi-for-coding' --context-file '\/home\/user\/\.overdeck\/agents\/agent-pan-2858\/acp-context\.md'$/m,
    );
    expect(script).toContain('unset ANTHROPIC_API_KEY');
    expect(script).toContain('unset ANTHROPIC_BASE_URL');
    expect(script).toContain('unset ANTHROPIC_AUTH_TOKEN');
    expect(script).not.toMatch(/export ANTHROPIC_(?:API_KEY|BASE_URL|AUTH_TOKEN)=/);
    expect(script).not.toContain('initial-prompt');
    expect(script).not.toContain('--append-system-prompt-file');
    expect(script).not.toContain('pty-supervisor');
  });

  it('acp mode refuses to launch without the preflight-resolved binary path', () => {
    expect(() => generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'acp',
      acpAgentId: 'agent-pan-2858',
      acpProvider: 'kimi',
      acpWorkspace: '/workspace/project',
      model: 'kimi-for-coding',
    })).toThrow('acp launcher requires acpBinaryPath');
  });

  it('codex tui escape hatch preserves the previous conversation command byte-for-byte', () => {
    const legacy = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      codexMode: 'tui',
      spawnMode: 'conversation',
      useSupervisor: true,
      supervisorScriptPath: '/dist/pty-supervisor.js',
    });
    const escapeHatch = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      codexMode: 'tui',
      spawnMode: 'conversation',
      useSupervisor: true,
      supervisorScriptPath: '/dist/pty-supervisor.js',
    });
    expect(escapeHatch).toBe(legacy);
    expect(escapeHatch).toMatch(/^node '\/dist\/pty-supervisor\.js' codex$/m);
  });

  it('codex plan launchers do not receive Claude-only append-system-prompt flags', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'plan',
      harness: 'codex',
      model: 'gpt-5.5',
      codexMode: 'work-tui',
      appendSystemPromptFiles: ['/workspace/project/.pan/context.md'],
    });
    expect(script).toContain('developer_instructions=');
    expect(script).toContain("'/workspace/project/.pan/context.md'");
    expect(script).not.toMatch(/--append-system-prompt-file/);
  });

  it('codex conversation (tui) mode preserves native project AGENTS.md discovery', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      codexMode: 'tui',
      spawnMode: 'conversation',
    });
    expect(script).toMatch(/^codex$/m);
    expect(script).not.toMatch(/codex exec/);
  });

  it('codex conversation (tui) mode can be wrapped by the PTY supervisor', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      codexMode: 'tui',
      spawnMode: 'conversation',
      useSupervisor: true,
      supervisorScriptPath: '/dist/pty-supervisor.js',
    });
    expect(script).toMatch(/^node '\/dist\/pty-supervisor\.js' codex$/m);
    expect(script).not.toMatch(/codex exec/);
  });

  it('codex conversation (tui) resume uses interactive codex resume', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      codexMode: 'tui',
      spawnMode: 'conversation',
      resumeSessionId: '019eaaec-4dfa-7ab1-90ba-9104d16534d1',
      useSupervisor: true,
      supervisorScriptPath: '/dist/pty-supervisor.js',
    });
    expect(script).toMatch(/^node '\/dist\/pty-supervisor\.js' codex resume '019eaaec-4dfa-7ab1-90ba-9104d16534d1'$/m);
    expect(script).not.toMatch(/codex exec/);
  });

  it('codex exec mode stays off the PTY supervisor', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      model: 'codex-4o',
      useSupervisor: true,
      supervisorScriptPath: '/dist/pty-supervisor.js',
    });
    expect(script).not.toMatch(/pty-supervisor/);
    expect(script).toMatch(/codex exec/);
  });

  it('codex exports CODEX_HOME env var when codexHome is set', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      model: 'codex-4o',
      codexHome: '/home/user/.overdeck/agents/agent-1/codex-home',
    });
    expect(script).toMatch(/export CODEX_HOME='\/home\/user\/.overdeck\/agents\/agent-1\/codex-home'/);
  });

  it('claude-code (default) output is bit-for-bit unchanged when harness is unset (AC3)', () => {
    const a = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      baseCommand: 'claude --dangerously-skip-permissions --permission-mode bypassPermissions --model claude-sonnet-4-6',
    });
    const b = generateLauncherScript({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'claude-code',
      baseCommand: 'claude --dangerously-skip-permissions --permission-mode bypassPermissions --model claude-sonnet-4-6',
    });
    expect(a).toBe(b);
  });

  describe('kimi-code harness (PAN-1837)', () => {
    it('launches the native kimi TUI wrapped in the PTY supervisor with an isolated provider environment', () => {
      const script = generateLauncherScript({
        ...DEFAULT_CONFIG,
        role: 'work',
        harness: 'kimi-code',
        kimiCodeModel: 'k3',
        kimiCodeEffort: 'high',
        kimiCodeYolo: true,
        overdeckEnv: { agentId: 'agent-pan-1837' },
        unsetProviderEnv: true,
        useSupervisor: true,
        supervisorScriptPath: '/dist/pty-supervisor.js',
      });

      expect(script).toMatch(/^exec node '\/dist\/pty-supervisor\.js' kimi -m 'kimi-code\/k3-256k' --yolo$/m);
      expect(script).toContain('unset ANTHROPIC_API_KEY');
      expect(script).toContain('unset ANTHROPIC_BASE_URL');
      expect(script).toContain('unset ANTHROPIC_AUTH_TOKEN');
      expect(script).not.toMatch(/export ANTHROPIC_(?:API_KEY|BASE_URL|AUTH_TOKEN)=/);
    });

    it('never emits --session (long form), --work-dir, or -p/--print (D2/erratum E1)', () => {
      const script = generateLauncherScript({
        ...DEFAULT_CONFIG,
        role: 'work',
        harness: 'kimi-code',
        kimiCodeModel: 'k3',
        kimiCodeEffort: 'high',
        kimiCodeYolo: true,
        promptFile: '/workspace/project/.pan/init-prompt.txt',
      });
      const execLine = script.split('\n').find((line) => line.startsWith('exec kimi'));
      expect(execLine).toBeDefined();
      expect(execLine).not.toMatch(/--session\b/);
      expect(execLine).not.toMatch(/--work-dir/);
      expect(execLine).not.toMatch(/(^|\s)-p(\s|$)/);
      expect(execLine).not.toMatch(/--print/);
    });

    it('resumes a captured session id via -S (PAN-1837)', () => {
      const script = generateLauncherScript({
        ...DEFAULT_CONFIG,
        role: 'work',
        harness: 'kimi-code',
        kimiCodeModel: 'k3',
        kimiCodeEffort: 'high',
        kimiCodeYolo: true,
        resumeSessionId: 'session-abc-123',
      });
      expect(script).toMatch(/^exec kimi -m 'kimi-code\/k3-256k' -S 'session-abc-123' --yolo$/m);
    });

    it('omits -S when no resumeSessionId is set (fresh launch)', () => {
      const script = generateLauncherScript({
        ...DEFAULT_CONFIG,
        role: 'work',
        harness: 'kimi-code',
        kimiCodeModel: 'k3',
        kimiCodeEffort: 'high',
        kimiCodeYolo: true,
      });
      expect(script).not.toMatch(/-S /);
    });

    it('appends --add-dir once per configured directory', () => {
      const script = generateLauncherScript({
        ...DEFAULT_CONFIG,
        role: 'work',
        harness: 'kimi-code',
        kimiCodeModel: 'k3',
        kimiCodeEffort: 'high',
        kimiCodeYolo: true,
        kimiCodeAddDirs: ['/workspace/other-repo', '/workspace/third'],
      });
      expect(script).toMatch(/^exec kimi -m 'kimi-code\/k3-256k' --yolo --add-dir '\/workspace\/other-repo' --add-dir '\/workspace\/third'$/m);
    });

    it('omits --yolo when kimiCodeYolo is not set', () => {
      const script = generateLauncherScript({
        ...DEFAULT_CONFIG,
        role: 'work',
        harness: 'kimi-code',
        kimiCodeModel: 'k3',
        kimiCodeEffort: 'high',
      });
      expect(script).toMatch(/^exec kimi -m 'kimi-code\/k3-256k'$/m);
      expect(script).not.toMatch(/--yolo/);
    });

    it('refuses to launch without a configured model', () => {
      expect(() => generateLauncherScript({
        ...DEFAULT_CONFIG,
        role: 'work',
        harness: 'kimi-code',
      })).toThrow('kimi-code launcher requires kimiCodeModel');
    });

    it('conversation panel mode wraps the same command under the PTY supervisor', () => {
      const script = generateLauncherScript({
        ...DEFAULT_CONFIG,
        role: 'work',
        harness: 'kimi-code',
        kimiCodeModel: 'k3',
        kimiCodeEffort: 'high',
        kimiCodeYolo: true,
        spawnMode: 'conversation',
        useSupervisor: true,
        supervisorScriptPath: '/dist/pty-supervisor.js',
      });
      expect(script).toMatch(/^node '\/dist\/pty-supervisor\.js' kimi -m 'kimi-code\/k3-256k' --yolo$/m);
      // PAN-2630's pan-cli-shim block embeds its own `exec '<node>' '<bundle>'
      // "$@"` line; excluding that placeholder-argv line keeps this assertion
      // scoped to whether the harness command itself was wrapped in exec.
      expect(script.split('\n').filter(line => line.startsWith('exec ') && !line.endsWith('"$@"'))).toEqual([]);
    });

    // The CLI only accepts ids from its own config.toml catalog. Translating at
    // this chokepoint — not at each caller — is what makes an untranslated id
    // impossible: the conversation and runtime spawn paths both passed raw
    // Overdeck ids, and `kimi -m 'k3[1m]'` died with `[config.invalid]`.
    it.each([
      ['k3', "kimi-code/k3-256k"],
      ['k3[1m]', "kimi-code/k3"],
      ['kimi-k2.7-code', "kimi-code/k3.1-pro"],
      ['kimi-k2.6', "kimi-code/k3.1-pro"],
      ['kimi-code/k3', "kimi-code/k3"],
      ['kimi-code/kimi-for-coding-highspeed', "kimi-code/kimi-for-coding-highspeed"],
    ])('translates the Overdeck model id %s to the CLI catalog id %s', (given, expected) => {
      const script = generateLauncherScript({
        ...DEFAULT_CONFIG,
        role: 'work',
        harness: 'kimi-code',
        kimiCodeModel: given,
        kimiCodeEffort: 'high',
      });
      expect(script).toContain(`kimi -m '${expected}'`);
    });

    it('refuses to launch an id the CLI catalog does not carry', () => {
      expect(() => generateLauncherScript({
        ...DEFAULT_CONFIG,
        role: 'work',
        harness: 'kimi-code',
        kimiCodeModel: 'k3.2-flash',
      })).toThrow(/has no native kimi-code CLI equivalent/);
    });
  });
});

describe('pi model provider qualification (PAN-1799)', () => {
  it('qualifies kimi models with the kimi-coding pi provider', async () => {
    const { qualifyPiModel } = await import('../providers.js');
    expect(qualifyPiModel('kimi-k2.6')).toBe('kimi-coding/kimi-k2.6');
  });
  it('qualifies openai models with openai-codex and rejects unknown model ids', async () => {
    const { qualifyPiModel } = await import('../providers.js');
    expect(qualifyPiModel('gpt-5.5')).toBe('openai-codex/gpt-5.5');
    expect(() => qualifyPiModel('totally-unknown-model')).toThrow('Unknown model "totally-unknown-model".');
  });
});

describe('generateLauncherScript — skill overrides (PAN-3942)', () => {
  const SETTINGS_ARG = '${PAN_SKILL_SETTINGS:+--settings "$PAN_SKILL_SETTINGS"}';

  it('claude-code work and conversation launchers resolve and pass the settings', () => {
    const work = generateLauncherScript({ ...DEFAULT_CONFIG, role: 'work', baseCommand: 'claude --agent pan-work-agent' });
    const conversation = generateLauncherScript({
      ...DEFAULT_CONFIG, role: 'work', spawnMode: 'conversation', baseCommand: 'claude', sessionId: 'sess-conv',
    });
    for (const script of [work, conversation]) {
      expect(script).toContain('pan skills launch-settings --harness claude-code');
      expect(script).toContain(SETTINGS_ARG);
      expect(script.indexOf('pan skills launch-settings')).toBeLessThan(script.indexOf(SETTINGS_ARG));
    }
  });

  it('passes overdeckEnv.issueId as --issue', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG, role: 'review', baseCommand: 'claude --print', overdeckEnv: { issueId: 'PAN-3942' },
    });
    expect(script).toContain("--cwd '/workspace/project' --issue 'PAN-3942'");
  });

  it('passes the role and --no-chrome for each pipeline role, on a start and on a resume (PAN-7457)', () => {
    for (const role of ['plan', 'work', 'review', 'test', 'worker', 'sequencer'] as const) {
      for (const spawnMode of [undefined, 'resume'] as const) {
        const script = generateLauncherScript({
          ...DEFAULT_CONFIG, role, spawnMode, baseCommand: 'claude', ...(spawnMode ? { resumeSessionId: 'sess-1' } : { sessionId: 'sess-1' }),
        });
        const step = script.split('\n').find(line => line.includes('pan skills launch-settings'));
        expect(step, `${role} ${spawnMode}`).toContain(` --role ${role}`);
        expect(script, `${role} ${spawnMode}`).toContain(`claude --no-chrome ${SETTINGS_ARG}`);
      }
    }
  });

  it('starts and relaunches a marked worker with Claude in Chrome, and changes nothing else (PAN-7838)', () => {
    const agentId = 'agent-pan-9-worker-1';
    const launch = (config: Partial<LauncherConfig>) => generateLauncherScript({ ...DEFAULT_CONFIG, role: 'worker', baseCommand: 'claude', overdeckEnv: { agentId, issueId: 'PAN-9' }, ...config });
    const starts: Partial<LauncherConfig>[] = [{ sessionId: 'sess-1' }, { spawnMode: 'resume', resumeSessionId: 'sess-1' }, { resumeSessionId: 'sess-1', managedStateKey: agentId }];
    const before = starts.map(launch);
    mkdirSync(join(tempHome, 'agents', agentId), { recursive: true });
    writeFileSync(chromeHelperMarker(agentId), '');
    starts.forEach((config, index) => {
      expect(before[index]).toContain(`claude --no-chrome ${SETTINGS_ARG}`);
      expect(launch(config)).toBe(before[index]!.replace('--no-chrome', CHROME_HELPER_ARGS));
    });
    expect(launch({ overdeckEnv: { agentId: 'agent-pan-9-worker-2', issueId: 'PAN-9' } })).toContain('--no-chrome');
  });

  it('leaves conversation, remote, strike and Codex launchers without a role or --no-chrome (PAN-7457)', () => {
    const configs: LauncherConfig[] = [
      { ...DEFAULT_CONFIG, role: 'work', spawnMode: 'conversation', baseCommand: 'claude' },
      { ...DEFAULT_CONFIG, role: 'work', spawnMode: 'remote', baseCommand: 'claude' },
      { ...DEFAULT_CONFIG, role: 'strike', baseCommand: 'claude' },
      { ...DEFAULT_CONFIG, role: 'work', harness: 'codex', model: 'codex-4o', codexHome: '/agents/a/codex-home-v2' },
    ];
    for (const config of configs) {
      const script = generateLauncherScript(config);
      expect(script).not.toContain('--role ');
      expect(script).not.toContain('--no-chrome');
    }
  });

  it('codex launchers write the config block after exporting CODEX_HOME and before starting codex', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG, role: 'work', harness: 'codex', model: 'codex-4o', codexHome: '/agents/a/codex-home-v2',
    });
    const lines = script.split('\n');
    const exportIndex = lines.indexOf("export CODEX_HOME='/agents/a/codex-home-v2'");
    const stepIndex = lines.indexOf(
      `pan skills launch-settings --harness codex --cwd '/workspace/project' --codex-home "$CODEX_HOME" || echo "[launcher] WARNING: skill overrides not applied" >&2`,
    );
    const deftIndex = lines.indexOf(
      `if [ -f "$CODEX_HOME/overdeck-deft.env" ]; then while IFS= read -r PAN_DEFT_LINE; do case "$PAN_DEFT_LINE" in DEFT_DIRECTIVE_DISABLE=1) export DEFT_DIRECTIVE_DISABLE=1 ;; DEFT_ORCHESTRATOR=overdeck) export DEFT_ORCHESTRATOR=overdeck ;; DEFT_RUN_SUMMARY_PATH=overdeck) export DEFT_RUN_SUMMARY_PATH='/workspace/project/.overdeck/deft-run-summary.jsonl' ;; esac; done < "$CODEX_HOME/overdeck-deft.env"; fi`,
    );
    const codexIndex = lines.findIndex(line => /\bcodex exec\b/.test(line));
    expect(exportIndex).toBeGreaterThan(-1);
    expect(stepIndex).toBeGreaterThan(exportIndex);
    expect(deftIndex).toBe(stepIndex + 1);
    expect(codexIndex).toBeGreaterThan(deftIndex);
    expect(script).not.toContain('--harness claude-code');
    expect(script).not.toContain(SETTINGS_ARG);
  });

  describe('Codex available-skills file (PAN-6211)', () => {
    const CODEX_HOME = '/agents/a/codex-home-v2';
    const AVAILABLE = `${CODEX_HOME}/overdeck-available-skills.md`;
    const codexConfig = (overrides: Partial<LauncherConfig>): LauncherConfig => ({
      ...DEFAULT_CONFIG,
      role: 'work',
      harness: 'codex',
      model: 'codex-4o',
      codexHome: CODEX_HOME,
      appendSystemPromptFiles: ['/ctx/layers.md'],
      ...overrides,
    });

    it('cats the file into developer_instructions and empties it before the skill step', () => {
      const script = generateLauncherScript(codexConfig({ codexMode: 'tui' }));
      expect(script).toContain(`"developer_instructions=$(cat '/ctx/layers.md' '${AVAILABLE}' 2>/dev/null)"`);
      const reset = script.indexOf(': > "$CODEX_HOME/overdeck-available-skills.md"');
      expect(reset).toBeGreaterThan(-1);
      expect(script.indexOf('pan skills launch-settings --harness codex')).toBeGreaterThan(reset);
    });

    it('passes the file to the app-server host as optional', () => {
      const script = generateLauncherScript(codexConfig({ codexMode: 'app-server', codexEffort: 'high' }));
      expect(script).toContain(`--developer-instructions-file '/ctx/layers.md' --optional-developer-instructions-file '${AVAILABLE}'`);
    });

    it('leaves a remote Codex launch without the file or the flag', () => {
      for (const codexMode of ['tui', 'app-server'] as const) {
        const script = generateLauncherScript(codexConfig({ codexMode, codexEffort: 'high', spawnMode: 'remote' }));
        expect(script).not.toContain('overdeck-available-skills.md');
        expect(script).not.toContain('--optional-developer-instructions-file');
      }
    });
  });

  it('remote and ohmypi launchers get no skill-override step', () => {
    const remote = generateLauncherScript({ ...DEFAULT_CONFIG, role: 'work', spawnMode: 'remote', baseCommand: 'claude' });
    const ohmypi = generateLauncherScript({
      ...DEFAULT_CONFIG, role: 'work', harness: 'ohmypi', piMode: 'tui', piEffort: 'high', piSessionDir: '/x/sessions', piExtensionPath: '/x/dist/index.js',
    });
    for (const script of [remote, ohmypi]) {
      expect(script).not.toContain('pan skills launch-settings');
      expect(script).not.toContain('PAN_SKILL_SETTINGS');
      expect(script).not.toContain('PAN_SKILL_PLUGIN_DIR');
    }
  });

  const PLUGIN_DIR_ARG = '${PAN_SKILL_PLUGIN_DIR:+--plugin-dir "$PAN_SKILL_PLUGIN_DIR"}';

  it('passes the per-launch skill pack link and plugin dir after the settings arg (PAN-4334)', () => {
    const script = generateLauncherScript({
      ...DEFAULT_CONFIG, role: 'work', spawnMode: 'conversation', baseCommand: 'claude', sessionId: 'sess-conv',
    });
    const link = `${tempHome}/launch/sess-conv/skill-packs`;
    expect(script).toContain(`--plugin-link '${link}'`);
    expect(script).toContain(`if [ -d '${link}' ]; then PAN_SKILL_PLUGIN_DIR='${link}'; else PAN_SKILL_PLUGIN_DIR=''; fi`);
    expect(script).toContain(`${SETTINGS_ARG} ${PLUGIN_DIR_ARG}`);
  });

  it('prefers managedStateKey, then agentId, for the link key', () => {
    const managed = generateLauncherScript({
      ...DEFAULT_CONFIG, baseCommand: 'claude', managedStateKey: 'agent-pan-1', overdeckEnv: { agentId: 'other' }, sessionId: 's',
    });
    expect(managed).toContain(`--plugin-link '${tempHome}/launch/agent-pan-1/skill-packs'`);
    const agent = generateLauncherScript({ ...DEFAULT_CONFIG, baseCommand: 'claude', overdeckEnv: { agentId: 'agent-pan-2' } });
    expect(agent).toContain(`--plugin-link '${tempHome}/launch/agent-pan-2/skill-packs'`);
  });

  it('skips the skill pack link without a usable launch key', () => {
    for (const config of [
      { ...DEFAULT_CONFIG, baseCommand: 'claude' },
      { ...DEFAULT_CONFIG, baseCommand: 'claude', sessionId: '../escape' },
    ]) {
      const script = generateLauncherScript(config);
      expect(script).toContain(SETTINGS_ARG);
      expect(script).not.toContain('--plugin-link');
      expect(script).not.toContain('PAN_SKILL_PLUGIN_DIR');
    }
  });
});

describe('launcher reads declared harness capabilities (PAN-4562)', () => {
  const ACP_FIELDS = { acpAgentId: 'conv-r', acpProvider: 'kimi', acpWorkspace: '/workspace/project', acpBinaryPath: '/opt/bin/kimi' } as const;
  const HARNESS_FIELDS: Record<string, Partial<LauncherConfig>> = {
    'claude-code': { baseCommand: 'claude' },
    ohmypi: { piEffort: 'high', piExtensionPath: '/x/dist/index.js', piFifoPath: '/x/rpc.in', piSessionDir: '/x/sessions' },
    codex: {},
    acp: ACP_FIELDS,
    'kimi-code': { kimiCodeModel: 'kimi-code/k3', kimiCodeEffort: 'high' },
    opencode: ACP_FIELDS,
    'prime-agent': { model: 'gpt-5.5', primeAgent: { agentId: 'conv-r', binaryPath: '/opt/prime/bin/prime-agent', provider: 'openai', workspace: '/workspace/project', contextFile: '/tmp/ctx.md' } },
  };
  const launcher = (harness: NonNullable<LauncherConfig['harness']>, extra: Partial<LauncherConfig> = {}) => generateLauncherScript({
    ...DEFAULT_CONFIG,
    harness,
    managedStateKey: 'conv-r',
    acpContextFile: '/tmp/ctx.md',
    ...HARNESS_FIELDS[harness],
    ...extra,
  });

  it.each([
    ['claude-code', 'append-system-prompt-file'],
    ['ohmypi', 'append-system-prompt'],
    ['codex', 'developer_instructions'],
    ['acp', 'acp-initial-context'],
    ['kimi-code', 'initial-message-envelope'],
    ['opencode', 'acp-initial-context'],
    ['prime-agent', 'prime-agent-append-system-prompt'],
  ] as const)('%s records the %s context receipt channel', (harness, channel) => {
    expect(launcher(harness)).toContain(`context-receipt.json' '${channel}' `);
  });

  it('passes the host effort flag for opencode and not for acp', () => {
    expect(launcher('opencode', { acpEffort: 'high' })).toContain("--effort 'high'");
    expect(launcher('acp', { acpEffort: 'high' })).not.toContain('--effort');
  });
});

