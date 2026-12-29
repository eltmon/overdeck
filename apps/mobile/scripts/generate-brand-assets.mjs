#!/usr/bin/env node
// Render the phone app's launcher icons (PAN-4841 D-8) and launch-screen resources (PAN-7943).
//
//   node apps/mobile/scripts/generate-brand-assets.mjs
//
// Icons: src/dashboard/frontend/public/favicon.svg, centred on #202020 (the PWA background). Each
// icon PNG is overwritten at its current pixel size, so no Xcode or Android resource list changes.
// Launch screen: apps/mobile/src/shell/launchArt.ts, which the WebView draws too. The mark has a
// fixed size in points and dp, and light and dark colors.
// Run it again after the mark or the colors change and commit the outputs.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

import { LAUNCH_COLORS, LAUNCH_MARK, LAUNCH_MARK_SIZE, LAUNCH_MARK_VIEWBOX } from '../src/shell/launchArt.ts';

const BACKGROUND = '#202020';
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const mobile = join(repoRoot, 'apps/mobile');
const markSvg = readFileSync(join(repoRoot, 'src/dashboard/frontend/public/favicon.svg'));
const MARK_VIEWBOX = 32;

const iosAssets = join(mobile, 'ios/App/App/Assets.xcassets');
const androidRes = join(mobile, 'android/app/src/main/res');

/** The mark as a PNG buffer, `size` pixels square, on a transparent background. */
async function renderMark(size) {
  const density = (72 * size) / MARK_VIEWBOX;
  return sharp(markSvg, { density }).resize(size, size).png().toBuffer();
}

/**
 * Draw the mark centred on a `width` × `height` canvas.
 * `markRatio` is the mark's size as a share of the shorter side. A null `background` keeps the
 * canvas transparent; `round` clips the result to a circle.
 */
async function compose(width, height, { markRatio, background, round = false }) {
  const markSize = Math.round(Math.min(width, height) * markRatio);
  const mark = await renderMark(markSize);
  const fill = background ?? { r: 0, g: 0, b: 0, alpha: 0 };
  let image = sharp({ create: { width, height, channels: 4, background: fill } }).composite([
    { input: mark, left: Math.round((width - markSize) / 2), top: Math.round((height - markSize) / 2) },
  ]);
  if (round) {
    const r = Math.min(width, height) / 2;
    const circle = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><circle cx="${width / 2}" cy="${height / 2}" r="${r}" fill="#fff"/></svg>`,
    );
    image = sharp(await image.png().toBuffer()).composite([{ input: circle, blend: 'dest-in' }]);
  }
  return image;
}

async function write(file, options, finish = (image) => image) {
  const { width, height } = await sharp(file).metadata();
  const image = finish(await compose(width, height, options));
  await image.png().toFile(file);
  console.log(`${relative(repoRoot, file)} ${width}x${height}`);
}

// iOS app icon: Apple rejects icons with an alpha channel.
await write(
  join(iosAssets, 'AppIcon.appiconset/AppIcon-512@2x.png'),
  { markRatio: 0.7, background: BACKGROUND },
  (image) => image.flatten({ background: BACKGROUND }).removeAlpha(),
);

// Android launcher icons, per density.
for (const dir of readdirSync(androidRes).filter((name) => name.startsWith('mipmap-') && !name.includes('anydpi')).sort()) {
  await write(join(androidRes, dir, 'ic_launcher.png'), { markRatio: 0.7, background: BACKGROUND });
  await write(join(androidRes, dir, 'ic_launcher_round.png'), { markRatio: 0.7, background: BACKGROUND, round: true });
  // Adaptive-icon foreground: the mark stays inside the 66 dp safe zone of the 108 dp layer.
  await write(join(androidRes, dir, 'ic_launcher_foreground.png'), { markRatio: 0.46, background: null });
}

// Launch screen. `write` keeps a file's size, so these have their own writers.
const { ring, hub, satellite } = LAUNCH_MARK;

function save(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  console.log(relative(repoRoot, file));
}
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

// iOS: the mark at 1x, 2x and 3x, and the background as a named color. LaunchScreen.storyboard centers them.
const darkAppearance = [{ appearance: 'luminosity', value: 'dark' }];
const info = { author: 'xcode', version: 1 };
const images = [];
for (const [mode, colors] of Object.entries(LAUNCH_COLORS)) {
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${LAUNCH_MARK_VIEWBOX} ${LAUNCH_MARK_VIEWBOX}" width="${LAUNCH_MARK_VIEWBOX}" height="${LAUNCH_MARK_VIEWBOX}" fill="none">
      <circle cx="${ring.cx}" cy="${ring.cy}" r="${ring.r}" stroke="${colors.ring}" stroke-width="${ring.strokeWidth}"/>
      <circle cx="${hub.cx}" cy="${hub.cy}" r="${hub.r}" fill="${colors.ring}"/>
      <circle cx="${satellite.cx}" cy="${satellite.cy}" r="${satellite.r}" fill="${colors.satellite}"/>
    </svg>`,
  );
  for (const scale of [1, 2, 3]) {
    const size = LAUNCH_MARK_SIZE * scale;
    const filename = `splash-${mode}@${scale}x.png`;
    const png = await sharp(svg, { density: (72 * size) / LAUNCH_MARK_VIEWBOX }).resize(size, size).png().toBuffer();
    save(join(iosAssets, 'Splash.imageset', filename), png);
    images.push({ ...(mode === 'dark' ? { appearances: darkAppearance } : {}), filename, idiom: 'universal', scale: `${scale}x` });
  }
}
save(join(iosAssets, 'Splash.imageset/Contents.json'), json({ images, info }));

const channel = (hex, at) => `0x${hex.slice(at, at + 2).toUpperCase()}`;
const iosColor = (hex) => ({
  'color-space': 'srgb',
  components: { alpha: '1.000', blue: channel(hex, 5), green: channel(hex, 3), red: channel(hex, 1) },
});
save(
  join(iosAssets, 'LaunchBackground.colorset/Contents.json'),
  json({
    colors: [
      { color: iosColor(LAUNCH_COLORS.light.background), idiom: 'universal' },
      { appearances: darkAppearance, color: iosColor(LAUNCH_COLORS.dark.background), idiom: 'universal' },
    ],
    info,
  }),
);

// Android: one vector, with its colors in values/ and values-night/. The system draws a splash icon on a
// 288 dp canvas and shows only the 192 dp circle in its center, so the mark has room on every side.
const SPLASH_CANVAS = 288;
const viewport = (LAUNCH_MARK_VIEWBOX * SPLASH_CANVAS) / LAUNCH_MARK_SIZE;
const offset = (viewport - LAUNCH_MARK_VIEWBOX) / 2;
const generated = '<!-- Written by apps/mobile/scripts/generate-brand-assets.mjs (PAN-7943). Do not edit. -->';
const circle = ({ cx, cy, r }) => {
  const x = +(offset + cx - r).toFixed(3);
  return `M${x},${+(offset + cy).toFixed(3)}a${r},${r} 0,1 0,${2 * r} 0a${r},${r} 0,1 0,-${2 * r} 0`;
};
save(
  join(androidRes, 'drawable/launch_mark.xml'),
  `<?xml version="1.0" encoding="utf-8"?>
${generated}
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="${SPLASH_CANVAS}dp"
    android:height="${SPLASH_CANVAS}dp"
    android:viewportWidth="${viewport}"
    android:viewportHeight="${viewport}">
    <path
        android:pathData="${circle(ring)}"
        android:strokeColor="@color/launch_ring"
        android:strokeWidth="${ring.strokeWidth}" />
    <path
        android:fillColor="@color/launch_ring"
        android:pathData="${circle(hub)}" />
    <path
        android:fillColor="@color/launch_satellite"
        android:pathData="${circle(satellite)}" />
</vector>
`,
);
for (const [mode, dir] of [['light', 'values'], ['dark', 'values-night']]) {
  const colors = LAUNCH_COLORS[mode];
  save(
    join(androidRes, dir, 'launch_colors.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
${generated}
<resources>
    <color name="launch_background">${colors.background}</color>
    <color name="launch_ring">${colors.ring}</color>
    <color name="launch_satellite">${colors.satellite}</color>
</resources>
`,
  );
}
