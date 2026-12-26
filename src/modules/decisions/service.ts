import { randomUUID } from "node:crypto";
import type pg from "pg";
import { type ApiKey, HttpError } from "../../lib/http.js";
import type { Metrics } from "../../lib/metrics.js";
import { transaction } from "../../lib/tx.js";
import { appendAudit } from "../audit/repository.js";
import type { DecisionRepository, DecisionRow } from "./repository.js";
import { checkBill, checkPayment, initialStatus, type Limits } from "./rules.js";
import type { SubmitBody } from "./schemas.js";

/** Prefix of every externalId this service sends; the reconciler uses it to tell its records from hand-keyed ones. */
export const EXTERNAL_PREFIX = "epo-";
const actor = (k: ApiKey) => `key:${k.name}`;

export const view = (d: DecisionRow) => ({
  id: d.id,
  kind: d.kind,
  status: d.status,
  externalId: d.external_id,
  vendor: d.vendor_code,
  invoiceNumber: d.invoice_number,
  poNumber: d.po_number,
  billId: d.bill_id,
  amountMinor: d.amount_minor,
  currency: d.currency,
  date: d.due_or_pay_date,
  reason: d.reason,
  agentRunId: d.agent_run_id,
  violations: d.violations,
  approvedBy: d.approved_by,
  attempts: d.attempts,
  erpDocId: d.erp_doc_id,
  postedBy: d.posted_by,
  postedAt: d.posted_at,
  lastError: d.last_error,
  createdAt: d.created_at,
});

export type SubmitResult = { decision: DecisionRow } | { duplicateOf: string };

const isUniqueViolation = (err: unknown, constraint: string) =>
  typeof err === "object" && err !== null && "code" in err && err.code === "23505" && "constraint" in err && err.constraint === constraint;

export class DecisionService {
  constructor(
    private readonly pool: pg.Pool,
    private readonly repo: DecisionRepository,
    private readonly limits: Limits,
    private readonly metrics: Metrics,
  ) {}

  /** Checks the rules and records the decision, all in one transaction with its audit event. */
  async submit(key: ApiKey, body: SubmitBody): Promise<SubmitResult> {
    try {
      const result = await transaction(this.pool, (tx) =>
        body.kind === "post_bill" ? this.bill(tx, key, body) : this.payment(tx, key, body),
      );
      if ("decision" in result) this.metrics.decisions.inc({ kind: body.kind, status: result.decision.status });
      return result;
    } catch (err) {
      // Lost a race with a concurrent submit of the same invoice: the unique index decided, so report the winner.
      if (body.kind === "post_bill" && isUniqueViolation(err, "decisions_one_live_invoice")) {
        const winner = await this.repo.liveBill(this.pool, key.org, body.vendor, body.invoiceNumber);
        if (winner) return { duplicateOf: winner };
      }
      throw err;
    }
  }

  private async bill(tx: pg.PoolClient, key: ApiKey, b: Extract<SubmitBody, { kind: "post_bill" }>): Promise<SubmitResult> {
    const existing = await this.repo.liveBill(tx, key.org, b.vendor, b.invoiceNumber);
    if (existing) return { duplicateOf: existing };
    const vendor = await this.repo.vendor(tx, key.org, b.vendor);
    const po = b.poNumber === null ? undefined : await this.repo.lockPo(tx, key.org, b.poNumber);
    const lookalikeInvoice = await this.repo.lookalike(tx, key.org, b.vendor, b.amountMinor, b.invoiceNumber);
    const violations = checkBill(
      { amountMinor: b.amountMinor, currency: b.currency, poNumber: b.poNumber, vendor, po, lookalikeInvoice },
      this.limits,
    );
    const id = randomUUID();
    const decision = await this.repo.insert(tx, {
      id,
      org: key.org,
      kind: "post_bill",
      external_id: `${EXTERNAL_PREFIX}${id}`,
      submitted_by: key.id,
      agent_run_id: b.agentRunId ?? null,
      reason: b.reason,
      vendor_code: b.vendor,
      invoice_number: b.invoiceNumber,
      po_number: b.poNumber,
      bill_id: null,
      amount_minor: b.amountMinor,
      currency: b.currency,
      due_or_pay_date: b.dueDate,
      status: initialStatus(violations),
      violations,
    });
    await this.audit(tx, key, decision);
    return { decision };
  }

  private async payment(tx: pg.PoolClient, key: ApiKey, p: Extract<SubmitBody, { kind: "pay_bill" }>): Promise<SubmitResult> {
    const bill = await this.repo.lockBill(tx, key.org, p.billId);
    if (!bill) throw new HttpError(404, "Bill not found");
    const vendor = await this.repo.vendor(tx, key.org, bill.vendorCode);
    const violations = checkPayment({ amountMinor: p.amountMinor, now: new Date(), vendor, bill, paidMinor: bill.paidMinor }, this.limits);
    const id = randomUUID();
    const decision = await this.repo.insert(tx, {
      id,
      org: key.org,
      kind: "pay_bill",
      external_id: `${EXTERNAL_PREFIX}${id}`,
      submitted_by: key.id,
      agent_run_id: p.agentRunId ?? null,
      reason: p.reason,
      vendor_code: bill.vendorCode,
      invoice_number: null,
      po_number: null,
      bill_id: p.billId,
      amount_minor: p.amountMinor,
      currency: bill.currency,
      due_or_pay_date: p.payDate,
      status: initialStatus(violations),
      violations,
    });
    await this.audit(tx, key, decision);
    return { decision };
  }

  private audit(tx: pg.PoolClient, key: ApiKey, d: DecisionRow) {
    return appendAudit(tx, key.org, {
      type: "decision.submitted",
      actor: actor(key),
      decisionId: d.id,
      data: {
        kind: d.kind,
        status: d.status,
        vendor: d.vendor_code,
        invoiceNumber: d.invoice_number,
        billId: d.bill_id,
        amountMinor: d.amount_minor,
        currency: d.currency,
        reason: d.reason,
        agentRunId: d.agent_run_id,
        violations: d.violations.map((v) => v.code),
      },
    });
  }

  /** A person's answer to a decision the rules parked. The key that submitted a decision cannot approve it. */
  review(key: ApiKey, id: string, approve: boolean, note: string | undefined): Promise<DecisionRow> {
    return transaction(this.pool, async (tx) => {
      const d = await this.repo.get(key.org, id, tx, true);
      if (!d) throw new HttpError(404, "Decision not found");
      if (d.status !== "pending_approval") throw new HttpError(409, `Decision is ${d.status}, not pending_approval`);
      if (d.submitted_by === key.id) throw new HttpError(403, "A decision cannot be reviewed by the key that submitted it");
      const updated = await this.repo.setReviewed(tx, id, approve ? "queued" : "rejected", key.name);
      await appendAudit(tx, key.org, {
        type: approve ? "decision.approved" : "decision.rejected",
        actor: actor(key),
        decisionId: id,
        data: { note: note ?? null, violations: d.violations.map((v) => v.code) },
      });
      return updated;
    });
  }
}
