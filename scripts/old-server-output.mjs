/**
 * PAN-7810: the server build writes files with a new name for each new content, and never removed the old ones.
 *
 * The bundler cannot empty the folder itself: `public/`, `prompts/` and the spawn helpers of other steps are in it. And a
 * dashboard that runs from the folder still loads some of its files later, so nothing goes while there is one.
 *
 * Only Node's own modules: the build of a fresh checkout runs this too.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

const PROC = '/proc';

/** Device and inode, so that a folder is the same one under another path too, as in a container. */
function identity(folder) {
  const { dev, ino } = statSync(folder, { bigint: true });
  return `${dev}:${ino}`;
}

/** The running Node scripts: `script` as it was typed, and `folder`, a path to its folder that can be read from here. */
function runningScripts() {
  if (existsSync(`${PROC}/self/cmdline`)) {
    return readdirSync(PROC).filter((name) => /^\d+$/.test(name)).flatMap((pid) => {
      let words;
      try {
        words = readFileSync(`${PROC}/${pid}/cmdline`, 'utf8').split('\0');
      } catch {
        return []; // It ended in the meantime.
      }
      return words.slice(1).filter((word) => word.endsWith('.js'))
        .map((script) => ({ pid, script, folder: `${PROC}/${pid}/${isAbsolute(script) ? 'root' : 'cwd/'}${dirname(script)}` }));
    });
  }
  // macOS. The words are not separated there: of a path with a space only the end is found, and then nothing is removed.
  return execFileSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n').flatMap((line) => {
    const [, pid, script] = line.match(/^\s*(\d+)\s.*?(\S*dist\/dashboard\/[\w-]+\.js)(?=\s|$)/) ?? [];
    return pid ? [{ pid, script, folder: isAbsolute(script) ? dirname(script) : null }] : [];
  });
}

/** The process that runs one of these scripts from this folder. A dashboard whose folder cannot be read counts as one. */
function findUser(folder, scripts) {
  const own = identity(folder);
  return runningScripts().find((process) => {
    if (!scripts.includes(process.script.split('/').at(-1))) return false;
    try {
      return process.folder === null || identity(process.folder) === own;
    } catch (error) {
      return error?.code !== 'ENOENT' && process.script.includes('dist/dashboard/');
    }
  });
}

/**
 * Removes the `.js` files right in `folder` that are not in `written`, with their `.map`. `scripts` are the files that
 * are started as a process. Never throws: the build is good, whatever happens here.
 */
export function removeOldOutput(folder, written, scripts, say = console.log) {
  try {
    const old = readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.js(\.map)?$/.test(entry.name) && !written.has(entry.name.replace(/\.map$/, ''))).map((entry) => entry.name);
    if (old.length === 0) return;
    const user = findUser(folder, scripts);
    if (user) {
      say(`${old.length} files of older builds stay in ${folder}: process ${user.pid} runs from it. The next build without it removes them.`);
      return;
    }
    for (const name of old) rmSync(`${folder}/${name}`, { force: true });
    say(`Removed ${old.length} files of older builds from ${folder}.`);
  } catch (error) {
    say(`Files of older builds stay in ${folder}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
