import { describe, expect, it } from 'vitest';
import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { credentialKey, isPersonCredential } from '../person-credential.js';

// PAN-6046 PRD D-8: only a person's dashboard session may use saved passwords.

const person: DashboardCredential[] = [
  { kind: 'root-session' },
  { kind: 'device', deviceId: 'd1', scopes: [] },
  { kind: 'phone', tokenId: 'p1', clientId: 'c', phoneKey: 'k', scopes: [] },
];

const notPerson = [
  { kind: 'internal-token' },
  { kind: 'token', tokenId: 't1', scopes: ['admin'], agentId: 'agent-pan-1' },
  { kind: 'machine', tokenId: 'm1', environmentId: 'e', scopes: [] },
  { kind: 'connector', tokenId: 'c1', clientId: 'c', connectorKey: 'k', scopes: [] },
] as unknown as DashboardCredential[];

describe('isPersonCredential', () => {
  it('accepts root-session, device and phone', () => {
    for (const credential of person) expect(isPersonCredential(credential), credential.kind).toBe(true);
  });

  it('refuses internal-token, token, machine, connector and no credential', () => {
    for (const credential of notPerson) expect(isPersonCredential(credential), credential.kind).toBe(false);
    expect(isPersonCredential(null)).toBe(false);
    expect(isPersonCredential(undefined)).toBe(false);
  });
});

describe('credentialKey', () => {
  it('keys person credentials and nothing else', () => {
    expect(credentialKey({ kind: 'root-session' })).toBe('root');
    expect(credentialKey({ kind: 'device', deviceId: 'd1', scopes: [] })).toBe('device:d1');
    expect(credentialKey(person[2])).toBe('phone:p1');
    expect(credentialKey({ kind: 'internal-token' })).toBeNull();
    for (const credential of notPerson) expect(credentialKey(credential)).toBeNull();
  });
});
