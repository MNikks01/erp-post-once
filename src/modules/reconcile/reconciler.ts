import type pg from "pg";
import type { Logger } from "pino";
import type { Metrics } from "../../lib/metrics.js";
import type { DecisionRow } from "../decisions/repository.js";
import { EXTERNAL_PREFIX } from "../decisions/service.js";
import type { DocType, ErpClient, ErpDoc } from "../erp/client.js";
import type { DiscrepancyKind, ReconcileRepository } from "./repository.js";

export interface ReconcileDeps {
  pool: pg.Pool;
  repo: ReconcileRepository;
  erp: ErpClient;
  metrics: Metrics;
  log: Logger;
  /** Each scan starts this far before where the last one ended, so a record that became visible late is not missed. */
  overlapMs?: number;
}

export interface ReconcileSummary {
  ran: boolean;
  scanned: number;
  repaired: number;
  flagged: number;
  unknownExternalIds: number;
}

const LOCK = 722101;

/**
 * Walks every ERP record changed since the last scan and compares it with the ledger:
 * - our record in the ERP, ledger not posted (crash or timeout after commit): repaired to posted;
 * - posted, but the ERP amount differs or someone voided it: flagged;
 * - a hand-keyed bill for an invoice we already posted: flagged as a duplicate.
 * One scan at a time across all processes (advisory lock); a run that finds the lock taken does nothing.
 */
export async function reconcile(deps: ReconcileDeps): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { ran: false, scanned: 0, repaired: 0, flagged: 0, unknownExternalIds: 0 };
  const client = await deps.pool.connect();
  try {
    const { rows } = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [LOCK]);
    if (!rows[0]!.ok) return summary;
    summary.ran = true;
    try {
      const from = (await deps.repo.scannedTo())?.getTime() ?? 0;
      const since = new Date(Math.max(0, from - (deps.overlapMs ?? 300_000))).toISOString();
      let seen = from;
      for (const type of ["bill", "payment"] satisfies DocType[]) {
        for (let cursor: number | null = 0; cursor !== null;) {
          const page = await deps.erp.list(type, since, cursor);
          for (const doc of page.items) {
            await check(doc, deps, summary);
            seen = Math.max(seen, Date.parse(doc.updatedAt));
          }
          summary.scanned += page.items.length;
          cursor = page.nextCursor;
        }
      }
      await deps.repo.setScannedTo(new Date(seen));
      deps.metrics.reconcileLastRun.set(Date.now() / 1000);
      if (summary.repaired || summary.flagged || summary.unknownExternalIds) deps.log.warn(summary, "reconciliation found differences");
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [LOCK]);
    }
    return summary;
  } finally {
    client.release();
  }
}

async function check(doc: ErpDoc, deps: ReconcileDeps, s: ReconcileSummary) {
  if (doc.externalId?.startsWith(EXTERNAL_PREFIX)) {
    const d = await deps.repo.byExternalId(doc.externalId);
    if (!d) {
      // Ours by its prefix but not in the ledger: only possible after restoring an older backup. Logged, not guessed at.
      s.unknownExternalIds++;
      deps.metrics.reconcile.inc({ kind: "unknown_external_id" });
      deps.log.error({ erpDocId: doc.id, externalId: doc.externalId }, "ERP record has our externalId but no decision");
      return;
    }
    if (d.status === "queued" || d.status === "posting" || d.status === "failed") {
      if (await deps.repo.repair(d, doc.id)) {
        s.repaired++;
        deps.metrics.reconcile.inc({ kind: "repaired" });
        deps.metrics.posted.inc({ by: "reconcile" });
      }
      return;
    }
    if (d.status !== "posted") return;
    if (doc.status === "voided") await flag(deps, s, d, "voided_in_erp", doc.id, { erpStatus: doc.status });
    else if (doc.amountMinor !== d.amount_minor)
      await flag(deps, s, d, "amount_mismatch", doc.id, { ledgerAmountMinor: d.amount_minor, erpAmountMinor: doc.amountMinor });
    return;
  }
  if (doc.type === "bill" && doc.externalId === null && doc.invoiceNumber && doc.status !== "voided") {
    const ours = await deps.repo.postedBillFor(doc.vendor, doc.invoiceNumber);
    if (ours && ours.erp_doc_id !== doc.id)
      await flag(deps, s, ours, "duplicate_in_erp", doc.id, { invoiceNumber: doc.invoiceNumber, ourErpDocId: ours.erp_doc_id });
  }
}

async function flag(
  deps: ReconcileDeps,
  s: ReconcileSummary,
  d: DecisionRow,
  kind: DiscrepancyKind,
  erpDocId: string,
  detail: Record<string, unknown>,
) {
  if (await deps.repo.flag(d, kind, erpDocId, detail)) {
    s.flagged++;
    deps.metrics.reconcile.inc({ kind });
  }
}
