import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { createMetrics } from "../../src/lib/metrics.js";
import { ApiKeyRepository } from "../../src/modules/auth/repository.js";
import { ErpClient } from "../../src/modules/erp/client.js";
import { postDecision, type PosterDeps } from "../../src/modules/posting/poster.js";
import { PostingRepository } from "../../src/modules/posting/repository.js";
import { reconcile } from "../../src/modules/reconcile/reconciler.js";
import { ReconcileRepository } from "../../src/modules/reconcile/repository.js";
import { ERP_TOKEN, erpAdmin, freshDatabase, setFaults, silent, startErp, testConfig } from "../helpers.js";
import { inject } from "../inject.js";

const adminUrl = process.env.DATABASE_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!adminUrl)("erp-post-once (Postgres, mock ERP)", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let erp: Awaited<ReturnType<typeof startErp>>;
  let app: ReturnType<typeof buildApp>;
  let config: ReturnType<typeof testConfig>;
  let poster: PosterDeps;
  let repo: PostingRepository;
  let client: ErpClient;
  let reconcileNow: () => ReturnType<typeof reconcile>;
  const keys: Record<"agent" | "approver" | "admin" | "other", string> = { agent: "", approver: "", admin: "", other: "" };
  let n = 0;

  const call = (method: "GET" | "POST" | "PUT", url: string, payload?: object, key = keys.agent, headers: Record<string, string> = {}) =>
    inject(app, { method, url, headers: { authorization: `Bearer ${key}`, ...headers }, ...(payload ? { payload } : {}) });
  const submit = (body: object, key = keys.agent, idem: string = randomUUID()) =>
    call("POST", "/v1/decisions", body, key, { "idempotency-key": idem });
  const bill = (o: Record<string, unknown> = {}) => ({
    kind: "post_bill",
    vendor: "MAERSK",
    invoiceNumber: `INV-${++n}`,
    poNumber: "PO-100",
    // Distinct amounts: the same vendor and amount under another invoice number is parked as a possible duplicate.
    amountMinor: 100_000 + n,
    currency: "USD",
    dueDate: "2027-01-31",
    reason: "Rates match the contract; accessorials verified against the BOL",
    ...o,
  });
  const decision = async (id: string, key = keys.agent) => (await call("GET", `/v1/decisions/${id}`, undefined, key)).json();
  const docsFor = (externalId: string) => erp.erp.docs.filter((d) => d.externalId === externalId);
  const steps = (d: { attemptLog: { action: string; outcome: string }[] }) => d.attemptLog.map((a) => `${a.action}:${a.outcome}`);

  /** Runs the worker's claim-and-post loop in this process until nothing is due. */
  async function drain(maxRounds = 300) {
    for (let i = 0; i < maxRounds; i++) {
      const claimed = await repo.claim(10, config.LEASE_MS);
      await Promise.all(claimed.map((d) => postDecision(d, poster)));
      if (!claimed.length) {
        const { rows } = await db.pool.query<{ n: number }>(
          `SELECT count(*)::int8 AS n FROM decisions d WHERE status = 'queued'
             AND (kind = 'post_bill' OR EXISTS (SELECT 1 FROM decisions b WHERE b.id = d.bill_id AND b.status IN ('posted', 'rejected', 'failed')))`,
        );
        if (!rows[0]!.n) return;
        await sleep(20);
      }
    }
    throw new Error("drain did not finish");
  }

  beforeAll(async () => {
    db = await freshDatabase(adminUrl!, "api");
    erp = await startErp();
    config = testConfig(db.url, erp.url, {
      POST_MAX_ATTEMPTS: "3",
      RETRY_BASE_MS: "10",
      LEASE_MS: "2000",
      SUBMIT_RATE_LIMIT_PER_MINUTE: "1000",
    });
    const metrics = createMetrics();
    app = buildApp({ config, pool: db.pool, log: silent, metrics });
    const k = new ApiKeyRepository(db.pool);
    keys.agent = await k.create("acme", "ap-agent", "agent");
    keys.approver = await k.create("acme", "controller", "approver");
    keys.admin = await k.create("acme", "ops", "admin");
    keys.other = await k.create("globex", "their-agent", "agent");
    repo = new PostingRepository(db.pool);
    client = new ErpClient(erp.url, ERP_TOKEN, config.ERP_TIMEOUT_MS, metrics);
    poster = { repo, erp: client, metrics, log: silent, maxAttempts: 3, retryBaseMs: 10 };
    reconcileNow = () => reconcile({ pool: db.pool, repo: new ReconcileRepository(db.pool), erp: client, metrics, log: silent });

    const put = async (url: string, body: object) => expect((await call("PUT", url, body, keys.admin)).statusCode).toBe(200);
    await put("/v1/vendors/MAERSK", { name: "Maersk Line", currency: "USD" });
    await put("/v1/vendors/BLOCKED", { name: "Shell Co", currency: "USD", status: "blocked" });
    await put("/v1/vendors/NEWBANK", { name: "New Bank Freight", currency: "USD", bankChangedAt: new Date().toISOString() });
    await put("/v1/purchase-orders/PO-100", { vendor: "MAERSK", currency: "USD", amountMinor: 100_000_000 });
    await put("/v1/purchase-orders/PO-SMALL", { vendor: "MAERSK", currency: "USD", amountMinor: 1_000_000 });
    expect(
      (await call("PUT", "/v1/purchase-orders/PO-X", { vendor: "NOBODY", currency: "USD", amountMinor: 1 }, keys.admin)).statusCode,
    ).toBe(422);
  });
  afterAll(async () => {
    await erp?.close();
    await db?.drop();
  });
  beforeEach(() => setFaults(erp.url, []));

  describe("health, auth and validation", () => {
    it("serves liveness, readiness and metrics without a key, and fails readiness while draining", async () => {
      expect((await inject(app, "/healthz")).statusCode).toBe(200);
      expect((await inject(app, "/readyz")).json()).toEqual({ status: "ready" });
      expect((await inject(app, "/metrics")).body).toContain("decisions_total");
      const draining = buildApp({ config, pool: db.pool, log: silent, isShuttingDown: () => true });
      expect((await inject(draining, "/readyz")).statusCode).toBe(503);
    });

    it("rejects a missing or wrong key, and the wrong role", async () => {
      expect((await inject(app, "/v1/decisions")).statusCode).toBe(401);
      expect((await call("GET", "/v1/decisions", undefined, "epo_not-a-real-key")).statusCode).toBe(401);
      expect((await call("PUT", "/v1/vendors/X", { name: "x", currency: "USD" })).statusCode).toBe(403);
      expect((await submit(bill(), keys.approver)).statusCode).toBe(403);
      expect((await call("GET", "/v1/audit")).statusCode).toBe(403);
      expect((await call("POST", "/v1/reconcile", undefined, keys.approver)).statusCode).toBe(403);
    });

    it("validates bodies, params, queries and the Idempotency-Key", async () => {
      const bad = await submit({ ...bill(), amountMinor: -5, currency: "usd" });
      expect(bad.statusCode).toBe(400);
      expect(Object.keys(bad.json().issues.fieldErrors)).toEqual(expect.arrayContaining(["amountMinor", "currency"]));
      expect((await call("POST", "/v1/decisions", bill())).json()).toEqual({ error: "Idempotency-Key header is required" });
      expect((await submit(bill(), keys.agent, "short")).statusCode).toBe(400);
      expect((await call("GET", "/v1/decisions/not-a-uuid")).statusCode).toBe(400);
      expect((await call("GET", "/v1/decisions?limit=500")).statusCode).toBe(400);
      expect((await submit({ ...bill(), reason: "x".repeat(40_000) })).statusCode).toBe(413);
    });
  });

  describe("submitting decisions", () => {
    it("replays a retried request instead of making a second decision", async () => {
      const body = bill();
      const first = await submit(body, keys.agent, "idem-replay-1");
      expect(first.statusCode).toBe(201);
      expect(first.json()).toMatchObject({ status: "queued", violations: [] });
      const again = await submit(body, keys.agent, "idem-replay-1");
      expect(again.headers["idempotent-replayed"]).toBe("true");
      expect(again.json().id).toBe(first.json().id);
      expect((await submit({ ...body, amountMinor: 1 }, keys.agent, "idem-replay-1")).statusCode).toBe(422);
    });

    it("refuses a second live bill for the same vendor invoice, even under concurrent submits", async () => {
      const body = bill();
      const results = await Promise.all(Array.from({ length: 8 }, () => submit(body)));
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409, 409, 409, 409, 409]);
      const winner = results.find((r) => r.statusCode === 201)!.json().id;
      expect(results.filter((r) => r.statusCode === 409).every((r) => r.json().existingId === winner)).toBe(true);
    });

    it("does not let concurrent bills overrun one PO", async () => {
      // PO-SMALL is 10,000.00 with 2% tolerance; five bills of 3,000.00 at once: only three fit.
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) => submit(bill({ poNumber: "PO-SMALL", amountMinor: 300_000 + i }))),
      );
      expect(results.map((r) => r.json().status).sort()).toEqual(["queued", "queued", "queued", "rejected", "rejected"]);
    });

    it("parks a bill that looks like one already billed under another invoice number", async () => {
      const first = (await submit(bill({ amountMinor: 424_242 }))).json();
      expect(first.status).toBe("queued");
      expect((await submit(bill({ amountMinor: 424_242 }))).json()).toMatchObject({
        status: "pending_approval",
        violations: [expect.objectContaining({ code: "possible_duplicate" })],
      });
    });

    it("rejects what breaks a rule and parks what needs a person", async () => {
      expect((await submit(bill({ vendor: "BLOCKED", poNumber: null }))).json()).toMatchObject({
        status: "rejected",
        violations: expect.arrayContaining([expect.objectContaining({ code: "vendor_blocked" })]),
      });
      expect((await submit(bill({ poNumber: "PO-404" }))).json().violations[0].code).toBe("po_unknown");
      expect((await submit(bill({ amountMinor: 6_000_000 }))).json()).toMatchObject({ status: "pending_approval" });
      expect((await call("GET", "/v1/decisions?status=pending_approval&limit=50")).json().items.length).toBeGreaterThan(0);
    });

    it("keeps orgs apart", async () => {
      const mine = (await submit(bill())).json().id;
      expect((await call("GET", `/v1/decisions/${mine}`, undefined, keys.other)).statusCode).toBe(404);
      expect((await call("GET", "/v1/decisions", undefined, keys.other)).json().items).toEqual([]);
      // globex has no vendor master, so the same vendor code is unknown there.
      expect((await submit(bill(), keys.other)).json().violations[0].code).toBe("vendor_unknown");
    });
  });

  describe("approval", () => {
    it("needs a different key than the one that submitted, and records who approved", async () => {
      const parked = (await submit(bill({ amountMinor: 7_000_000 }), keys.admin)).json();
      expect(parked.status).toBe("pending_approval");
      expect((await call("POST", `/v1/decisions/${parked.id}/approve`, {}, keys.admin)).statusCode).toBe(403);
      expect((await call("POST", `/v1/decisions/${parked.id}/reject`, {}, keys.approver)).statusCode).toBe(400);
      const ok = await call("POST", `/v1/decisions/${parked.id}/approve`, { note: "Peak-season surcharge agreed" }, keys.approver);
      expect(ok.json()).toMatchObject({ status: "queued", approvedBy: "controller" });
      expect((await call("POST", `/v1/decisions/${parked.id}/approve`, {}, keys.approver)).statusCode).toBe(409);
      await drain();
      const after = await decision(parked.id);
      expect(after.status).toBe("posted");
      expect(after.audit.map((e: { type: string }) => e.type)).toEqual(["decision.submitted", "decision.approved", "decision.posted"]);
    });
  });

  describe("posting exactly once", () => {
    it("posts a bill and keeps the attempt log and audit trail", async () => {
      const d = (await submit(bill())).json();
      await drain();
      const after = await decision(d.id);
      expect(after).toMatchObject({ status: "posted", postedBy: "create", attempts: 1 });
      expect(docsFor(d.externalId)).toHaveLength(1);
      expect(after.erpDocId).toBe(docsFor(d.externalId)[0]!.id);
      expect(steps(after)).toEqual(["create:created"]);
      expect(after.audit.map((e: { type: string }) => e.type)).toEqual(["decision.submitted", "decision.posted"]);
    });

    it.each(["commit_then_hang", "commit_then_reset", "commit_then_503"])(
      "finds the record instead of posting it again when the ERP commits and then %s",
      async (mode) => {
        await setFaults(erp.url, [{ op: "create_bill", mode, times: 1, delayMs: 0 }]);
        const d = (await submit(bill())).json();
        await drain();
        const after = await decision(d.id);
        expect(after).toMatchObject({ status: "posted", postedBy: "lookup", attempts: 2 });
        expect(steps(after)).toEqual(["create:unknown", "lookup:found"]);
        expect(docsFor(d.externalId)).toHaveLength(1);
      },
    );

    it("sends again when the lookup shows the first try never landed", async () => {
      await setFaults(erp.url, [{ op: "create_bill", mode: "reject_503", times: 1 }]);
      const d = (await submit(bill())).json();
      await drain();
      expect(steps(await decision(d.id))).toEqual(["create:unknown", "lookup:not_found", "create:created"]);
      expect(docsFor(d.externalId)).toHaveLength(1);
    });

    it("takes the ERP's word when its unique externalId refuses a second record", async () => {
      // As if a slow first try committed after a lookup had already said "not found".
      const d = (await submit(bill())).json();
      const early = await client.createBill({
        externalId: d.externalId,
        vendor: "MAERSK",
        invoiceNumber: d.invoiceNumber,
        poNumber: null,
        amountMinor: d.amountMinor,
        currency: "USD",
        dueDate: d.date,
      });
      await drain();
      expect(await decision(d.id)).toMatchObject({
        status: "posted",
        postedBy: "duplicate",
        erpDocId: early.kind === "created" && early.doc.id,
      });
      expect(docsFor(d.externalId)).toHaveLength(1);
    });

    it("gives up after the last attempt, and the reconciler repairs it once the ERP is back", async () => {
      await setFaults(erp.url, [
        { op: "create_bill", mode: "commit_then_hang", times: 1 },
        { op: "find", mode: "reject_503" },
      ]);
      const d = (await submit(bill())).json();
      await drain();
      expect(await decision(d.id)).toMatchObject({ status: "failed", attempts: 3 });
      expect(docsFor(d.externalId)).toHaveLength(1);
      await setFaults(erp.url, []);
      expect((await call("POST", "/v1/reconcile", undefined, keys.admin)).json()).toMatchObject({ ran: true });
      expect(await decision(d.id)).toMatchObject({ status: "posted", postedBy: "reconcile" });
    });

    it("fails at once on a permanent ERP refusal", async () => {
      const d = (await submit(bill())).json();
      await db.pool.query("UPDATE decisions SET vendor_code = $2 WHERE id = $1", [d.id, "X".repeat(41)]);
      await drain();
      const after = await decision(d.id);
      expect(after).toMatchObject({ status: "failed", attempts: 1 });
      expect(after.lastError).toMatch(/HTTP 400/);
    });

    it("never lets a worker that lost its lease overwrite the one that took over", async () => {
      const d = (await submit(bill())).json();
      const [first] = await repo.claim(1, 50);
      await sleep(80);
      const [second] = await repo.claim(1, 5_000);
      expect(second!.id).toBe(first!.id);
      expect(await repo.markPosted(first!, "VB-STALE", "create")).toBe(false);
      expect(await postDecision(second!, poster)).toBe("posted");
      expect((await decision(d.id)).erpDocId).not.toBe("VB-STALE");
    });

    it("never hands one decision to two workers at once", async () => {
      await Promise.all(Array.from({ length: 12 }, () => submit(bill())));
      const [a, b] = await Promise.all([repo.claim(12, 5_000), repo.claim(12, 5_000)]);
      const ids = [...a, ...b].map((d) => d.id);
      expect(ids.length).toBeGreaterThanOrEqual(12);
      expect(new Set(ids).size).toBe(ids.length);
      await Promise.all([...a, ...b].map((d) => postDecision(d, poster)));
      await drain();
    });
  });

  describe("payments", () => {
    it("waits for its bill, pays it once, and refuses to overpay", async () => {
      const b = (await submit(bill({ amountMinor: 250_000 }))).json();
      const pay = (o: object = {}) =>
        submit({ kind: "pay_bill", billId: b.id, amountMinor: 250_000, payDate: "2027-01-15", reason: "Due date reached", ...o });
      const p = (await pay()).json();
      expect(p.status).toBe("queued");
      expect((await pay({ amountMinor: 1 })).json().violations[0].code).toBe("overpayment");
      await setFaults(erp.url, [{ op: "create_payment", mode: "commit_then_reset", times: 1 }]);
      await drain();
      expect(await decision(p.id)).toMatchObject({ status: "posted", postedBy: "lookup" });
      const billDoc = (await decision(b.id)).erpDocId;
      expect(erp.erp.docs.filter((d) => d.type === "payment" && d.billId === billDoc)).toHaveLength(1);
      expect((await pay({ billId: randomUUID() })).statusCode).toBe(404);
    });

    it("holds a payment to a vendor whose bank details just changed", async () => {
      const b = (await submit(bill({ vendor: "NEWBANK", poNumber: null }))).json();
      expect(b.status).toBe("pending_approval");
      await call("POST", `/v1/decisions/${b.id}/approve`, { note: "ok" }, keys.approver);
      const p = (await submit({ kind: "pay_bill", billId: b.id, amountMinor: b.amountMinor, payDate: "2027-01-15", reason: "pay" })).json();
      expect(p).toMatchObject({ status: "pending_approval", violations: [expect.objectContaining({ code: "recent_bank_change" })] });
    });
  });

  describe("reconciliation", () => {
    it("flags an amount changed in the ERP, a voided record and a hand-keyed duplicate, once each", async () => {
      const a = (await submit(bill())).json();
      const v = (await submit(bill())).json();
      const m = (await submit(bill())).json();
      await drain();
      await reconcileNow();
      const doc = async (id: string): Promise<string> => (await decision(id)).erpDocId;
      await erpAdmin(erp.url, `/_docs/${await doc(a.id)}`, { amountMinor: 999 });
      await erpAdmin(erp.url, `/_docs/${await doc(v.id)}`, { status: "voided" });
      await erpAdmin(erp.url, "/_manual-bill", {
        vendor: "MAERSK",
        invoiceNumber: m.invoiceNumber,
        amountMinor: m.amountMinor,
        currency: "USD",
        dueDate: "2027-01-31",
      });
      expect((await reconcileNow()).flagged).toBe(3);
      expect((await reconcileNow()).flagged).toBe(0);
      const open = (await call("GET", "/v1/discrepancies?status=open", undefined, keys.approver)).json().items;
      expect(open.map((x: { kind: string }) => x.kind).sort()).toEqual(["amount_mismatch", "duplicate_in_erp", "voided_in_erp"]);
      expect((await call("GET", "/v1/discrepancies", undefined, keys.other)).statusCode).toBe(403);
      const id = open[0].id;
      expect((await call("POST", `/v1/discrepancies/${id}/resolve`, { note: "Credit note requested" }, keys.approver)).json().status).toBe(
        "resolved",
      );
      expect((await call("POST", `/v1/discrepancies/${id}/resolve`, { note: "again" }, keys.approver)).statusCode).toBe(404);
    });
  });

  describe("audit trail", () => {
    it("verifies, and detects an edited event", async () => {
      expect((await call("GET", "/v1/audit/verify", undefined, keys.approver)).json()).toMatchObject({ valid: true });
      expect((await call("GET", "/v1/audit?limit=5", undefined, keys.approver)).json().events).toHaveLength(5);
      await db.pool.query(`UPDATE audit_events SET data = data || '{"amountMinor": 1}' WHERE org = 'acme' AND seq = 2`);
      expect((await call("GET", "/v1/audit/verify", undefined, keys.approver)).json()).toMatchObject({ valid: false, brokenAtSeq: 2 });
    });
  });

  it("limits submits per key", async () => {
    const tight = buildApp({ config: { ...config, SUBMIT_RATE_LIMIT_PER_MINUTE: 2 }, pool: db.pool, log: silent });
    const hit = () =>
      inject(tight, {
        method: "POST",
        url: "/v1/decisions",
        headers: { authorization: `Bearer ${keys.agent}`, "idempotency-key": randomUUID() },
        payload: bill(),
      });
    expect([(await hit()).statusCode, (await hit()).statusCode, (await hit()).statusCode]).toEqual([201, 201, 429]);
  });
});
