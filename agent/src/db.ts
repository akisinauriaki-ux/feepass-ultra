import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAddress } from "viem";
import { MAX_SLOTS } from "./config.js";
import { slotLabelForId } from "./eip712.js";

export type PassOrderState = "PAID" | "ENS_MINTED" | "ISSUED" | "PRUNED" | "FAILED_REFUNDABLE";

export type PnlDirection =
  | "IN_X402"
  | "OUT_VOL_FEED"
  | "OUT_HCS"
  | "OUT_LP_DONATE"
  | "OUT_BOND_TOPUP";

export interface PassOrderRow {
  hedera_tx_hash: string;
  client_nonce: string | null;
  window_id: number;
  slot_id: number;
  slot_label: string;
  holder: string;
  price_hbar_tiny: number;
  state: PassOrderState;
  ticket_json: string | null;
  ens_mint_tx: string | null;
  ens_prune_tx: string | null;
  hcs_seq_num: number | null;
  sepolia_expiry: number;
  created_mono_ns: string;
}

export interface PnlTotals {
  totalInTinybar: number;
  totalOutTinybar: number;
  netProfitTinybar: number;
  marginPct: number;
}

export interface HourlySpendWindow {
  hourlyInTinybar: number;
  hourlyOutTinybar: number;
  allowedMaxOutTinybar: number;
  remainingBudgetTinybar: number;
}

/**
 * Single-file crash-safe SQLite WAL store backed by Node 24's built-in `node:sqlite`.
 * Enforces EIP-3076 slashing protection (`UNIQUE(window_id, slot_id)`) and
 * Seine Net anti-hoarding (`UNIQUE(window_id, holder)`) at the database level.
 */
export class AgentDatabase {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS pass_orders (
        hedera_tx_hash  TEXT PRIMARY KEY,
        client_nonce    TEXT UNIQUE,
        window_id       INTEGER NOT NULL,
        slot_id         INTEGER NOT NULL CHECK (slot_id BETWEEN 1 AND 10),
        slot_label      TEXT NOT NULL,
        holder          TEXT NOT NULL,
        price_hbar_tiny INTEGER NOT NULL,
        state           TEXT NOT NULL CHECK (state IN ('PAID','ENS_MINTED','ISSUED','PRUNED','FAILED_REFUNDABLE')),
        ticket_json     TEXT,
        ens_mint_tx     TEXT,
        ens_prune_tx    TEXT,
        hcs_seq_num     INTEGER,
        sepolia_expiry  INTEGER NOT NULL,
        created_mono_ns TEXT NOT NULL,
        UNIQUE (window_id, slot_id),
        UNIQUE (window_id, holder)
      );

      CREATE INDEX IF NOT EXISTS idx_pass_orders_state_expiry
        ON pass_orders (state, sepolia_expiry);

      CREATE TABLE IF NOT EXISTS pnl_ledger (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        direction       TEXT NOT NULL CHECK (direction IN ('IN_X402','OUT_VOL_FEED','OUT_HCS','OUT_LP_DONATE','OUT_BOND_TOPUP')),
        amount_tinybar  INTEGER NOT NULL,
        tx_ref          TEXT NOT NULL UNIQUE,
        ts_unix         INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pnl_ledger_ts_dir
        ON pnl_ledger (ts_unix, direction);

      CREATE TABLE IF NOT EXISTS agent_meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  public isAlive(): boolean {
    if (this.closed) return false;
    try {
      const row = this.db.prepare("SELECT 1 AS ok").get() as { ok: number } | undefined;
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  public getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM agent_meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  public setMeta(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO agent_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  public getOrderByHederaTx(hederaTxHash: string): PassOrderRow | null {
    const row = this.db
      .prepare("SELECT * FROM pass_orders WHERE hedera_tx_hash = ?")
      .get(hederaTxHash) as PassOrderRow | undefined;
    return row ?? null;
  }

  public getOrderByClientNonce(clientNonce: string): PassOrderRow | null {
    const row = this.db
      .prepare("SELECT * FROM pass_orders WHERE client_nonce = ?")
      .get(clientNonce) as PassOrderRow | undefined;
    return row ?? null;
  }

  public getOrderByWindowAndHolder(windowId: number, holder: string): PassOrderRow | null {
    const checksummed = getAddress(holder);
    const row = this.db
      .prepare("SELECT * FROM pass_orders WHERE window_id = ? AND holder = ?")
      .get(windowId, checksummed) as PassOrderRow | undefined;
    return row ?? null;
  }

  public getOrdersForWindow(windowId: number): PassOrderRow[] {
    return this.db
      .prepare("SELECT * FROM pass_orders WHERE window_id = ? ORDER BY slot_id ASC")
      .all(windowId) as unknown as PassOrderRow[];
  }

  public getNextAvailableSlotId(windowId: number): number | null {
    const rows = this.db
      .prepare("SELECT slot_id FROM pass_orders WHERE window_id = ? ORDER BY slot_id ASC")
      .all(windowId) as Array<{ slot_id: number }>;
    const used = new Set(rows.map((r) => r.slot_id));
    for (let slot = 1; slot <= MAX_SLOTS; slot += 1) {
      if (!used.has(slot)) return slot;
    }
    return null;
  }

  public getAvailableSlotCount(windowId: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM pass_orders WHERE window_id = ?")
      .get(windowId) as { cnt: number };
    return Math.max(0, MAX_SLOTS - row.cnt);
  }

  /**
   * Atomically allocates the next free slot (1..10) in `windowId`, writes the `PAID` outbox row,
   * and records the `IN_X402` revenue entry inside a single IMMEDIATE transaction.
   * Replaying the same `hederaTxHash` or `clientNonce` returns the existing row idempotently.
   */
  public commitPaidOrder(params: {
    hederaTxHash: string;
    clientNonce: string;
    windowId: number;
    preferredSlotId?: number;
    holder: string;
    priceHbarTiny: number;
    sepoliaExpiry: number;
    createdMonoNs: string;
    tsUnix: number;
  }): { order: PassOrderRow; created: boolean } {
    const checksummedHolder = getAddress(params.holder);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existingTx = this.getOrderByHederaTx(params.hederaTxHash);
      if (existingTx) {
        this.db.exec("COMMIT");
        return { order: existingTx, created: false };
      }
      const existingNonce = this.getOrderByClientNonce(params.clientNonce);
      if (existingNonce) {
        this.db.exec("COMMIT");
        return { order: existingNonce, created: false };
      }

      const existingHolder = this.getOrderByWindowAndHolder(params.windowId, checksummedHolder);
      if (existingHolder) {
        throw new Error(
          `HOLDER_ALREADY_HAS_SLOT: ${checksummedHolder} already holds slot ${existingHolder.slot_id} in window ${params.windowId}`,
        );
      }

      const takenRows = this.db
        .prepare("SELECT slot_id FROM pass_orders WHERE window_id = ?")
        .all(params.windowId) as Array<{ slot_id: number }>;
      const taken = new Set(takenRows.map((r) => r.slot_id));

      let slotId: number | null = null;
      if (
        params.preferredSlotId !== undefined &&
        params.preferredSlotId >= 1 &&
        params.preferredSlotId <= MAX_SLOTS &&
        !taken.has(params.preferredSlotId)
      ) {
        slotId = params.preferredSlotId;
      } else {
        for (let s = 1; s <= MAX_SLOTS; s += 1) {
          if (!taken.has(s)) {
            slotId = s;
            break;
          }
        }
      }

      if (slotId === null) {
        throw new Error(`WINDOW_SOLD_OUT: window ${params.windowId} has 0 available slots`);
      }

      const slotLabel = slotLabelForId(slotId);
      this.db
        .prepare(
          `INSERT INTO pass_orders (
            hedera_tx_hash, client_nonce, window_id, slot_id, slot_label, holder,
            price_hbar_tiny, state, ticket_json, ens_mint_tx, ens_prune_tx,
            hcs_seq_num, sepolia_expiry, created_mono_ns
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PAID', NULL, NULL, NULL, NULL, ?, ?)`,
        )
        .run(
          params.hederaTxHash,
          params.clientNonce,
          params.windowId,
          slotId,
          slotLabel,
          checksummedHolder,
          params.priceHbarTiny,
          params.sepoliaExpiry,
          params.createdMonoNs,
        );

      this.db
        .prepare(
          `INSERT OR IGNORE INTO pnl_ledger (direction, amount_tinybar, tx_ref, ts_unix)
           VALUES ('IN_X402', ?, ?, ?)`,
        )
        .run(params.priceHbarTiny, `in:${params.hederaTxHash}`, params.tsUnix);

      const created = this.getOrderByHederaTx(params.hederaTxHash)!;
      this.db.exec("COMMIT");
      return { order: created, created: true };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public markEnsMinted(hederaTxHash: string, ensMintTx: string): PassOrderRow {
    this.db
      .prepare(
        `UPDATE pass_orders
         SET state = 'ENS_MINTED', ens_mint_tx = ?
         WHERE hedera_tx_hash = ? AND state = 'PAID'`,
      )
      .run(ensMintTx, hederaTxHash);
    return this.getOrderByHederaTx(hederaTxHash)!;
  }

  public markIssued(hederaTxHash: string, ticketJson: string, hcsSeqNum: number | null): PassOrderRow {
    this.db
      .prepare(
        `UPDATE pass_orders
         SET state = 'ISSUED', ticket_json = ?, hcs_seq_num = COALESCE(?, hcs_seq_num)
         WHERE hedera_tx_hash = ? AND state IN ('PAID', 'ENS_MINTED', 'ISSUED')`,
      )
      .run(ticketJson, hcsSeqNum, hederaTxHash);
    return this.getOrderByHederaTx(hederaTxHash)!;
  }

  public updateHcsSeqNum(hederaTxHash: string, hcsSeqNum: number): void {
    this.db
      .prepare("UPDATE pass_orders SET hcs_seq_num = ? WHERE hedera_tx_hash = ?")
      .run(hcsSeqNum, hederaTxHash);
  }

  public markPruned(hederaTxHash: string, ensPruneTx: string): PassOrderRow {
    this.db
      .prepare(
        `UPDATE pass_orders
         SET state = 'PRUNED', ens_prune_tx = ?
         WHERE hedera_tx_hash = ? AND state IN ('ENS_MINTED', 'ISSUED')`,
      )
      .run(ensPruneTx, hederaTxHash);
    return this.getOrderByHederaTx(hederaTxHash)!;
  }

  public markFailedRefundable(hederaTxHash: string): PassOrderRow {
    this.db
      .prepare(
        `UPDATE pass_orders
         SET state = 'FAILED_REFUNDABLE'
         WHERE hedera_tx_hash = ? AND state = 'PAID'`,
      )
      .run(hederaTxHash);
    return this.getOrderByHederaTx(hederaTxHash)!;
  }

  /**
   * Idempotently hydrates a slot reservation discovered from immutable HCS logs or live
   * Sepolia ENSv2 state after an ephemeral container disk reset. Never overwrites existing
   * local rows and never stores fabricated tickets (prevents mid-window double-sign slashing).
   */
  public hydrateReconciledOrder(params: {
    hederaTxHash: string;
    windowId: number;
    slotId: number;
    holder: string;
    priceHbarTiny: number;
    state: "ISSUED" | "PRUNED";
    ensMintTx?: string | null;
    ensPruneTx?: string | null;
    hcsSeqNum?: number | null;
    sepoliaExpiry: number;
    recordRevenue?: boolean;
    tsUnix: number;
  }): boolean {
    if (params.slotId < 1 || params.slotId > MAX_SLOTS) return false;
    const checksummedHolder = getAddress(params.holder);
    const slotLabel = slotLabelForId(params.slotId);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const info = this.db
        .prepare(
          `INSERT OR IGNORE INTO pass_orders (
            hedera_tx_hash, client_nonce, window_id, slot_id, slot_label, holder,
            price_hbar_tiny, state, ticket_json, ens_mint_tx, ens_prune_tx,
            hcs_seq_num, sepolia_expiry, created_mono_ns
          ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, '0')`,
        )
        .run(
          params.hederaTxHash,
          params.windowId,
          params.slotId,
          slotLabel,
          checksummedHolder,
          Math.max(0, Math.round(params.priceHbarTiny)),
          params.state,
          params.ensMintTx ?? null,
          params.ensPruneTx ?? null,
          params.hcsSeqNum ?? null,
          params.sepoliaExpiry,
        );

      if (params.state === "PRUNED") {
        this.db
          .prepare(
            `UPDATE pass_orders
             SET state = 'PRUNED', ens_prune_tx = COALESCE(?, ens_prune_tx)
             WHERE window_id = ? AND slot_id = ? AND state = 'ISSUED'`,
          )
          .run(params.ensPruneTx ?? null, params.windowId, params.slotId);
      }

      if (params.recordRevenue && params.priceHbarTiny > 0) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO pnl_ledger (direction, amount_tinybar, tx_ref, ts_unix)
             VALUES ('IN_X402', ?, ?, ?)`,
          )
          .run(Math.round(params.priceHbarTiny), `in:${params.hederaTxHash}`, params.tsUnix);
      }

      this.db.exec("COMMIT");
      return Number(info.changes ?? 0) > 0;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public getRecoverableOrders(): PassOrderRow[] {
    return this.db
      .prepare("SELECT * FROM pass_orders WHERE state IN ('PAID', 'ENS_MINTED') ORDER BY sepolia_expiry ASC")
      .all() as unknown as PassOrderRow[];
  }

  public getExpiredUnprunedOrders(nowSec: number): PassOrderRow[] {
    return this.db
      .prepare(
        "SELECT * FROM pass_orders WHERE state IN ('ISSUED', 'ENS_MINTED') AND sepolia_expiry <= ? ORDER BY sepolia_expiry ASC",
      )
      .all(nowSec) as unknown as PassOrderRow[];
  }

  public recordPnlEntry(direction: PnlDirection, amountTinybar: number, txRef: string, tsUnix: number): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO pnl_ledger (direction, amount_tinybar, tx_ref, ts_unix)
         VALUES (?, ?, ?, ?)`,
      )
      .run(direction, Math.max(0, Math.round(amountTinybar)), txRef, tsUnix);
  }

  public getPnlTotals(): PnlTotals {
    const inRow = this.db
      .prepare("SELECT COALESCE(SUM(amount_tinybar), 0) AS total FROM pnl_ledger WHERE direction = 'IN_X402'")
      .get() as { total: number };
    const outRow = this.db
      .prepare("SELECT COALESCE(SUM(amount_tinybar), 0) AS total FROM pnl_ledger WHERE direction != 'IN_X402'")
      .get() as { total: number };
    const totalInTinybar = Number(inRow.total ?? 0);
    const totalOutTinybar = Number(outRow.total ?? 0);
    const netProfitTinybar = totalInTinybar - totalOutTinybar;
    const marginPct =
      totalInTinybar > 0 ? Number(((netProfitTinybar / totalInTinybar) * 100).toFixed(2)) : 0;
    return { totalInTinybar, totalOutTinybar, netProfitTinybar, marginPct };
  }

  /**
   * FinOps Hourly Spend Guard (Spec §4):
   * hourlyOutTinybars <= (hourlyInTinybars * 20 / 100) + BASE_RESERVE_CAP
   */
  public getHourlySpendWindow(baseReserveCapTinybar: number, nowSec: number): HourlySpendWindow {
    const cutoff = nowSec - 3600;
    const inRow = this.db
      .prepare(
        "SELECT COALESCE(SUM(amount_tinybar), 0) AS total FROM pnl_ledger WHERE direction = 'IN_X402' AND ts_unix >= ?",
      )
      .get(cutoff) as { total: number };
    const outRow = this.db
      .prepare(
        "SELECT COALESCE(SUM(amount_tinybar), 0) AS total FROM pnl_ledger WHERE direction != 'IN_X402' AND ts_unix >= ?",
      )
      .get(cutoff) as { total: number };
    const hourlyInTinybar = Number(inRow.total ?? 0);
    const hourlyOutTinybar = Number(outRow.total ?? 0);
    const allowedMaxOutTinybar = Math.floor((hourlyInTinybar * 20) / 100) + baseReserveCapTinybar;
    const remainingBudgetTinybar = Math.max(0, allowedMaxOutTinybar - hourlyOutTinybar);
    return { hourlyInTinybar, hourlyOutTinybar, allowedMaxOutTinybar, remainingBudgetTinybar };
  }

  public canSpendHbar(proposedTinybars: number, baseReserveCapTinybar: number, nowSec: number): boolean {
    const win = this.getHourlySpendWindow(baseReserveCapTinybar, nowSec);
    return win.hourlyOutTinybar + proposedTinybars <= win.allowedMaxOutTinybar;
  }

  public checkpointAndClose(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      this.db.close();
    }
  }
}
