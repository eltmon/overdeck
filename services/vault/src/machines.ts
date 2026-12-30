/**
 * The places of the machines that save to a vault (PAN-4297 D-9). Only a write takes a place. After a
 * downgrade the oldest places count. A place is free again when its device was removed on the account page.
 */
import type { AccountBinding } from './env.ts';
import type { VaultMeta } from './meta.ts';
import type { VaultCaller, VaultStorage } from './vault-host.ts';

export interface MachinePlaces {
  used: number;
  max: number | null;
  mayWrite: boolean;
}

interface PlaceRow {
  holder: string;
  device_id: string;
  [column: string]: SqlStorageValue;
}

export class MachineStore {
  constructor(
    private readonly storage: VaultStorage,
    private readonly meta: VaultMeta,
    private readonly account: AccountBinding,
    private readonly now: () => number,
  ) {}

  places(caller: VaultCaller): MachinePlaces {
    const rows = this.rows();
    const max = caller.entitlement.vaultMaxMachines;
    return { used: rows.length, max, mayWrite: max === null || rows.length < max || rows.slice(0, max).some((row) => row.holder === caller.holder) };
  }

  /** Takes or keeps the caller's place; returns the limit when there is none. */
  async claim(caller: VaultCaller): Promise<{ max: number } | null> {
    if (this.take(caller)) return null;
    const max = caller.entitlement.vaultMaxMachines!;
    const active = new Set<string>();
    for (;;) {
      // The places that count now: when one was freed, a younger one moves up.
      const row = this.rows().slice(0, max).find(({ device_id }) => !active.has(device_id));
      if (row === undefined) return { max };
      if ((await this.account.deviceStatus(row.device_id)).active) {
        active.add(row.device_id);
        continue;
      }
      // By device as well: the machine may have signed in again while the account service answered.
      this.storage.sql.exec('DELETE FROM vault_machines WHERE holder = ? AND device_id = ?', row.holder, row.device_id);
      if (this.take(caller)) return null;
    }
  }

  private rows(): PlaceRow[] {
    return this.storage.sql.exec<PlaceRow>('SELECT holder, device_id FROM vault_machines ORDER BY since, holder').toArray();
  }

  private take(caller: VaultCaller): boolean {
    if (this.meta.isClosed() || !this.places(caller).mayWrite) return false;
    // Writes only when something is new: a machine saves thousands of times.
    this.storage.sql.exec(
      `INSERT INTO vault_machines (holder, device_id, since) VALUES (?, ?, ?)
       ON CONFLICT (holder) DO UPDATE SET device_id = excluded.device_id WHERE device_id <> excluded.device_id`,
      caller.holder,
      caller.deviceId,
      this.now(),
    );
    return true;
  }
}
