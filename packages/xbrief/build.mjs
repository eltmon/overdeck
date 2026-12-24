// React, icons and the existing DAG component resolve from the frontend workspace.
import { mkdir, copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const pkg = import.meta.dir,
  ui = resolve(pkg, '../../src/dashboard/frontend'),
  src = resolve(ui, 'src/components/xbrief/document'),
  out = resolve(pkg, 'dist');
await mkdir(out, { recursive: true });
const build = await Bun.build({
  entrypoints: [src + '/app.jsx'],
  target: 'browser',
  outdir: out,
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
});
if (!build.success) throw new AggregateError(build.logs);
// The shared map's module CSS. The page does not load it: style.css has the viewer's own rules for the map.
await rm(out + '/app.css', { force: true });
for (const name of ['Geist', 'GeistMono']) {
  await copyFile(ui + '/public/fonts/' + name + '-Variable.woff2', out + '/' + name + '.woff2');
  await copyFile(ui + '/public/fonts/OFL-' + name + '.txt', out + '/OFL-' + name + '.txt');
}
for (const lib of ['react', 'react-dom', 'lucide-react'])
  await copyFile(resolve(Bun.resolveSync(lib + '/package.json', ui), '../LICENSE'), out + '/LICENSE-' + lib);
await writeFile(
  out + '/style.css',
  (await readFile(pkg + '/fonts.css', 'utf8')) +
    (await readFile(ui + '/src/themes/blueprint.css', 'utf8')) +
    (await readFile(src + '/style.css', 'utf8')) +
    (await readFile(src + '/dashboard-theme.css', 'utf8')),
);
await writeFile(
  out + '/index.html',
  '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>xBRIEF · Plan viewer and editor</title><link rel="stylesheet" href="./style.css"><body><div id="app"></div><script type="module" src="./app.js"></script></body></html>',
);
