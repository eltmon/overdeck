/** The script behind `tools/bin/git` (PAN-8103). */
import { join } from 'node:path';

import { shellQuote } from '../shell-quote.js';

/** The CA bundles of the Linux distributions, in the order the wrapper tries them. */
const LINUX_CA_BUNDLES = ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/ca-bundle.pem', '/etc/ssl/cert.pem'];

/**
 * The managed Git runs through this script, so the variables it needs never reach a Git of the user.
 * The macOS build must be told where it lies. The static Linux build finds itself, but it knows no
 * CA bundle.
 */
export function renderGitWrapper(platform: NodeJS.Platform, dir: string, binary: string, ownCaBundle: string): string {
  const settings = platform === 'darwin'
    ? [
        `export GIT_EXEC_PATH=${shellQuote(join(dir, 'libexec', 'git-core'))}`,
        `export GIT_TEMPLATE_DIR=${shellQuote(join(dir, 'share', 'git-core', 'templates'))}`,
        `export GIT_CONFIG_SYSTEM=${shellQuote(join(dir, 'etc', 'gitconfig'))}`,
      ]
    : [
        'if [ -z "${GIT_SSL_CAINFO:-}" ]; then',
        `  for bundle in ${[...LINUX_CA_BUNDLES, ownCaBundle].map(shellQuote).join(' ')}; do`,
        '    if [ -r "$bundle" ]; then export GIT_SSL_CAINFO="$bundle"; break; fi',
        '  done',
        'fi',
      ];
  return ['#!/bin/sh', '# Written by Overdeck (src/lib/managed-tools/install.ts).', ...settings, `exec ${shellQuote(binary)} "$@"`, ''].join('\n');
}
