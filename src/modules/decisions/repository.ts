import type pg from "pg";
import type { PurchaseOrder, Vendor, Violation } from "./rules.js";

export type Kind = "post_bill" | "pay_bill";
export type Status = "pending_approval" | "queued" | "posting" | "posted" | "rejected" | "failed";

export interface DecisionRow {
  id: string;
  org: string;
  kind: Kind;
  external_id: string;
  submitted_by: number;
  agent_run_id: string | null;
  reason: string;
  vendor_code: string;
  invoice_number: string | null;
  po_number: string | null;
  bill_id: string | null;
  amount_minor: number;
  currency: string;
  due_or_pay_date: string;
  status: Status;
  violations: Violation[];
  approved_by: string | null;
  attempts: number;
  next_attempt_at: Date;
  lease_until: Date | null;
  maybe_sent: boolean;
  erp_doc_id: string | null;
  posted_by: string | null;
  posted_at: Date | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface AttemptRow {
  attempt: number;
  action: string;
  outcome: string;
  detail: string | null;
  latency_ms: number;
  created_at: Date;
}

const COLUMNS = `id, org, kind, external_id, submitted_by, agent_run_id, reason, vendor_code, invoice_number, po_number, bill_id,
  amount_minor, currency, due_or_pay_date, status, violations, approved_by, attempts, next_attempt_at, lease_until, maybe_sent,
  erp_doc_id, posted_by, posted_at, last_error, created_at, updated_at`.split(/,\s*/);

/** Every decision column, optionally qualified by a table alias. The date comes back as text, so a due date never shifts with the time zone. */
export const decisionColumns = (alias = "") =>
  COLUMNS.map((c) =>
    c === "due_or_pay_date" ? `to_char(${alias && `${alias}.`}${c}, 'YYYY-MM-DD') AS ${c}` : `${alias && `${alias}.`}${c}`,
  ).join(", ");
export const DECISION_COLUMNS = decisionColumns();

const LIVE = "status NOT IN ('rejected', 'failed')";

type NewDecision = Pick<
  DecisionRow,
  | "id"
  | "org"
  | "kind"
  | "external_id"
  | "submitted_by"
  | "agent_run_id"
  | "reason"
  | "vendor_code"
  | "invoice_number"
  | "po_number"
  | "bill_id"
  | "amount_minor"
  | "currency"
  | "due_or_pay_date"
  | "status"
  | "violations"
>;

export class DecisionRepository {
  constructor(readonly pool: pg.Pool) {}

  async vendor(db: pg.ClientBase | pg.Pool, org: string, code: string): Promise<Vendor | undefined> {
    const { rows } = await db.query<{ code: string; currency: string; status: Vendor["status"]; bank_changed_at: Date | null }>(
      "SELECT code, currency, status, bank_changed_at FROM vendors WHERE org = $1 AND code = $2",
      [org, code],
    );
    const r = rows[0];
    return r && { code: r.code, currency: r.currency, status: r.status, bankChangedAt: r.bank_changed_at };
  }

  /** Locks the PO row, so two bills against one PO are checked one after the other and cannot both fit under it. */
  async lockPo(tx: pg.PoolClient, org: string, number: string): Promise<PurchaseOrder | undefined> {
    const { rows } = await tx.query<{ number: string; vendor_code: string; currency: string; amount_minor: number }>(
      "SELECT number, vendor_code, currency, amount_minor FROM purchase_orders WHERE org = $1 AND number = $2 FOR UPDATE",
      [org, number],
    );
    const r = rows[0];
    if (!r) return undefined;
    const billed = await tx.query<{ sum: number }>(
      `SELECT coalesce(sum(amount_minor), 0)::int8 AS sum FROM decisions WHERE org = $1 AND po_number = $2 AND kind = 'post_bill' AND ${LIVE}`,
      [org, number],
    );
    return {
      number: r.number,
      vendorCode: r.vendor_code,
      currency: r.currency,
      amountMinor: r.amount_minor,
      billedMinor: billed.rows[0]!.sum,
    };
  }

  async liveBill(db: pg.ClientBase | pg.Pool, org: string, vendor: string, invoice: string): Promise<string | undefined> {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM decisions WHERE org = $1 AND vendor_code = $2 AND invoice_number = $3 AND kind = 'post_bill' AND ${LIVE}`,
      [org, vendor, invoice],
    );
    return rows[0]?.id;
  }

  /** A live bill in the last 90 days from the same vendor for the same amount: the classic double-billed invoice. */
  async lookalike(db: pg.ClientBase | pg.Pool, org: string, vendor: string, amount: number, invoice: string): Promise<string | undefined> {
    const { rows } = await db.query<{ invoice_number: string }>(
      `SELECT invoice_number FROM decisions WHERE org = $1 AND vendor_code = $2 AND amount_minor = $3 AND invoice_number <> $4
         AND kind = 'post_bill' AND ${LIVE} AND created_at > now() - interval '90 days' LIMIT 1`,
      [org, vendor, amount, invoice],
    );
    return rows[0]?.invoice_number;
  }

  /** Locks the bill, so two payments against it are checked one after the other and cannot overpay it together. */
  async lockBill(tx: pg.PoolClient, org: string, billId: string) {
    const { rows } = await tx.query<{ status: Status; amount_minor: number; currency: string; vendor_code: string }>(
      "SELECT status, amount_minor, currency, vendor_code FROM decisions WHERE id = $1 AND org = $2 AND kind = 'post_bill' FOR UPDATE",
      [billId, org],
    );
    const r = rows[0];
    if (!r) return undefined;
    const paid = await tx.query<{ sum: number }>(
      `SELECT coalesce(sum(amount_minor), 0)::int8 AS sum FROM decisions WHERE bill_id = $1 AND kind = 'pay_bill' AND ${LIVE}`,
      [billId],
    );
    return { status: r.status, amountMinor: r.amount_minor, currency: r.currency, vendorCode: r.vendor_code, paidMinor: paid.rows[0]!.sum };
  }

  async insert(tx: pg.PoolClient, d: NewDecision): Promise<DecisionRow> {
    const { rows } = await tx.query<DecisionRow>(
      `INSERT INTO decisions (id, org, kind, external_id, submitted_by, agent_run_id, reason, vendor_code, invoice_number, po_number, bill_id,
         amount_minor, currency, due_or_pay_date, status, violations)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
       RETURNING ${DECISION_COLUMNS}`,
      [
        d.id,
        d.org,
        d.kind,
        d.external_id,
        d.submitted_by,
        d.agent_run_id,
        d.reason,
        d.vendor_code,
        d.invoice_number,
        d.po_number,
        d.bill_id,
        d.amount_minor,
        d.currency,
        d.due_or_pay_date,
        d.status,
        JSON.stringify(d.violations),
      ],
    );
    return rows[0]!;
  }

  async get(org: string, id: string, db: pg.ClientBase | pg.Pool = this.pool, lock = false): Promise<DecisionRow | undefined> {
    const { rows } = await db.query<DecisionRow>(
      `SELECT ${DECISION_COLUMNS} FROM decisions WHERE id = $1 AND org = $2${lock ? " FOR UPDATE" : ""}`,
      [id, org],
    );
    return rows[0];
  }

  async list(
    org: string,
    f: { status?: Status | undefined; kind?: Kind | undefined; limit: number; offset: number },
  ): Promise<DecisionRow[]> {
    const { rows } = await this.pool.query<DecisionRow>(
      `SELECT ${DECISION_COLUMNS} FROM decisions WHERE org = $1 AND ($2::text IS NULL OR status = $2) AND ($3::text IS NULL OR kind = $3)
       ORDER BY created_at DESC, id LIMIT $4 OFFSET $5`,
      [org, f.status ?? null, f.kind ?? null, f.limit, f.offset],
    );
    return rows;
  }

  async setReviewed(tx: pg.PoolClient, id: string, status: "queued" | "rejected", approver: string): Promise<DecisionRow> {
    const { rows } = await tx.query<DecisionRow>(
      `UPDATE decisions SET status = $2, approved_by = $3, next_attempt_at = now(), updated_at = now() WHERE id = $1 RETURNING ${DECISION_COLUMNS}`,
      [id, status, approver],
    );
    return rows[0]!;
  }

  async attempts(id: string): Promise<AttemptRow[]> {
    const { rows } = await this.pool.query<AttemptRow>(
      "SELECT attempt, action, outcome, detail, latency_ms, created_at FROM attempts WHERE decision_id = $1 ORDER BY id LIMIT 200",
      [id],
    );
    return rows;
  }

  async upsertVendor(
    org: string,
    v: { code: string; name: string; currency: string; status: Vendor["status"]; bankChangedAt: string | null },
  ) {
    await this.pool.query(
      `INSERT INTO vendors (org, code, name, currency, status, bank_changed_at) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (org, code) DO UPDATE SET name = $3, currency = $4, status = $5, bank_changed_at = $6, updated_at = now()`,
      [org, v.code, v.name, v.currency, v.status, v.bankChangedAt],
    );
  }

  /** False if the PO's vendor is not in the vendor master. */
  async upsertPo(org: string, p: { number: string; vendor: string; currency: string; amountMinor: number }): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `INSERT INTO purchase_orders (org, number, vendor_code, currency, amount_minor)
       SELECT $1, $2, $3, $4, $5 WHERE EXISTS (SELECT 1 FROM vendors WHERE org = $1 AND code = $3)
       ON CONFLICT (org, number) DO UPDATE SET vendor_code = $3, currency = $4, amount_minor = $5, updated_at = now()`,
      [org, p.number, p.vendor, p.currency, p.amountMinor],
    );
    return rowCount === 1;
  }
}
