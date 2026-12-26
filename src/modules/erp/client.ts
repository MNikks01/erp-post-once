import { z } from "zod";
import type { Metrics } from "../../lib/metrics.js";

export const ErpDoc = z.object({
  id: z.string(),
  type: z.enum(["bill", "payment"]),
  externalId: z.string().nullable(),
  vendor: z.string(),
  invoiceNumber: z.string().nullable(),
  billId: z.string().nullable(),
  amountMinor: z.number().int(),
  currency: z.string(),
  status: z.enum(["open", "paid", "voided"]),
  updatedAt: z.string(),
});
export type ErpDoc = z.infer<typeof ErpDoc>;
const Page = z.object({ items: z.array(ErpDoc), nextCursor: z.number().int().nullable() });
const Duplicate = z.object({ error: z.literal("duplicate_external_id"), existingId: z.string() });
const Problem = z.object({ error: z.string() }).catch({ error: "unreadable error body" });

export type DocType = ErpDoc["type"];
export interface BillCreate {
  externalId: string;
  vendor: string;
  invoiceNumber: string;
  poNumber: string | null;
  amountMinor: number;
  currency: string;
  dueDate: string;
}
export interface PaymentCreate {
  externalId: string;
  billId: string;
  amountMinor: number;
  payDate: string;
}

/**
 * What a create call came to. `unknown` is the case that matters: the request may or may not have committed
 * (timeout, dropped connection, 5xx from a gateway), so the caller must look the record up before sending again.
 */
export type CreateOutcome =
  | { kind: "created"; doc: ErpDoc }
  | { kind: "duplicate"; existingId: string }
  | { kind: "rejected"; status: number; error: string }
  | { kind: "unknown"; error: string };

/** The ERP lookup or list did not answer; nothing was changed, so it is always safe to retry. */
export class ErpUnavailable extends Error {}

/** REST client for the ERP's AP endpoints. Every call has a timeout, and every body is validated. */
export class ErpClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs: number,
    private readonly metrics?: Metrics,
  ) {}

  createBill(b: BillCreate) {
    return this.create("bills", b);
  }

  createPayment(p: PaymentCreate) {
    return this.create("payments", p);
  }

  /** The record with this externalId, or null if the ERP has none. Throws ErpUnavailable if the ERP did not answer. */
  async find(type: DocType, externalId: string): Promise<ErpDoc | null> {
    const page = await this.get("find", `${type}s?${new URLSearchParams({ externalId })}`);
    this.metrics?.erpCalls.inc({ op: "find", outcome: page.items.length ? "found" : "not_found" });
    return page.items[0] ?? null;
  }

  /** One page of records changed after `updatedAfter`, oldest first. */
  list(type: DocType, updatedAfter: string, cursor: number, limit = 200) {
    return this.get("list", `${type}s?${new URLSearchParams({ updatedAfter, cursor: String(cursor), limit: String(limit) })}`);
  }

  private async create(path: "bills" | "payments", body: BillCreate | PaymentCreate): Promise<CreateOutcome> {
    const op = path === "bills" ? "create_bill" : "create_payment";
    const outcome = await this.track(async (): Promise<CreateOutcome> => {
      let res: Response;
      try {
        res = await fetch(`${this.baseUrl}/v1/${path}`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
          redirect: "error",
        });
      } catch (err) {
        // Includes a refused connection, which sent nothing; treating it as unknown costs one lookup and is never wrong.
        return { kind: "unknown", error: describe(err) };
      }
      const json: unknown = await res.json().catch(() => null);
      if (res.status === 201) return { kind: "created", doc: ErpDoc.parse(json) };
      const dup = res.status === 409 ? Duplicate.safeParse(json) : undefined;
      if (dup?.success) return { kind: "duplicate", existingId: dup.data.existingId };
      // 429 and 5xx can come from a gateway after the ERP committed; a plain 4xx is the ERP refusing the record.
      if (res.status === 429 || res.status >= 500) return { kind: "unknown", error: `HTTP ${res.status}` };
      return { kind: "rejected", status: res.status, error: Problem.parse(json).error };
    });
    this.metrics?.erpCalls.inc({ op, outcome: outcome.kind });
    return outcome;
  }

  private async get(op: "find" | "list", path: string) {
    return this.track(async () => {
      try {
        const res = await fetch(`${this.baseUrl}/v1/${path}`, {
          headers: this.headers(),
          signal: AbortSignal.timeout(this.timeoutMs),
          redirect: "error",
        });
        if (!res.ok) throw new ErpUnavailable(`HTTP ${res.status}`);
        return Page.parse(await res.json());
      } catch (err) {
        this.metrics?.erpCalls.inc({ op, outcome: "unavailable" });
        throw err instanceof ErpUnavailable ? err : new ErpUnavailable(describe(err));
      }
    });
  }

  private headers() {
    return { authorization: `Bearer ${this.token}`, "content-type": "application/json" };
  }

  private track<T>(fn: () => Promise<T>): Promise<T> {
    return this.metrics ? this.metrics.track("erp", fn) : fn();
  }
}

const describe = (err: unknown) => {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause instanceof Error ? `: ${err.cause.message}` : "";
  return `${err.name}: ${err.message}${cause}`.slice(0, 300);
};
