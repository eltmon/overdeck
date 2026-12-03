import { describe, expect, it } from 'vitest';
import type { DirectoryMachine } from '../../../../services/account/src/directory-view.ts';
import {
  MACHINES_UNAVAILABLE_MESSAGE,
  NO_MACHINES_MESSAGE,
  machinePickerPage,
} from '../../../../services/account/src/machine-picker.ts';
import { escapeHtml } from '../../../../services/account/src/pages.ts';

const TOKEN = 'a'.repeat(64);

function machine(environmentId: string, label: string, online: boolean): DirectoryMachine {
  return { environmentId, label, online, lastSeenAt: '2026-12-02T00:00:00.000Z', serverVersion: '1.0.0', deviceId: `dev-${environmentId}` };
}

function page(machines: readonly DirectoryMachine[] | null, error: string | null = null): string {
  return machinePickerPage({ summaryHtml: '<p>summary</p>', machines, pickToken: TOKEN, error });
}

function radios(out: string): string[] {
  return out.match(/<input type="radio"[^>]*>/g) ?? [];
}

describe('machinePickerPage (PAN-5800)', () => {
  it('one machine renders one checked radio and a Connect button', () => {
    const out = page([machine('env-1', 'desk', true)]);
    const found = radios(out);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(' checked');
    expect(out).toContain('>Connect</button>');
    expect(out).toContain('<h1>Choose a machine</h1>');
    expect(out).toContain('<p>summary</p>');
  });

  it('two machines render two required radios in input order, neither checked, with online and offline', () => {
    const out = page([machine('env-1', 'desk', true), machine('env-2', 'laptop', false)]);
    const found = radios(out);
    expect(found).toHaveLength(2);
    expect(found[0]).toContain('value="env-1"');
    expect(found[1]).toContain('value="env-2"');
    for (const radio of found) {
      expect(radio).not.toContain('checked');
      expect(radio).toContain('required');
    }
    expect(out).toContain('(online)');
    expect(out).toContain('(offline)');
    expect(out.indexOf('desk')).toBeLessThan(out.indexOf('laptop'));
    expect(out).toContain(`<input type="hidden" name="pick_token" value="${TOKEN}">`);
  });

  it('zero machines render the no-machines message and a Check again form, no radio and no Connect', () => {
    const out = page([]);
    expect(out).toContain(escapeHtml(NO_MACHINES_MESSAGE));
    expect(radios(out)).toHaveLength(0);
    expect(out).not.toContain('>Connect</button>');
    expect(out).toContain('>Check again</button>');
    expect(out).toContain(`<input type="hidden" name="pick_token" value="${TOKEN}">`);
  });

  it('an unreadable directory renders the unavailable message and a Check again form, no radio and no Connect', () => {
    const out = page(null);
    expect(out).toContain(escapeHtml(MACHINES_UNAVAILABLE_MESSAGE));
    expect(radios(out)).toHaveLength(0);
    expect(out).not.toContain('>Connect</button>');
    expect(out).toContain('<form method="post" action="/activate/machine">');
    expect(out).toContain('>Check again</button>');
    expect(out).toContain(`<input type="hidden" name="pick_token" value="${TOKEN}">`);
  });

  it('shows the unavailable message once when the error already carries it', () => {
    const out = page(null, MACHINES_UNAVAILABLE_MESSAGE);
    expect(out.split(escapeHtml(MACHINES_UNAVAILABLE_MESSAGE))).toHaveLength(2);
  });

  it('escapes labels and environment ids', () => {
    const out = page([machine('env"1', '<script>x</script>', true)]);
    expect(out).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(out).toContain('value="env&quot;1"');
    expect(out).not.toContain('<script>');
  });

  it('renders the error inside a warn paragraph', () => {
    const out = page([machine('env-1', 'desk', true)], 'Pick <again>');
    expect(out).toContain('<p class="warn">Pick &lt;again&gt;</p>');
  });
});
