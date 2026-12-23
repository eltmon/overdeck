#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { serve } from '../server.mjs';
const args = process.argv.slice(2);
const headless = args.includes('--no-open');
const [command, file, ...rest] = args.filter((a) => a !== '--no-open');
if (command === '--version') {
  console.log(createRequire(import.meta.url)('../package.json').version);
} else if (!['view', 'edit'].includes(command) || !file || rest.length) {
  console.error('Usage: npx @overdeck/xbrief view|edit <file> [--no-open]');
  process.exitCode = command === '--help' ? 0 : 1;
} else {
  try {
    const { url, warnings } = await serve(file, command === 'edit');
    for (const warning of warnings) console.warn(warning);
    console.log(url);
    console.log(command === 'edit' ? 'Edit mode. Review changes before saving.' : 'Read-only mode.');
    console.log('Press Ctrl+C to close the local server.');
    if (!headless) {
      const opener =
        process.platform === 'darwin'
          ? ['open']
          : process.platform === 'win32'
            ? ['rundll32.exe', 'url.dll,FileProtocolHandler']
            : ['xdg-open'];
      const child = spawn(opener[0], [...opener.slice(1), url], { stdio: 'ignore' });
      child.once('error', () => console.warn('Open the URL above in your browser.'));
      child.unref();
    }
  } catch (error) {
    console.error('Cannot open ' + file + ': ' + error.message);
    process.exitCode = 1;
  }
}
