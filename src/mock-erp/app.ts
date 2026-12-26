import { timingSafeEqual } from "node:crypto";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";

/**
 * A stand-in for a NetSuite- or SAP-style AP API: vendor bills and payments, each with an optional externalId that
 * must be unique, like NetSuite's. Faults can be scripted per operation to reproduce what a real ERP does on a bad
 * day: commit and then never answer, commit and drop the connection, or fail before committing.
 */

export type FaultMode = "commit_then_hang" | "commit_then_reset" | "commit_then_503" | "reject_503" | "slow";
export type Op = "create_bill" | "create_payment" | "find" | "list";

interface Fault {
  op: Op;
  mode: FaultMode;
  /** Applies to the next `times` matching calls; unset means every call (with probability, a share of them). */
  times?: number;
  probability?: number;
  delayMs: number;
}

export interface Doc {
  id: string;
  type: "bill" | "payment";
  externalId: string | null;
  vendor: string;
  invoiceNumber: string | null;
  poNumber: string | null;
  billId: string | null;
  amountMinor: number;
  currency: string;
  date: string;
  status: "open" | "paid" | "voided";
  createdAt: string;
  updatedAt: string;
}

const BillBody = z.object({
  externalId: z.string().max(100).optional(),
  vendor: z.string().min(1).max(40),
  invoiceNumber: z.string().min(1).max(60),
  poNumber: z.string().max(40).nullable().optional(),
  amountMinor: z.number().int().positive(),
  currency: z.string().length(3),
  dueDate: z.iso.date(),
});
const PaymentBody = z.object({
  externalId: z.string().max(100).optional(),
  billId: z.string().min(1),
  amountMinor: z.number().int().positive(),
  payDate: z.iso.date(),
});
const FaultBody = z.object({
  rules: z.array(
    z.object({
      op: z.enum(["create_bill", "create_payment", "find", "list"]),
      mode: z.enum(["commit_then_hang", "commit_then_reset", "commit_then_503", "reject_503", "slow"]),
      times: z.number().int().positive().optional(),
      probability: z.number().min(0).max(1).optional(),
      delayMs: z.number().int().min(0).max(60_000).default(300),
    }),
  ),
});
const ListQuery = z.object({
  externalId: z.string().optional(),
  updatedAfter: z.iso.datetime().optional(),
  cursor: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
const DocPatch = z.object({ amountMinor: z.number().int().positive().optional(), status: z.enum(["voided"]).optional() });

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const byUpdate = (a: Doc, b: Doc) => (a.updatedAt !== b.updatedAt ? (a.updatedAt < b.updatedAt ? -1 : 1) : a.id < b.id ? -1 : 1);

export interface MockErp {
  app: Express;
  docs: Doc[];
  stats: { createsCommitted: number; duplicatesRejected: number; faultsInjected: number };
  /** Ends requests left hanging, so a test server can close. */
  releaseHanging: () => void;
}

export function createMockErp(opts: { token: string; adminToken: string; random?: () => number }): MockErp {
  const random = opts.random ?? Math.random;
  const docs: Doc[] = [];
  const byExternal = new Map<string, Doc>();
  let faults: Fault[] = [];
  const stats = { createsCommitted: 0, duplicatesRejected: 0, faultsInjected: 0 };
  let seq = 1000;
  // Strictly increasing, so a list by updatedAfter never skips a write made in the same millisecond.
  let lastTs = 0;
  const stamp = () => {
    lastTs = Math.max(Date.now(), lastTs + 1);
    return new Date(lastTs).toISOString();
  };
  const hanging = new Set<Response>();

  const nextFault = (op: Op): Fault | undefined => {
    const i = faults.findIndex((f) => f.op === op && (f.probability === undefined || random() < f.probability));
    if (i < 0) return undefined;
    const f = faults[i]!;
    if (f.times !== undefined && --f.times <= 0) faults.splice(i, 1);
    stats.faultsInjected++;
    return f;
  };

  /** Runs the commit, then answers the way the fault says. */
  async function withFault(op: Op, res: Response, commit: () => { status: number; body: unknown }) {
    const f = nextFault(op);
    if (f?.mode === "reject_503") return void res.status(503).json({ error: "service unavailable" });
    if (f?.mode === "slow") await new Promise((r) => setTimeout(r, f.delayMs));
    const out = commit();
    if (!f || f.mode === "slow") return void res.status(out.status).json(out.body);
    if (f.mode === "commit_then_503") return void res.status(503).json({ error: "gateway timeout" });
    if (f.mode === "commit_then_reset") return void res.socket?.destroy();
    // commit_then_hang: the record exists, but the caller never hears so and gives up on its own timeout.
    hanging.add(res);
    res.on("close", () => hanging.delete(res));
  }

  const createDoc = (d: Omit<Doc, "id" | "createdAt" | "updatedAt" | "status">) => {
    if (d.externalId && byExternal.has(d.externalId)) {
      stats.duplicatesRejected++;
      return { status: 409, body: { error: "duplicate_external_id", existingId: byExternal.get(d.externalId)!.id } };
    }
    const now = stamp();
    const doc: Doc = { ...d, id: `${d.type === "bill" ? "VB" : "PAY"}-${++seq}`, status: "open", createdAt: now, updatedAt: now };
    docs.push(doc);
    if (doc.externalId) byExternal.set(doc.externalId, doc);
    stats.createsCommitted++;
    return { status: 201, body: doc };
  };
  const bill = (b: z.infer<typeof BillBody>) =>
    createDoc({
      type: "bill",
      externalId: b.externalId ?? null,
      vendor: b.vendor,
      invoiceNumber: b.invoiceNumber,
      poNumber: b.poNumber ?? null,
      billId: null,
      amountMinor: b.amountMinor,
      currency: b.currency,
      date: b.dueDate,
    });

  const app: Express = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "64kb" }));
  app.get("/healthz", (_req, res) => void res.json({ status: "ok" }));
  app.use((req, res, next) => {
    if (req.path.startsWith("/_")) {
      if (!same(req.header("x-erp-admin") ?? "", opts.adminToken)) return void res.status(401).json({ error: "admin token required" });
    } else {
      const auth = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
      if (!auth || !same(auth, opts.token)) return void res.status(401).json({ error: "invalid token" });
    }
    next();
  });

  app.post("/v1/bills", async (req, res) => {
    const b = BillBody.safeParse(req.body);
    if (!b.success) return void res.status(400).json({ error: "invalid bill" });
    await withFault("create_bill", res, () => bill(b.data));
  });

  app.post("/v1/payments", async (req, res) => {
    const p = PaymentBody.safeParse(req.body);
    if (!p.success) return void res.status(400).json({ error: "invalid payment" });
    await withFault("create_payment", res, () => {
      if (p.data.externalId && byExternal.has(p.data.externalId)) {
        stats.duplicatesRejected++;
        return { status: 409, body: { error: "duplicate_external_id", existingId: byExternal.get(p.data.externalId)!.id } };
      }
      const b = docs.find((d) => d.id === p.data.billId && d.type === "bill");
      if (!b || b.status === "voided") return { status: 422, body: { error: "bill not found or voided" } };
      const paid = docs.filter((d) => d.billId === b.id && d.status !== "voided").reduce((s, d) => s + d.amountMinor, 0);
      if (paid + p.data.amountMinor > b.amountMinor) return { status: 422, body: { error: "payment exceeds the open amount" } };
      const out = createDoc({
        type: "payment",
        externalId: p.data.externalId ?? null,
        vendor: b.vendor,
        invoiceNumber: null,
        poNumber: null,
        billId: b.id,
        amountMinor: p.data.amountMinor,
        currency: b.currency,
        date: p.data.payDate,
      });
      if (paid + p.data.amountMinor === b.amountMinor) Object.assign(b, { status: "paid", updatedAt: stamp() });
      return out;
    });
  });

  const list = (type: Doc["type"]) => async (req: Request, res: Response) => {
    const q = ListQuery.safeParse(req.query);
    if (!q.success) return void res.status(400).json({ error: "invalid query" });
    const f = nextFault(q.data.externalId ? "find" : "list");
    if (f?.mode === "reject_503") return void res.status(503).json({ error: "service unavailable" });
    if (f) await new Promise((r) => setTimeout(r, f.delayMs));
    const { externalId, updatedAfter, cursor, limit } = q.data;
    const items = docs
      .filter((d) => d.type === type && (!externalId || d.externalId === externalId) && (!updatedAfter || d.updatedAt > updatedAfter))
      .sort(byUpdate);
    const page = items.slice(cursor, cursor + limit);
    res.json({ items: page, nextCursor: cursor + page.length < items.length ? cursor + page.length : null });
  };
  app.get("/v1/bills", list("bill"));
  app.get("/v1/payments", list("payment"));

  // Admin: script faults, and change records the way a person working in the ERP would.
  app.put("/_faults", (req, res) => {
    faults = FaultBody.parse(req.body).rules;
    res.json({ faults });
  });
  app.get("/_stats", (_req, res) => void res.json({ ...stats, docs: docs.length, hanging: hanging.size, faults }));
  app.post("/_docs/:id", (req, res) => {
    const doc = docs.find((d) => d.id === req.params.id);
    if (!doc) return void res.status(404).json({ error: "not found" });
    Object.assign(doc, DocPatch.parse(req.body), { updatedAt: stamp() });
    res.json(doc);
  });
  /** A bill keyed by hand in the ERP, so it has no externalId. */
  app.post("/_manual-bill", (req, res) => {
    const out = bill({ ...BillBody.omit({ externalId: true }).parse(req.body) });
    res.status(out.status).json(out.body);
  });
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(err instanceof z.ZodError ? 400 : 500).json({ error: err instanceof z.ZodError ? "invalid request" : "internal error" });
  });

  return {
    app,
    docs,
    stats,
    releaseHanging: () => hanging.forEach((r) => r.socket?.destroy()),
  };
}
