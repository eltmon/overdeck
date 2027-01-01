#!/usr/bin/env node
// PAN-8390: starts the packaged desktop app once with a fresh home folder and checks its window, its page and its quit.
//   node check-app-starts.mjs <executable> <output folder>
// The output folder gets the log of the app and the pictures. Steps and use by hand: docs/BUILD.md, "Start check on the Mac".
import { execFile } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { _electron } from "playwright-core";

const PORT = 7825;
const COMPOSER = '[data-testid="home-composer-input"]';
const PICTURE_LIMIT_MS = 10_000;
const run = promisify(execFile);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** The lines of `ps -axww -o pid=,command=` whose program lies inside the app's folder. */
export function appProcesses(psOutput, bundle) {
  return psOutput.split("\n").flatMap((line) => {
    const [, pid, command] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? [];
    return command?.startsWith(`${bundle}${sep}`) ? [{ pid: Number(pid), command }] : [];
  });
}

/** The `.app` folder on a Mac, and the folder of the executable elsewhere. Resolved, as `ps` shows it. */
function bundleOf(executable) {
  const path = existsSync(executable) ? realpathSync(executable) : resolve(executable);
  const end = path.indexOf(`.app${sep}`);
  return end < 0 ? dirname(path) : path.slice(0, end + ".app".length);
}

function portFree(port) {
  return new Promise((done) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      done(false);
    });
    socket.once("error", () => done(true));
  });
}

/** One named step with its limit. `note` keeps what was seen last, for the reason of a timeout. */
async function step(name, seconds, work) {
  const started = Date.now();
  let seen = "";
  let over = false;
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      over = true;
      reject(new Error(`not within ${seconds} s${seen ? `: ${seen}` : ""}`));
    }, seconds * 1_000);
  });
  /** Asks again until the probe answers with something, or the limit of the step ends it. */
  const until = async (everyMs, probe) => {
    while (!over) {
      const answer = await probe();
      if (answer) return answer;
      await sleep(everyMs);
    }
    return undefined;
  };
  try {
    const result = await Promise.race([work({ until, note: (text) => (seen = text) }), limit]);
    console.log(`ok ${name} (${((Date.now() - started) / 1_000).toFixed(1)} s)`);
    return result;
  } catch (error) {
    throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { step: name });
  } finally {
    clearTimeout(timer);
  }
}

/** Nothing of the caller's environment: a release run holds signing secrets. `CI` stops the installs of a first start. */
function appEnvironment(home) {
  const passed = ["TMPDIR", "USER", "LOGNAME", "LANG", ...(process.platform === "linux" ? ["DISPLAY", "XAUTHORITY"] : [])];
  return {
    ...Object.fromEntries(passed.flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
    HOME: home,
    // A tmux socket does not follow HOME: without this the app would share the tmux server of the caller's own Overdeck.
    TMUX_TMPDIR: home,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    CI: "true",
    OVERDECK_TELEMETRY: "0",
  };
}

async function visiblePages(app) {
  const pages = [];
  for (const page of app.windows()) {
    // A window can close while it is asked.
    const visible = await app.browserWindow(page).then((handle) => handle.evaluate((win) => win.isVisible())).catch(() => false);
    if (visible) pages.push(page);
  }
  return pages;
}

/** Runs the six steps and returns the exit code. `portIsFree` is an argument so that a test needs no free port. */
export async function checkAppStarts({ executable, out, portIsFree = () => portFree(PORT) }) {
  // An app that dies at once also makes Playwright reject promises that nobody awaits.
  const logRejection = (reason) => console.error(`unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
  process.on("unhandledRejection", logRejection);

  mkdirSync(out, { recursive: true });
  const logFile = join(out, "app.log");
  writeFileSync(logFile, "");
  const log = (text) => appendFileSync(logFile, text);
  // Short: a socket path on a Mac has at most 104 characters.
  const home = realpathSync(mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "start-")));
  const userData = join(home, "user-data");
  const bundle = bundleOf(executable);

  let app;
  let child;
  let page;

  const pictures = async () => {
    await page?.screenshot({ path: join(out, "window.png"), timeout: PICTURE_LIMIT_MS }).catch((error) => log(`no picture of the window: ${error.message}\n`));
    if (process.platform !== "darwin") return;
    await run("screencapture", ["-x", join(out, "screen.png")], { timeout: PICTURE_LIMIT_MS }).catch((error) => log(`no picture of the screen: ${error.message}\n`));
  };
  const serverLogs = () => {
    const folder = join(home, ".overdeck", "logs");
    if (!existsSync(folder)) return;
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isFile() && entry.name !== "app.log") copyFileSync(join(folder, entry.name), join(out, entry.name));
    }
  };

  try {
    await step("port 7825 is free", 10, async () => {
      if (!(await portIsFree())) throw new Error(`a program already listens on port ${PORT}, and it would answer in place of the app`);
    });

    await step("the app launches", 60, async () => {
      mkdirSync(userData, { recursive: true });
      // The question "Start Overdeck automatically?" is a dialog that can hold back a quit.
      writeFileSync(join(userData, "desktop-settings.json"), JSON.stringify({ autoStart: { nagDismissed: true } }));
      app = await _electron.launch({ executablePath: executable, args: [`--user-data-dir=${userData}`], env: appEnvironment(home), timeout: 55_000 });
      child = app.process();
      child.stdout?.on("data", (chunk) => log(chunk));
      child.stderr?.on("data", (chunk) => log(chunk));
      const used = await app.evaluate(({ app: electron }) => electron.getPath("userData"));
      if (!resolve(used).startsWith(`${home}${sep}`)) throw new Error(`the app keeps its user data in ${used}, outside the fresh home ${home}`);
    });

    await step("the window appears", 120, async ({ until, note }) => {
      await app.firstWindow({ timeout: 0 });
      await until(200, async () => {
        const visible = await visiblePages(app);
        page = visible[0] ?? app.windows()[0];
        note(`${app.windows().length} window(s), none visible`);
        return visible.length > 0;
      });
    });

    await step("the window shows the dashboard", 45, async ({ until, note }) => {
      await until(500, async () => {
        for (const candidate of await visiblePages(app)) {
          page = candidate;
          note(`the visible window shows ${candidate.url()} without the Home composer`);
          if (candidate.url().startsWith("http://127.0.0.1:") && (await candidate.locator(COMPOSER).isVisible().catch(() => false))) return true;
        }
        return false;
      });
    });
    await pictures();

    await step("the app quits", 15, async () => {
      const ended = child.exitCode !== null || child.signalCode !== null ? undefined : new Promise((done) => child.once("exit", done));
      // `close` calls `app.quit()`. Its promise is not awaited: it also waits until the app's output pipes are
      // closed, and a server that outlives the app by design (tmux) inherits them.
      app.close().catch((error) => log(`close: ${error.message}\n`));
      await ended;
      if (child.exitCode !== 0) throw new Error(`the app ended with code ${child.exitCode} and signal ${child.signalCode}`);
    });

    await step("no process of the app is left", 10, async ({ until, note }) => {
      // Windows has no `ps`, and the check does not run on a packaged app there.
      await until(500, async () => {
        const left = appProcesses((await run("ps", ["-axww", "-o", "pid=,command="], { maxBuffer: 16 * 1024 * 1024 })).stdout, bundle);
        note(left.map((entry) => `${entry.pid} ${entry.command}`).join("; "));
        return left.length === 0;
      });
    });
    return 0;
  } catch (error) {
    // The first line names the step; a launch error goes on with Playwright's whole call log.
    const reason = error.message.split("\n")[0];
    console.log(`::error title=Mac app start::${error.step ?? "the check"}: ${reason}`);
    log(`\n${error.step ?? "the check"}: ${error.message}\n`);
    await pictures();
    if (child?.pid) {
      // Playwright starts the app as the leader of its own process group, except on Windows. The group
      // can hold the server after the app has ended.
      try {
        process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL");
      } catch (killError) {
        if (killError.code !== "ESRCH") log(`could not kill the app: ${killError.message}\n`);
      }
    }
    return 1;
  } finally {
    try {
      serverLogs();
      rmSync(home, { recursive: true, force: true });
    } catch (error) {
      log(`could not collect or remove the fresh home: ${error.message}\n`);
    }
    process.off("unhandledRejection", logRejection);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [executable, out] = process.argv.slice(2);
  if (!executable || !out) {
    console.error("usage: node check-app-starts.mjs <executable> <output folder>");
    process.exit(2);
  }
  // A handle that the app or Playwright left open must not hold the job.
  process.exit(await checkAppStarts({ executable, out }));
}
