// Run with Bun from the repository checkout. Keep the original HTML intact.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ui = resolve(import.meta.dir, '../../../../../src/dashboard/frontend');
const build = await Bun.build({
  entrypoints: [resolve(import.meta.dir, 'app.jsx')],
  target: 'browser',
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [
    {
      name: 'dashboard dependencies',
      setup(builder) {
        builder.onResolve({ filter: /^(react|react-dom|lucide-react)(\/|$)/ }, ({ path }) => ({
          path: Bun.resolveSync(path, ui),
        }));
      },
    },
  ],
});
if (!build.success) throw new AggregateError(build.logs);
const fonts = ['Geist', 'GeistMono'].map((name) => {
  const data = readFileSync(resolve(ui, 'public/fonts', name + '-Variable.woff2'), 'base64');
  return `@font-face{font-family:"${name.replace('Mono', ' Mono')}";font-weight:100 900;src:url(data:font/woff2;base64,${data}) format('woff2')}`;
});
const css = readFileSync(resolve(import.meta.dir, 'style.css'), 'utf8');
const js = Buffer.from(await build.outputs[0].arrayBuffer()).toString('base64');
writeFileSync(
  process.argv[2] || 'preview.html',
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>xBRIEF · Plan viewer and editor</title><style>${fonts.join('\n')}${css}</style><div id="app"></div><script src="data:text/javascript;base64,${js}"></script></html>`,
);
