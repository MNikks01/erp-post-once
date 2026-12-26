import type pg from "pg";
import { transaction } from "../../lib/tx.js";
import { appendAudit } from "../audit/repository.js";
import { decisionColumns, type DecisionRow } from "../decisions/repository.js";

/** A claimed decision. `attempts` (bumped by the claim) is the fencing token: a write with an older one is ignored. */
export interface Claimed extends DecisionRow {
  bill_status: string | null;
  bill_erp_doc_id: string | null;
}

export type PostedBy = "create" | "duplicate" | "lookup" | "reconcile";

const FENCE = "id = $1 AND attempts = $2 AND status = 'posting'";

export class PostingRepository {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Claims due decisions, plus any whose worker died holding them (lease run out). A payment waits until its
   * bill is in the ERP, or is claimed to be failed if the bill never will be.
   */
  async claim(limit: number, leaseMs: number): Promise<Claimed[]> {
    const { rows } = await this.pool.query<Claimed>(
      `UPDATE decisions d SET status = 'posting', attempts = d.attempts + 1, lease_until = now() + $2 * interval '1 millisecond', updated_at = now()
       WHERE d.id IN (
         SELECT c.id FROM decisions c
         WHERE ((c.status = 'queued' AND c.next_attempt_at <= now()) OR (c.status = 'posting' AND c.lease_until < now()))
           AND (c.kind = 'post_bill' OR EXISTS (SELECT 1 FROM decisions b WHERE b.id = c.bill_id AND b.status IN ('posted', 'rejected', 'failed')))
         ORDER BY c.next_attempt_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED)
       RETURNING ${decisionColumns("d")},
         (SELECT b.status FROM decisions b WHERE b.id = d.bill_id) AS bill_status,
         (SELECT b.erp_doc_id FROM decisions b WHERE b.id = d.bill_id) AS bill_erp_doc_id`,
      [limit, leaseMs],
    );
    return rows;
  }

  /** Recorded before the create request leaves: from here on, the next attempt must look the record up first. */
  async markMaybeSent(d: Claimed): Promise<boolean> {
    const { rowCount } = await this.pool.query(`UPDATE decisions SET maybe_sent = true, updated_at = now() WHERE ${FENCE}`, [
      d.id,
      d.attempts,
    ]);
    return rowCount === 1;
  }

  async recordAttempt(d: Claimed, action: "create" | "lookup", outcome: string, detail: string | null, latencyMs: number) {
    await this.pool.query(
      "INSERT INTO attempts (decision_id, attempt, action, outcome, detail, latency_ms) VALUES ($1, $2, $3, $4, $5, $6)",
      [d.id, d.attempts, action, outcome, detail?.slice(0, 500) ?? null, Math.round(latencyMs)],
    );
  }

  /** False if another worker has since taken the decision over. */
  markPosted(d: Claimed, erpDocId: string, by: PostedBy): Promise<boolean> {
    return transaction(this.pool, async (tx) => {
      const { rowCount } = await tx.query(
        `UPDATE decisions SET status = 'posted', erp_doc_id = $3, posted_by = $4, posted_at = now(), lease_until = NULL, last_error = NULL, updated_at = now()
         WHERE ${FENCE}`,
        [d.id, d.attempts, erpDocId, by],
      );
      if (rowCount !== 1) return false;
      await appendAudit(tx, d.org, {
        type: "decision.posted",
        actor: "worker",
        decisionId: d.id,
        data: { erpDocId, by, attempt: d.attempts, externalId: d.external_id },
      });
      return true;
    });
  }

  async retryLater(d: Claimed, error: string, delayMs: number): Promise<void> {
    await this.pool.query(
      `UPDATE decisions SET status = 'queued', next_attempt_at = now() + $3 * interval '1 millisecond', lease_until = NULL, last_error = $4, updated_at = now()
       WHERE ${FENCE}`,
      [d.id, d.attempts, delayMs, error.slice(0, 500)],
    );
  }

  markFailed(d: Claimed, error: string): Promise<boolean> {
    return transaction(this.pool, async (tx) => {
      const { rowCount } = await tx.query(
        `UPDATE decisions SET status = 'failed', lease_until = NULL, last_error = $3, updated_at = now() WHERE ${FENCE}`,
        [d.id, d.attempts, error.slice(0, 500)],
      );
      if (rowCount !== 1) return false;
      await appendAudit(tx, d.org, {
        type: "decision.failed",
        actor: "worker",
        decisionId: d.id,
        data: { error: error.slice(0, 500), attempts: d.attempts, maybeSent: d.maybe_sent },
      });
      return true;
    });
  }

  async backlog() {
    const { rows } = await this.pool.query<{ state: string; n: number }>(
      `SELECT status AS state, count(*)::int8 AS n FROM decisions WHERE status IN ('queued', 'posting', 'pending_approval', 'failed') GROUP BY status
       UNION ALL SELECT 'open_discrepancies', count(*)::int8 FROM discrepancies WHERE status = 'open'`,
    );
    return rows;
  }
}
