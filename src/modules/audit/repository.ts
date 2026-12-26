import type pg from "pg";
import { type AuditEvent, eventHash, GENESIS } from "./chain.js";

interface Row {
  seq: number;
  type: string;
  actor: string;
  decision_id: string | null;
  data: Record<string, unknown>;
  created_at: Date;
  prev_hash: string;
  hash: string;
}

const toEvent = (r: Row): AuditEvent => ({
  seq: r.seq,
  type: r.type,
  actor: r.actor,
  decisionId: r.decision_id,
  data: r.data,
  createdAt: r.created_at.toISOString(),
  prevHash: r.prev_hash,
  hash: r.hash,
});

const COLUMNS = "seq, type, actor, decision_id, data, created_at, prev_hash, hash";

export interface NewEvent {
  type: string;
  actor: string;
  decisionId: string | null;
  data: Record<string, unknown>;
}

/**
 * Appends one event. Must run in the transaction that makes the change it records, so neither exists without the
 * other, and last in it: the head row stays locked until commit, and every append in the org waits for it.
 */
export async function appendAudit(tx: pg.PoolClient, org: string, e: NewEvent): Promise<void> {
  await tx.query("INSERT INTO audit_heads (org, last_seq, last_hash) VALUES ($1, 0, $2) ON CONFLICT DO NOTHING", [org, GENESIS]);
  const { rows } = await tx.query<{ last_seq: number; last_hash: string }>(
    "SELECT last_seq, last_hash FROM audit_heads WHERE org = $1 FOR UPDATE",
    [org],
  );
  const { last_seq, last_hash } = rows[0]!;
  // Millisecond precision, the same as timestamptz round-trips to JS, so the hash verifies after a read.
  const event = { ...e, seq: last_seq + 1, createdAt: new Date().toISOString() };
  const hash = eventHash(org, last_hash, event);
  await tx.query(
    "INSERT INTO audit_events (org, seq, type, actor, decision_id, data, created_at, prev_hash, hash) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    [org, event.seq, event.type, event.actor, event.decisionId, event.data, event.createdAt, last_hash, hash],
  );
  await tx.query("UPDATE audit_heads SET last_seq = $2, last_hash = $3 WHERE org = $1", [org, event.seq, hash]);
}

export class AuditRepository {
  constructor(private readonly pool: pg.Pool) {}

  async head(org: string): Promise<{ lastSeq: number; lastHash: string }> {
    const { rows } = await this.pool.query<{ last_seq: number; last_hash: string }>(
      "SELECT last_seq, last_hash FROM audit_heads WHERE org = $1",
      [org],
    );
    return { lastSeq: rows[0]?.last_seq ?? 0, lastHash: rows[0]?.last_hash ?? GENESIS };
  }

  /** Newest first; `before` is the cursor. */
  async list(org: string, before: number | undefined, limit: number): Promise<AuditEvent[]> {
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM audit_events WHERE org = $1 AND seq < $2 ORDER BY seq DESC LIMIT $3`,
      [org, before ?? 2_147_483_647, limit],
    );
    return rows.map(toEvent);
  }

  /** One decision's trail, oldest first. */
  async forDecision(org: string, decisionId: string): Promise<AuditEvent[]> {
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM audit_events WHERE decision_id = $1 AND org = $2 ORDER BY seq LIMIT 500`,
      [decisionId, org],
    );
    return rows.map(toEvent);
  }

  /** Pages through the whole log, oldest first, without loading it at once. */
  async *all(org: string, pageSize = 1000): AsyncGenerator<AuditEvent> {
    for (let after = 0; ;) {
      const { rows } = await this.pool.query<Row>(`SELECT ${COLUMNS} FROM audit_events WHERE org = $1 AND seq > $2 ORDER BY seq LIMIT $3`, [
        org,
        after,
        pageSize,
      ]);
      yield* rows.map(toEvent);
      if (rows.length < pageSize) return;
      after = rows.at(-1)!.seq;
    }
  }
}
