import type { Logger } from "pino";
import type { Metrics } from "../../lib/metrics.js";
import { backoffMs } from "../../lib/retry.js";
import { type ErpClient, ErpUnavailable } from "../erp/client.js";
import type { Claimed, PostedBy, PostingRepository } from "./repository.js";

export interface PosterDeps {
  repo: PostingRepository;
  erp: ErpClient;
  metrics: Metrics;
  log: Logger;
  maxAttempts: number;
  retryBaseMs: number;
}

export type PostResult = "posted" | "retry" | "failed" | "lost";

/**
 * Takes one claimed decision into the ERP exactly once. The ERP rejects a second record with the same externalId,
 * so the rule is simple: once a create may have been sent, never send another without first asking the ERP whether
 * the record is already there.
 */
export async function postDecision(d: Claimed, deps: PosterDeps): Promise<PostResult> {
  if (d.kind === "pay_bill" && d.bill_status !== "posted")
    return fail(d, deps, `Bill ${d.bill_id} is ${d.bill_status}; it will never be in the ERP`);

  if (d.maybe_sent) {
    const started = performance.now();
    try {
      const found = await deps.erp.find(d.kind === "post_bill" ? "bill" : "payment", d.external_id);
      await deps.repo.recordAttempt(d, "lookup", found ? "found" : "not_found", found?.id ?? null, performance.now() - started);
      if (found) return posted(d, deps, found.id, "lookup");
    } catch (err) {
      if (!(err instanceof ErpUnavailable)) throw err;
      await deps.repo.recordAttempt(d, "lookup", "unavailable", err.message, performance.now() - started);
      return again(d, deps, `ERP lookup failed: ${err.message}`);
    }
  }

  // Checked after the lookup: a crashed worker's last create may have landed, and that still counts.
  if (d.attempts > deps.maxAttempts)
    return fail(d, deps, `Gave up after ${deps.maxAttempts} attempts. Last error: ${d.last_error ?? "none"}`);
  if (!(await deps.repo.markMaybeSent(d))) return "lost";

  const started = performance.now();
  const out =
    d.kind === "post_bill"
      ? await deps.erp.createBill({
          externalId: d.external_id,
          vendor: d.vendor_code,
          invoiceNumber: d.invoice_number!,
          poNumber: d.po_number,
          amountMinor: d.amount_minor,
          currency: d.currency,
          dueDate: d.due_or_pay_date,
        })
      : await deps.erp.createPayment({
          externalId: d.external_id,
          billId: d.bill_erp_doc_id!,
          amountMinor: d.amount_minor,
          payDate: d.due_or_pay_date,
        });
  const detail = out.kind === "created" ? out.doc.id : out.kind === "duplicate" ? out.existingId : out.error;
  await deps.repo.recordAttempt(d, "create", out.kind, detail, performance.now() - started);

  switch (out.kind) {
    case "created":
      return posted(d, deps, out.doc.id, "create");
    case "duplicate":
      // An earlier attempt landed after all; the ERP says which record it made.
      return posted(d, deps, out.existingId, "duplicate");
    case "rejected":
      return fail(d, deps, `ERP rejected the record (HTTP ${out.status}): ${out.error}`);
    case "unknown":
      return again(d, deps, `Outcome unknown: ${out.error}`);
  }
}

async function posted(d: Claimed, deps: PosterDeps, erpDocId: string, by: PostedBy): Promise<PostResult> {
  if (!(await deps.repo.markPosted(d, erpDocId, by))) return "lost";
  deps.metrics.posted.inc({ by });
  deps.log.info({ decisionId: d.id, erpDocId, by, attempt: d.attempts }, "posted to ERP");
  return "posted";
}

async function again(d: Claimed, deps: PosterDeps, error: string): Promise<PostResult> {
  if (d.attempts >= deps.maxAttempts)
    return fail(d, deps, `${error}. Gave up after ${d.attempts} attempts; the reconciler marks it posted if the ERP has it`);
  const delay = backoffMs(d.attempts, Math.random, deps.retryBaseMs);
  await deps.repo.retryLater(d, error, delay);
  deps.log.warn({ decisionId: d.id, attempt: d.attempts, delayMs: delay, error }, "will retry");
  return "retry";
}

async function fail(d: Claimed, deps: PosterDeps, error: string): Promise<PostResult> {
  if (!(await deps.repo.markFailed(d, error))) return "lost";
  deps.metrics.postFailed.inc();
  deps.log.error({ decisionId: d.id, attempt: d.attempts, error }, "decision failed");
  return "failed";
}
