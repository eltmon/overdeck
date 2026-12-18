import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

interface DevcontainerService {
  user?: string;
  command?: string;
  volumes?: string[];
  depends_on?: Record<string, { condition?: string }>;
  networks?: unknown;
  network_mode?: string;
  profiles?: string[];
}

interface DevcontainerCompose {
  services?: Record<string, DevcontainerService | undefined>;
}

function readDevcontainerTemplate(): DevcontainerCompose {
  const template = readFileSync(
    resolve(process.cwd(), 'infra/.devcontainer-template/docker-compose.devcontainer.yml.template'),
    'utf-8',
  );
  const rendered = template.replace(/{{[A-Z_]+}}/g, (placeholder) => {
    const key = placeholder.slice(2, -2);
    return key === 'PROJECTS_DIR' ? '/home/test/Projects' : `test-${key.toLowerCase()}`;
  });

  return parseYaml(rendered) as DevcontainerCompose;
}

function declaredNetworkNames(networks: unknown): string[] {
  if (Array.isArray(networks)) return networks.map(String);
  if (networks && typeof networks === 'object') return Object.keys(networks);
  return [];
}

describe('devcontainer init command', () => {
  it('repairs the node_modules volume ownership before installing dependencies', () => {
    const compose = readDevcontainerTemplate();
    const perms = compose.services?.['init-perms'];
    const init = compose.services?.init;

    expect(perms).toMatchObject({
      user: 'root',
      command: 'chown node:node /workspaces/overdeck/node_modules',
      volumes: ['container-node-modules:/workspaces/overdeck/node_modules'],
      network_mode: 'none',
    });
    expect(perms).not.toHaveProperty('networks');
    expect(init?.depends_on?.['init-perms']).toEqual({
      condition: 'service_completed_successfully',
    });
    expect(init?.volumes).toContain('test-project_path/.git:test-project_path/.git:ro');
  });

  it('skips package lifecycle scripts on both dependency install attempts', () => {
    const compose = readDevcontainerTemplate();
    const command = compose.services?.init?.command;

    expect(command).toEqual(expect.any(String));
    expect(command?.match(/bun install --ignore-scripts/g)).toHaveLength(2);
    expect(command).not.toContain('--backend=copyfile');
  });

  it('keeps the better-sqlite3 rebuild non-fatal', () => {
    const compose = readDevcontainerTemplate();
    const command = compose.services?.init?.command;

    expect(command).toEqual(expect.any(String));
    expect(command).not.toHaveLength(0);
    expect(command).toContain('npm rebuild better-sqlite3 2>&1 ||');
    expect(command).toContain('WARN: better-sqlite3 rebuild failed (dev-only transitive dep via evalite');
    expect(command).not.toContain('npm rebuild better-sqlite3 2>&1 &&');
  });

  it('attaches every service to a declared network so Compose creates no _default network', () => {
    const services = readDevcontainerTemplate().services ?? {};

    expect(Object.keys(services).length).toBeGreaterThan(0);
    // An empty networks: [] / {} still lands the service on `default`, so it
    // counts as undeclared (PAN-4663).
    const undeclared = Object.entries(services)
      .filter(([, service]) => {
        if (typeof service?.network_mode === 'string' && service.network_mode.length > 0) return false;
        const names = declaredNetworkNames(service?.networks);
        return names.length === 0 || names.includes('default');
      })
      .map(([name]) => name);
    expect(undeclared).toEqual([]);
  });

  it('puts init-perms, init, frontend and server behind the ui profile and leaves dev unprofiled (PAN-6449)', () => {
    const services = readDevcontainerTemplate().services ?? {};

    expect(services.dev?.profiles).toBeUndefined();
    for (const name of ['init-perms', 'init', 'frontend', 'server']) {
      expect(services[name]?.profiles).toEqual(['ui']);
    }
  });
});
