#!/usr/bin/env node
/**
 * Side-by-side evidence for PAN-6688 (WI-11): the report's Gource video and
 * its live timelapse at matching history dates.
 *
 * For 10%, 50% and 95% of history it writes compare-<pct>.png (video | live,
 * both scaled to 600 px tall), and a caption shot compare-caption.png taken
 * while playing across the "Merge train" milestone. compare.json records the
 * ink fraction of both halves (share of pixels whose summed |ΔRGB| from the
 * background exceeds 24), the player's frame counts, the label count and the
 * tree's bounding box as a fraction of the stage.
 *
 * Matching dates (D41): the video's clock is calibrated from its own
 * month-label changes, never from a replay of the Gource flags. The changes
 * must equal the UTC month starts between the first and last event; map each
 * change to its month start and interpolate linearly in history time.
 *
 * Usage: node scripts/token-report/compare-timelapse.mjs [--out <dir>]
 *          [--video-seconds 10=<s>,50=<s>,95=<s>,caption=<s>]
 *   (default --out .pan/uat/pan-6688). Needs ffmpeg and ffprobe on PATH.
 */

import { spawnSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { REPORT_DIR, openLiveView, serveReport } from './report-server.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const VIDEO = join(REPORT_DIR, 'gource.mp4');
const VIEWPORT = { width: 1280, height: 720 };
const POINTS = [10, 50, 95];
const DAY = 86_400;
/** The video's background and the report's live theme background (#0e1628). */
const BACKGROUND = [0x0e, 0x16, 0x28];
const INK_THRESHOLD = 24;
/** The video frame above its bottom title strip. */
const VIDEO_INK_ROWS = 730;
/** The month label's crop in the 1024x768 video, sampled at 20 fps. */
const MONTH_CROP = { w: 300, h: 60, x: 724, y: 700 };
const MONTH_FPS = 20;
const MERGE_TRAIN = 'Merge train';

function arg(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const OUT = resolve(arg('--out') ?? join(ROOT, '.pan', 'uat', 'pan-6688'));
const overrides = parseOverrides(arg('--video-seconds'));

function parseOverrides(text) {
  if (!text) return null;
  const out = {};
  for (const part of text.split(',')) {
    const [key, value] = part.split('=');
    const seconds = Number(value);
    if (!key || !Number.isFinite(seconds)) throw new Error(`--video-seconds: bad entry "${part}"`);
    out[key.trim()] = seconds;
  }
  return out;
}

/** Runs a tool and returns stdout as a Buffer; throws with stderr on failure. */
function run(command, args) {
  const result = spawnSync(command, args, { maxBuffer: 1 << 30 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed: ${result.stderr.toString().slice(-2000)}`);
  return result.stdout;
}

function requireTools() {
  for (const tool of ['ffmpeg', 'ffprobe']) {
    const probe = spawnSync(tool, ['-version'], { stdio: 'ignore' });
    if (probe.error || probe.status !== 0) {
      console.error('compare-timelapse needs ffmpeg and ffprobe on PATH');
      process.exit(2);
    }
  }
}

function videoDuration() {
  return Number(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', VIDEO]).toString().trim());
}

/** Seconds at which the video's month label changes (D41). */
function monthChangeSeconds() {
  const { w, h, x, y } = MONTH_CROP;
  const raw = run('ffmpeg', ['-v', 'error', '-i', VIDEO, '-vf', `fps=${MONTH_FPS},crop=${w}:${h}:${x}:${y},format=gray`, '-f', 'rawvideo', '-']);
  const size = w * h;
  const frames = Math.floor(raw.length / size);
  const changes = [];
  for (let f = 1; f < frames; f++) {
    let differing = 0;
    for (let i = 0; i < size; i += 7) if (Math.abs(raw[f * size + i] - raw[(f - 1) * size + i]) > 40) differing += 1;
    if (differing > 40) changes.push(f / MONTH_FPS);
  }
  return changes;
}

/** UTC month starts strictly between `first` and `end` (unix seconds). */
function monthStartsBetween(first, end) {
  const starts = [];
  const date = new Date(first * 1000);
  let year = date.getUTCFullYear();
  let month = date.getUTCMonth() + 1;
  for (;;) {
    if (month === 12) {
      year += 1;
      month = 0;
    }
    const t = Date.UTC(year, month, 1) / 1000;
    if (t >= end) return starts;
    if (t > first) starts.push(t);
    month += 1;
  }
}

/** D41: maps history time t to video seconds using the calibrated month starts. */
function videoSecondsFor(t, first, starts, changes, duration) {
  const knots = [[first, 0], ...starts.map((start, k) => [start, changes[k]])];
  let seconds;
  if (t >= knots[knots.length - 1][0]) {
    const [[t0, s0], [t1, s1]] = knots.slice(-2);
    seconds = s1 + ((t - t1) * (s1 - s0)) / (t1 - t0);
  } else {
    let k = 0;
    while (t >= knots[k + 1][0]) k += 1;
    const [[t0, s0], [t1, s1]] = [knots[k], knots[k + 1]];
    seconds = s0 + ((t - t0) * (s1 - s0)) / (t1 - t0);
  }
  return Math.min(Math.max(seconds, 0), duration - 0.05);
}

/** Moves a date within 2 history days of a UTC month boundary to 3 days later (D41). */
function awayFromMonthBoundary(t) {
  const date = new Date(t * 1000);
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000;
  const next = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / 1000;
  return t - start < 2 * DAY || next - t < 2 * DAY ? t + 3 * DAY : t;
}

function extractVideoFrame(seconds, file) {
  run('ffmpeg', ['-v', 'error', '-y', '-ss', seconds.toFixed(3), '-i', VIDEO, '-frames:v', '1', file]);
}

function composite(left, right, file) {
  run('ffmpeg', ['-v', 'error', '-y', '-i', left, '-i', right, '-filter_complex', '[0]scale=-2:600[a];[1]scale=-2:600[b];[a][b]hstack', file]);
}

/** Share of pixels whose summed |ΔRGB| from BACKGROUND exceeds INK_THRESHOLD; `rows` crops to the top rows. */
function inkFraction(file, rows) {
  const filter = rows ? ['-vf', `crop=iw:${rows}:0:0`] : [];
  const raw = run('ffmpeg', ['-v', 'error', '-i', file, ...filter, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  let ink = 0;
  for (let i = 0; i < raw.length; i += 3) {
    const d = Math.abs(raw[i] - BACKGROUND[0]) + Math.abs(raw[i + 1] - BACKGROUND[1]) + Math.abs(raw[i + 2] - BACKGROUND[2]);
    if (d > INK_THRESHOLD) ink += 1;
  }
  return Math.round((ink / (raw.length / 3)) * 1000) / 1000;
}

/** Waits `count` animation frames in the page. */
async function frames(page, count) {
  await page.evaluate(
    (n) =>
      new Promise((done) => {
        let left = n;
        const step = () => (--left <= 0 ? done() : requestAnimationFrame(step));
        requestAnimationFrame(step);
      }),
    count,
  );
}

/** Pauses, seeks, settles and measures the live view at history time t. */
async function liveAt(page, t, file) {
  await page.evaluate((target) => {
    window.__tl.pause();
    window.__tl.seek(target);
  }, t);
  await frames(page, 60);
  await page.locator('#live-timelapse-stage .tl-stage').screenshot({ path: file });
  return page.evaluate((target) => {
    const debug = window.__tlDebug;
    const stage = document.querySelector('#live-timelapse-stage .tl-stage').getBoundingClientRect();
    // Every directory with an alive file at t, from a replay of the events.
    const alive = new Set();
    for (const event of window.__compareEvents) {
      if (event.t > target) break;
      if (event.action === 'D') alive.delete(event.path);
      else alive.add(event.path);
    }
    const dirs = new Set();
    for (const path of alive) for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) dirs.add(path.slice(0, slash));
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const dir of dirs) {
      const pos = debug.directoryScreenPos(dir);
      if (!pos) continue;
      minX = Math.min(minX, pos.x);
      maxX = Math.max(maxX, pos.x);
      minY = Math.min(minY, pos.y);
      maxY = Math.max(maxY, pos.y);
    }
    const round = (v) => Math.round(v * 1000) / 1000;
    return {
      month: window.OverdeckTimelapse.monthLabel(target),
      counts: debug.frameCounts(),
      labels: debug.labels().length,
      treeBoxFrac: [round((maxX - minX) / stage.width), round((maxY - minY) / stage.height)],
    };
  }, t);
}

requireTools();
/** Single video and live frames before compositing; removed at the end. */
const WORK = join(OUT, '.work');
await mkdir(WORK, { recursive: true });
const duration = videoDuration();
const report = await serveReport();
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  await page.goto(`${report.url}?debug=1`, { waitUntil: 'load' });
  await openLiveView(page);
  const history = await page.evaluate(async () => {
    const data = window.OverdeckTimelapse.unpack(await (await fetch('timelapse/data.json')).json());
    window.__compareEvents = data.events;
    window.__tl.pause();
    return { first: data.events[0].t, end: data.events[data.events.length - 1].t, milestones: data.milestones ?? [] };
  });

  let starts = [];
  let changes = [];
  if (!overrides) {
    starts = monthStartsBetween(history.first, history.end);
    changes = monthChangeSeconds();
    if (changes.length !== starts.length) {
      console.error(`found ${changes.length} month-label changes for ${starts.length} month starts`);
      console.error("could not calibrate the video's month boundaries; pass --video-seconds");
      process.exit(1);
    }
  }
  const videoSeconds = (key, t) => overrides?.[key] ?? videoSecondsFor(t, history.first, starts, changes, duration);

  const points = [];
  for (const pct of POINTS) {
    const t = awayFromMonthBoundary(history.first + (history.end - history.first) * (pct / 100));
    const seconds = videoSeconds(String(pct), t);
    const videoFile = join(WORK, `video-${pct}.png`);
    const liveFile = join(WORK, `live-${pct}.png`);
    extractVideoFrame(seconds, videoFile);
    const live = await liveAt(page, t, liveFile);
    composite(videoFile, liveFile, join(OUT, `compare-${pct}.png`));
    points.push({
      pct,
      t: Math.round(t),
      month: live.month,
      videoSeconds: Math.round(seconds * 100) / 100,
      ink: { video: inkFraction(videoFile, VIDEO_INK_ROWS), live: inkFraction(liveFile) },
      labels: live.labels,
      bloom: live.counts.bloom,
      counts: live.counts,
      treeBoxFrac: live.treeBoxFrac,
    });
    console.log(JSON.stringify(points[points.length - 1]));
  }

  // Caption shot: play at 1x from one history day before "Merge train" until a caption shows.
  const milestone = history.milestones.find((m) => m.label.startsWith(MERGE_TRAIN));
  if (!milestone) throw new Error(`no "${MERGE_TRAIN}" milestone in data.json`);
  await page.evaluate((t) => {
    window.__tl.pause();
    window.__tl.setSpeed(1);
    window.__tl.seek(t);
    window.__tl.play();
  }, milestone.t - DAY);
  await page.waitForFunction(() => window.__tlDebug.captions().length >= 1, undefined, { timeout: 60_000, polling: 'raf' });
  await page.evaluate(() => window.__tl.pause());
  const captionT = await page.evaluate(() => window.__tl.getStats().t);
  const captionText = await page.evaluate(() => window.__tlDebug.captions().join(' / '));
  await page.locator('#live-timelapse-stage .tl-stage').screenshot({ path: join(WORK, 'live-caption.png') });
  const captionSeconds = videoSeconds('caption', captionT);
  extractVideoFrame(captionSeconds, join(WORK, 'video-caption.png'));
  composite(join(WORK, 'video-caption.png'), join(WORK, 'live-caption.png'), join(OUT, 'compare-caption.png'));

  const result = {
    video: { file: 'docs/token-spend-report/gource.mp4', seconds: duration, monthChanges: changes, overrides },
    points,
    caption: { text: captionText, t: Math.round(captionT), videoSeconds: Math.round(captionSeconds * 100) / 100 },
  };
  await writeFile(join(OUT, 'compare.json'), `${JSON.stringify(result, null, 2)}\n`);
  console.log(join(OUT, 'compare.json'));
} finally {
  await browser.close();
  await report.close();
  await rm(WORK, { recursive: true, force: true });
}
