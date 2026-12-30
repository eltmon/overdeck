#!/usr/bin/env node
/**
 * The first step of `npm run build` (PAN-7820). tsdown reads its TypeScript config with Node's own type
 * stripping, on by default from Node 22.18. Without it, tsdown only says to install `unrun`.
 */
if (!process.features.typescript) {
  console.error(`Building Overdeck needs Node 22.18 or newer; this is ${process.version}. The built package still runs on Node 22.16.`);
  process.exit(1);
}
