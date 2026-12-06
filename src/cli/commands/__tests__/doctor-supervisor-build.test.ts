import { describe, expect, it } from 'vitest';

import { checkSupervisorBuild } from '../doctor-supervisor-build.js';

const DASHBOARD_SHA = 'f'.repeat(40);
const OLD_SHA = 'a'.repeat(40);

/** Answers keyed by URL; a missing key is a refused connection. Never reaches the network. */
function fakeHealth(answers: Record<string, unknown>) {
  return async (url: string): Promise<unknown> => {
    if (!(url in answers)) throw new Error('ECONNREFUSED');
    return answers[url];
  };
}

const DASHBOARD = 'http://127.0.0.1:3011/api/health';
const SUPERVISOR = 'http://127.0.0.1:3012/health';

describe('checkSupervisorBuild (PAN-5729)', () => {
  it('passes when the supervisor and the dashboard run the same build', async () => {
    const result = await checkSupervisorBuild({
      dashboardApiPort: 3011,
      fetchHealth: fakeHealth({ [DASHBOARD]: { buildCommit: DASHBOARD_SHA }, [SUPERVISOR]: { ok: true, buildCommit: DASHBOARD_SHA } }),
    });

    expect(result).toMatchObject({ name: 'Supervisor Build', status: 'ok' });
  });

  it('flags a supervisor on a different build and names the restart', async () => {
    const result = await checkSupervisorBuild({
      dashboardApiPort: 3011,
      platform: 'linux',
      fetchHealth: fakeHealth({ [DASHBOARD]: { buildCommit: DASHBOARD_SHA }, [SUPERVISOR]: { ok: true, buildCommit: OLD_SHA } }),
    });

    expect(result.status).toBe('warn');
    expect(result.message).toContain(OLD_SHA.slice(0, 12));
    expect(result.message).toContain(DASHBOARD_SHA.slice(0, 12));
    expect(result.fix).toContain('systemctl --user restart overdeck-supervisor.service');
  });

  it('flags a supervisor too old to report its build', async () => {
    const result = await checkSupervisorBuild({
      dashboardApiPort: 3011,
      platform: 'darwin',
      fetchHealth: fakeHealth({ [DASHBOARD]: { buildCommit: DASHBOARD_SHA }, [SUPERVISOR]: { ok: true, port: 3012 } }),
    });

    expect(result.status).toBe('warn');
    expect(result.message).toContain('reports no build commit');
    expect(result.fix).toContain('launchctl kickstart -k');
  });

  it('warns when the dashboard runs but the supervisor does not answer', async () => {
    const result = await checkSupervisorBuild({
      dashboardApiPort: 3011,
      fetchHealth: fakeHealth({ [DASHBOARD]: { buildCommit: DASHBOARD_SHA } }),
    });

    expect(result.status).toBe('warn');
    expect(result.message).toContain('not answering on 127.0.0.1:3012');
  });

  it('has nothing to compare when no dashboard runs', async () => {
    const result = await checkSupervisorBuild({ dashboardApiPort: 3011, fetchHealth: fakeHealth({}) });

    expect(result.status).toBe('ok');
  });
});
