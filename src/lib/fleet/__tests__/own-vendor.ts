/** PAN-8213: gives GitHub an owner, for tests of the places that ask whether a vendor has one. Needs a test database. */
import { assignOwner } from '../owner-assign.js';

export function ownVendorForTest(vendor: string = 'github'): void {
  assignOwner({ id: 'host', label: 'Ed', administers: true }, { vendor, account: 'acme', revision: 0 }, {
    id: 'host/mb_1', kind: 'bot', hostId: 'host', hostLabel: 'Desk', name: 'Ops', ownerId: 'operator:host', aliases: [], description: null, reachability: 'reachable', closed: null,
  }, [{ url: `https://mcp.${vendor}.example/mcp`, headers: { Authorization: ['Bearer', `${vendor}-`.repeat(4)].join(' ') }, access: 'write' }], Date.now());
}
