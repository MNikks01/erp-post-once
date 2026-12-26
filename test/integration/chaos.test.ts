import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { openSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMetrics } from "../../src/lib/metrics.js";
import { verifyChain } from "../../src/modules/audit/chain.js";
import { AuditRepository } from "../../src/modules/audit/repository.js";
import { ApiKeyRepository } from "../../src/modules/auth/repository.js";
import { DecisionRepository } from "../../src/modules/decisions/repository.js";
import { DecisionService } from "../../src/modules/decisions/service.js";
import { ErpClient } from "../../src/modules/erp/client.js";
import { reconcile } from "../../src/modules/reconcile/reconciler.js";
import { ReconcileRepository } from "../../src/modules/reconcile/repository.js";
import { ERP_TOKEN, freshDatabase, setFaults, silent, startErp } from "../helpers.js";

const adminUrl = process.env.DATABASE_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const BILLS = Number(process.env.CHAOS_BILLS ?? 200);
const PAYMENTS = BILLS / 2;
const WORKERS = 4;

/**
 * The claim this product makes, tested the hard way: real worker processes are killed with SIGKILL at random
 * moments while the ERP commits and then hangs, drops the connection or answers 503. At the end every decision
 * must be in the ERP exactly once, with no stray records, and a reconciliation must find nothing to fix.
 */
describe.skipIf(!adminUrl)("chaos: SIGKILLed workers and a faulty ERP", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let erp: Awaited<ReturnType<typeof startErp>>;
  const workers = new Set<ChildProcess>();
  let kills = 0;

  const spawnWorker = () => {
    const child = spawn(process.execPath, ["dist/worker.js"], {
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: db.url,
        ERP_URL: erp.url,
        ERP_TOKEN,
        ERP_TIMEOUT_MS: "250",
        LEASE_MS: "1500",
        RETRY_BASE_MS: "20",
        POLL_INTERVAL_MS: "20",
        WORKER_CONCURRENCY: "8",
        POST_MAX_ATTEMPTS: "20",
        WORKER_PORT: "0",
        HOST: "127.0.0.1",
        LOG_LEVEL: process.env.CHAOS_LOG ? "info" : "silent",
        // Off, so the workers alone must get it right; the test reconciles at the end as a check.
        RECONCILE_INTERVAL_MS: "3600000",
        SHUTDOWN_TIMEOUT_MS: "5000",
      },
      stdio: process.env.CHAOS_LOG ? ["ignore", openSync(process.env.CHAOS_LOG, "a"), openSync(process.env.CHAOS_LOG, "a")] : "ignore",
    });
    workers.add(child);
    child.once("exit", () => workers.delete(child));
    return child;
  };

  beforeAll(async () => {
    execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"], { stdio: "inherit" });
    db = await freshDatabase(adminUrl!, "chaos");
    erp = await startErp();
  }, 120_000);
  afterAll(async () => {
    for (const w of workers) w.kill("SIGKILL");
    await erp?.close();
    await db?.drop();
  });

  it(`posts ${BILLS} bills and ${PAYMENTS} payments exactly once`, async () => {
    const repo = new DecisionRepository(db.pool);
    const keys = new ApiKeyRepository(db.pool);
    const key = (await keys.findActive(await keys.create("acme", "chaos-agent", "agent")))!;
    await repo.upsertVendor("acme", { code: "MAERSK", name: "Maersk Line", currency: "USD", status: "active", bankChangedAt: null });
    await repo.upsertPo("acme", { number: "PO-1", vendor: "MAERSK", currency: "USD", amountMinor: 1_000_000_000 });
    const service = new DecisionService(
      db.pool,
      repo,
      { autoApproveLimitMinor: 1_000_000_000, poToleranceBps: 0, bankChangeHoldDays: 0 },
      createMetrics(),
    );
    const bills: { id: string; amount: number }[] = [];
    for (let i = 0; i < BILLS; i++) {
      const r = await service.submit(key, {
        kind: "post_bill",
        vendor: "MAERSK",
        invoiceNumber: `CHAOS-${i}`,
        poNumber: "PO-1",
        amountMinor: 10_000 + i,
        currency: "USD",
        dueDate: "2027-02-01",
        reason: "chaos",
      });
      if (!("decision" in r) || r.decision.status !== "queued") throw new Error("bill not queued");
      bills.push({ id: r.decision.id, amount: r.decision.amount_minor });
    }
    for (const b of bills.slice(0, PAYMENTS)) {
      const r = await service.submit(key, {
        kind: "pay_bill",
        billId: b.id,
        amountMinor: b.amount,
        payDate: "2027-02-01",
        reason: "chaos",
      });
      if (!("decision" in r) || r.decision.status !== "queued") throw new Error("payment not queued");
    }

    // About one call in three misbehaves; most of those after the ERP has already committed.
    await setFaults(erp.url, [
      ...(["create_bill", "create_payment"] as const).flatMap((op) => [
        { op, mode: "commit_then_hang", probability: 0.12, delayMs: 0 },
        { op, mode: "commit_then_reset", probability: 0.1 },
        { op, mode: "commit_then_503", probability: 0.06 },
        { op, mode: "reject_503", probability: 0.06 },
      ]),
      { op: "find", mode: "reject_503", probability: 0.1 },
      { op: "find", mode: "slow", probability: 0.1, delayMs: 100 },
    ]);

    for (let i = 0; i < WORKERS; i++) spawnWorker();
    const pending = async () =>
      (await db.pool.query<{ n: number }>("SELECT count(*)::int8 AS n FROM decisions WHERE status NOT IN ('posted', 'failed')")).rows[0]!.n;
    const deadline = Date.now() + Number(process.env.CHAOS_DEADLINE_MS ?? 150_000);
    while ((await pending()) > 0) {
      if (Date.now() > deadline) throw new Error(`still ${await pending()} decisions open`);
      await sleep(150 + Math.random() * 250);
      const victim = [...workers][Math.floor(Math.random() * workers.size)];
      if (victim && workers.size > 1) {
        victim.kill("SIGKILL");
        kills++;
        spawnWorker();
      }
    }

    // Graceful stop of the survivors: SIGTERM, and each exits 0. The wait lets a just-respawned worker finish booting;
    // one stopped during boot dies by the signal before its handler is installed, as it should.
    await sleep(2_000);
    const codes = await Promise.all(
      [...workers].map(async (w) => {
        const exited = once(w, "exit");
        w.kill("SIGTERM");
        const [code, signal] = await exited;
        return code ?? signal;
      }),
    );
    expect(codes).toEqual(codes.map(() => 0));
    await setFaults(erp.url, []);

    const { rows } = await db.pool.query<{ external_id: string; status: string; erp_doc_id: string }>(
      "SELECT external_id, status, erp_doc_id FROM decisions",
    );
    expect(rows).toHaveLength(BILLS + PAYMENTS);
    expect(rows.filter((r) => r.status !== "posted")).toEqual([]);
    for (const r of rows) {
      const docs = erp.erp.docs.filter((d) => d.externalId === r.external_id);
      expect(docs, r.external_id).toHaveLength(1);
      expect(docs[0]!.id).toBe(r.erp_doc_id);
    }
    expect(erp.erp.docs).toHaveLength(BILLS + PAYMENTS);
    expect(erp.erp.docs.filter((d) => d.type === "bill" && d.status === "paid")).toHaveLength(PAYMENTS);

    const client = new ErpClient(erp.url, ERP_TOKEN, 2_000);
    const summary = await reconcile({
      pool: db.pool,
      repo: new ReconcileRepository(db.pool),
      erp: client,
      metrics: createMetrics(),
      log: silent,
    });
    expect(summary).toMatchObject({ ran: true, scanned: BILLS + PAYMENTS, repaired: 0, flagged: 0, unknownExternalIds: 0 });
    const audit = new AuditRepository(db.pool);
    expect(await verifyChain("acme", audit.all("acme"), await audit.head("acme"))).toMatchObject({ valid: true });

    const by = Object.fromEntries(
      (await db.pool.query<{ posted_by: string; n: number }>("SELECT posted_by, count(*)::int8 AS n FROM decisions GROUP BY 1")).rows.map(
        (r) => [r.posted_by, r.n],
      ),
    );
    const outcomes = (
      await db.pool.query<{ k: string; n: number }>("SELECT action || ':' || outcome AS k, count(*)::int8 AS n FROM attempts GROUP BY 1")
    ).rows;
    console.log(JSON.stringify({ kills, postedBy: by, attempts: Object.fromEntries(outcomes.map((o) => [o.k, o.n])), erp: erp.erp.stats }));
    // The run must have gone through the hard paths, or it proved nothing.
    expect(kills).toBeGreaterThan(5);
    expect(by.lookup ?? 0).toBeGreaterThan(10);
  }, 200_000);
});
