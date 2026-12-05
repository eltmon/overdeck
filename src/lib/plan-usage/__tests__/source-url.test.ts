import { describe, expect, it } from 'vitest';
import { validateSourceUrl } from '../source-url.js';

// PAN-6055 WI-5: the source URL rule (D-7).

describe('validateSourceUrl', () => {
  it('refuses plain http to a public host', () => {
    expect(validateSourceUrl('http://example.com').ok).toBe(false);
  });

  it('refuses a URL carrying credentials', () => {
    expect(validateSourceUrl('https://u:p@host.example.com').ok).toBe(false);
    expect(validateSourceUrl('https://u@host.example.com').ok).toBe(false);
  });

  it('accepts http to loopback and Tailscale hosts', () => {
    expect(validateSourceUrl('http://127.0.0.1:8318')).toEqual({ ok: true, url: 'http://127.0.0.1:8318' });
    expect(validateSourceUrl('http://localhost:9000/quota')).toEqual({ ok: true, url: 'http://localhost:9000/quota' });
    expect(validateSourceUrl('http://[::1]:8318').ok).toBe(true);
    expect(validateSourceUrl('http://hub.example.ts.net:8318')).toEqual({ ok: true, url: 'http://hub.example.ts.net:8318' });
  });

  it('accepts https anywhere and normalizes a trailing slash', () => {
    expect(validateSourceUrl(' https://hub.example.com/ ')).toEqual({ ok: true, url: 'https://hub.example.com' });
    expect(validateSourceUrl('https://q.example.com/v1/quota/?team=a')).toEqual({ ok: true, url: 'https://q.example.com/v1/quota?team=a' });
  });

  it('refuses other protocols and non-URLs', () => {
    expect(validateSourceUrl('ftp://example.com').ok).toBe(false);
    expect(validateSourceUrl('not a url').ok).toBe(false);
    expect(validateSourceUrl('').ok).toBe(false);
    expect(validateSourceUrl(42).ok).toBe(false);
  });
});
