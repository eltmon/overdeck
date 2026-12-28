/**
 * PAN-5754: which push credentials work inside the Claude Code sandbox (`pan doctor` warns
 * for the rest).
 */
import { describe, expect, it } from 'vitest';

import { judgePushCredential } from '../push-credential.js';

const paths = { home: '/home/op', overdeckHome: '/home/op/.overdeck' };
const HTTPS = 'https://github.com/o/r.git';

describe('judgePushCredential (PAN-5754)', () => {
  it('accepts an ssh remote: pan task push pushes it on the host (PAN-6131)', () => {
    for (const url of ['git@github.com:o/r.git', 'ssh://git@github.com/o/r.git', 'git@gitlab.com:o/r.git']) {
      expect(judgePushCredential(url, [], paths).usable, url).toBe(true);
    }
  });

  it('accepts the gh helper and a store file the sandbox can read', () => {
    expect(judgePushCredential(HTTPS, ['!/usr/bin/gh auth git-credential'], paths).usable).toBe(true);
    expect(judgePushCredential(HTTPS, ['store'], paths).usable).toBe(true);
    expect(judgePushCredential(HTTPS, ['store --file=/home/op/creds'], paths).usable).toBe(true);
  });

  it('refuses helpers that need a denied socket or file', () => {
    const verdict = judgePushCredential(HTTPS, ['libsecret', 'cache --timeout=3600', 'store --file=/home/op/.overdeck/credentials/o-r'], paths);
    expect(verdict.usable).toBe(false);
    expect(judgePushCredential(HTTPS, ['store --file=~/.ssh/git-creds'], paths).usable).toBe(false);
    // An entry that ends in `*` denies every name with that beginning (PAN-7850).
    for (const name of ['.overdeck.env', '.overdeck.env.bak', 'conversations/embeddings.db-wal']) {
      expect(judgePushCredential(HTTPS, [`store --file=/home/op/.overdeck/${name}`], paths).usable, name).toBe(false);
    }
  });

  it('follows git\'s reset rule and warns when no helper is left', () => {
    expect(judgePushCredential(HTTPS, [], paths).usable).toBe(false);
    expect(judgePushCredential(HTTPS, ['!gh auth git-credential', ''], paths).usable).toBe(false);
    expect(judgePushCredential(HTTPS, ['libsecret', '', '!gh auth git-credential'], paths).usable).toBe(true);
  });

  it('never warns about a helper it does not know', () => {
    expect(judgePushCredential(HTTPS, ['manager'], paths).usable).toBe(true);
  });
});
