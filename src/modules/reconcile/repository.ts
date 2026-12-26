import type pg from "pg";
import { transaction } from "../../lib/tx.js";
import { appendAudit } from "../audit/repository.js";
import { DECISION_COLUMNS, type DecisionRow } from "../decisions/repository.js";

export type DiscrepancyKind = "amount_mismatch" | "voided_in_erp" | "duplicate_in_erp";

export interface DiscrepancyRow {
  id: number;
  kind: DiscrepancyKind;
  decision_id: string;
  erp_doc_id: string;
  detail: Record<string, unknown>;
  status: "open" | "resolved";
  resolved_by: string | null;
  note: string | null;
  found_at: Date;
  resolved_at: Date | null;
}

const COLUMNS = "id, kind, decision_id, erp_doc_id, detail, status, resolved_by, note, found_at, resolved_at";

export class ReconcileRepository {
  constructor(private readonly pool: pg.Pool) {}

  async scannedTo(): Promise<Date | undefined> {
    const { rows } = await this.pool.query<{ scanned_to: Date }>("SELECT scanned_to FROM reconcile_state WHERE id = 1");
    return rows[0]?.scanned_to;
  }

  async setScannedTo(at: Date) {
    await this.pool.query(
      "INSERT INTO reconcile_state (id, scanned_to) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET scanned_to = greatest(reconcile_state.scanned_to, $1)",
      [at],
    );
  }

  async byExternalId(externalId: string): Promise<DecisionRow | undefined> {
    const { rows } = await this.pool.query<DecisionRow>(`SELECT ${DECISION_COLUMNS} FROM decisions WHERE external_id = $1`, [externalId]);
    return rows[0];
  }

  /** One of our posted bills for this vendor invoice: a hand-keyed ERP bill matching it is a double payment waiting to happen. */
  async postedBillFor(vendor: string, invoice: string): Promise<DecisionRow | undefined> {
    const { rows } = await this.pool.query<DecisionRow>(
      `SELECT ${DECISION_COLUMNS} FROM decisions WHERE vendor_code = $1 AND invoice_number = $2 AND kind = 'post_bill' AND status = 'posted' LIMIT 1`,
      [vendor, invoice],
    );
    return rows[0];
  }

  /** The ERP has the record but the ledger does not say so (a crash or timeout after the ERP committed): mark it posted. */
  repair(d: DecisionRow, erpDocId: string): Promise<boolean> {
    return transaction(this.pool, async (tx) => {
      const { rowCount } = await tx.query(
        `UPDATE decisions SET status = 'posted', erp_doc_id = $2, posted_by = 'reconcile', posted_at = now(), lease_until = NULL, updated_at = now()
         WHERE id = $1 AND status IN ('queued', 'posting', 'failed')`,
        [d.id, erpDocId],
      );
      if (rowCount !== 1) return false;
      await appendAudit(tx, d.org, {
        type: "decision.repaired",
        actor: "reconciler",
        decisionId: d.id,
        data: { erpDocId, was: d.status, externalId: d.external_id },
      });
      return true;
    });
  }

  /** Records a discrepancy once per ERP record and kind. True if it is new. */
  flag(d: DecisionRow, kind: DiscrepancyKind, erpDocId: string, detail: Record<string, unknown>): Promise<boolean> {
    return transaction(this.pool, async (tx) => {
      const { rowCount } = await tx.query(
        `INSERT INTO discrepancies (org, kind, decision_id, erp_doc_id, detail) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (kind, erp_doc_id) DO NOTHING`,
        [d.org, kind, d.id, erpDocId, detail],
      );
      if (rowCount !== 1) return false;
      await appendAudit(tx, d.org, {
        type: "discrepancy.found",
        actor: "reconciler",
        decisionId: d.id,
        data: { kind, erpDocId, ...detail },
      });
      return true;
    });
  }

  async list(org: string, status: "open" | "resolved" | undefined, limit: number, offset: number): Promise<DiscrepancyRow[]> {
    const { rows } = await this.pool.query<DiscrepancyRow>(
      `SELECT ${COLUMNS} FROM discrepancies WHERE org = $1 AND ($2::text IS NULL OR status = $2) ORDER BY id DESC LIMIT $3 OFFSET $4`,
      [org, status ?? null, limit, offset],
    );
    return rows;
  }

  /** undefined if there is no such open discrepancy in the org. */
  resolve(org: string, id: number, actor: string, note: string): Promise<DiscrepancyRow | undefined> {
    return transaction(this.pool, async (tx) => {
      const { rows } = await tx.query<DiscrepancyRow>(
        `UPDATE discrepancies SET status = 'resolved', resolved_by = $3, note = $4, resolved_at = now()
         WHERE id = $1 AND org = $2 AND status = 'open' RETURNING ${COLUMNS}`,
        [id, org, actor, note],
      );
      const r = rows[0];
      if (!r) return undefined;
      await appendAudit(tx, org, { type: "discrepancy.resolved", actor, decisionId: r.decision_id, data: { id, kind: r.kind, note } });
      return r;
    });
  }
}
