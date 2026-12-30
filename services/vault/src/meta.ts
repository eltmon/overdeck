/** The one row of `vault_meta`: the counts, the budget and the ids of a vault (PAN-4297). */
import type { BudgetState } from './request-budget.ts';
import type { VaultStorage } from './vault-host.ts';

export interface MetaRow {
  user_id: string;
  vault_id: string | null;
  ref_bytes: number;
  objects: number;
  object_bytes: number;
  reserved_bytes: number;
  budget_spent: number;
  budget_at: number;
  budget_base: number;
  [column: string]: SqlStorageValue;
}

type Count = 'ref_bytes' | 'objects' | 'object_bytes' | 'reserved_bytes';

export class VaultMeta {
  constructor(
    private readonly storage: VaultStorage,
    private readonly randomUUID: () => string,
  ) {}

  read(): MetaRow | null {
    return this.storage.sql.exec<MetaRow>('SELECT * FROM vault_meta').toArray()[0] ?? null;
  }

  /** The row, which the first request of an account makes. */
  open(userId: string): MetaRow {
    this.storage.sql.exec('INSERT OR IGNORE INTO vault_meta (id, user_id) VALUES (1, ?)', userId);
    return this.read()!;
  }

  /** Gives the vault its random id at the first write. */
  markWritten(): void {
    this.storage.sql.exec('UPDATE vault_meta SET vault_id = ? WHERE vault_id IS NULL', this.randomUUID());
  }

  add(changes: Partial<Record<Count, number>>): void {
    const columns = Object.keys(changes) as Count[];
    this.storage.sql.exec(`UPDATE vault_meta SET ${columns.map((name) => `${name} = ${name} + ?`).join(', ')}`, ...columns.map((name) => changes[name]));
  }

  saveBudget(state: BudgetState): void {
    this.storage.sql.exec('UPDATE vault_meta SET budget_spent = ?, budget_at = ?, budget_base = ?', state.spent, state.at, state.base);
  }
}
