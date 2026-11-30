/**
 * PAN-5714 review: the supervisor's service unit carries the dashboard's
 * custom trusted origins and CSRF override, so the Force Restart fallback
 * from a custom origin is trusted. Unset values add nothing.
 */
import { describe, expect, it } from 'vitest';

import { renderSupervisorPlist } from '../launchd.js';
import { renderSupervisorUnit } from '../systemd.js';

const UNIT = {
  nodePath: '/usr/bin/node',
  supervisorBundle: '/opt/overdeck/dist/supervisor/server.js',
  supervisorPort: 3012,
  workingDirectory: '/opt/overdeck',
  overdeckHome: '/home/dev/.overdeck',
  cpuWeight: 1000,
};

const PLIST = {
  nodePath: '/opt/homebrew/bin/node',
  supervisorBundle: '/Users/alice/.overdeck/dist/supervisor/server.js',
  workingDirectory: '/Users/alice/.overdeck',
  overdeckHome: '/Users/alice/.overdeck',
  supervisorPort: 3012,
  path: '/opt/homebrew/bin:/usr/bin:/bin',
  logPath: '/Users/alice/.overdeck/logs/supervisor.log',
};

const ENV = { OVERDECK_TRUSTED_ORIGINS: 'https://dash.example.com', OVERDECK_DASHBOARD_CSRF_TOKEN: 'csrf-override' };

describe('supervisor unit pass-through env (PAN-5714)', () => {
  it('writes the dashboard trusted origins, and never the CSRF override, into the systemd unit', () => {
    const unit = renderSupervisorUnit({ ...UNIT, env: ENV });
    expect(unit).toContain('OVERDECK_TRUSTED_ORIGINS=https://dash.example.com');
    // A secret never goes into the world-readable unit file.
    expect(unit).not.toContain('OVERDECK_DASHBOARD_CSRF_TOKEN');
    expect(unit).not.toContain('csrf-override');
    expect(renderSupervisorUnit({ ...UNIT, env: {} })).not.toContain('OVERDECK_TRUSTED_ORIGINS');
  });

  it('writes the trusted origins, and never the CSRF override, into the launchd plist', () => {
    const plist = renderSupervisorPlist({ ...PLIST, env: ENV });
    expect(plist).toContain('<key>OVERDECK_TRUSTED_ORIGINS</key>');
    expect(plist).toContain('https://dash.example.com');
    expect(plist).not.toContain('OVERDECK_DASHBOARD_CSRF_TOKEN');
    expect(plist).not.toContain('csrf-override');
    expect(renderSupervisorPlist({ ...PLIST, env: {} })).not.toContain('OVERDECK_TRUSTED_ORIGINS');
  });
});
