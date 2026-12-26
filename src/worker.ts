import { createServer } from "node:http";
import pino from "pino";
import { loadConfig } from "./config.js";
import { initErrorTracking } from "./lib/errors.js";
import { closeServer, installShutdown } from "./lib/lifecycle.js";
import { createMetrics } from "./lib/metrics.js";
import { migrate } from "./lib/migrate.js";
import { createPool } from "./lib/pool.js";
import { ErpClient } from "./modules/erp/client.js";
import { postDecision } from "./modules/posting/poster.js";
import { PostingRepository } from "./modules/posting/repository.js";
import { reconcile } from "./modules/reconcile/reconciler.js";
import { ReconcileRepository } from "./modules/reconcile/repository.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
initErrorTracking({ dsn: config.SENTRY_DSN, environment: config.APP_ENV, release: config.GIT_SHA });
const pool = createPool(config, log, "erp-post-once-worker");
await migrate(pool);
const metrics = createMetrics();
const stop = new AbortController();
const repo = new PostingRepository(pool);
const erp = new ErpClient(config.ERP_URL, config.ERP_TOKEN, config.ERP_TIMEOUT_MS, metrics);
const posterDeps = { repo, erp, metrics, log, maxAttempts: config.POST_MAX_ATTEMPTS, retryBaseMs: config.RETRY_BASE_MS };
const reconcileDeps = { pool, repo: new ReconcileRepository(pool), erp, metrics, log };

let lastLoop = Date.now();

const health = createServer((req, res) => {
  void (async () => {
    if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": metrics.registry.contentType }).end(await metrics.registry.metrics());
      return;
    }
    if (req.url !== "/healthz") return void res.writeHead(404).end();
    // Unhealthy if the loop has not polled for a minute (or 20 poll intervals, if longer).
    const stalled = Date.now() - lastLoop > Math.max(60_000, config.POLL_INTERVAL_MS * 20);
    res.writeHead(stalled ? 503 : 200, { "content-type": "application/json" }).end(JSON.stringify({ status: stalled ? "stalled" : "ok" }));
  })();
});
health.listen(config.WORKER_PORT, config.HOST, () => log.info({ address: health.address() }, "worker health listening"));

const inFlight = new Set<Promise<void>>();
let loopDone: Promise<void> = Promise.resolve();
installShutdown(log, config.SHUTDOWN_TIMEOUT_MS, [
  // Stop claiming and let in-flight posts finish; one cut off by the deadline is claimed again when its lease runs out.
  async () => {
    stop.abort();
    await loopDone;
    await Promise.allSettled(inFlight);
  },
  () => closeServer(health),
  () => pool.end(),
]);

let wake = () => {};
let lastSweep = 0;
// First scan one interval after boot, so a crash-looping worker does not rescan the ERP on every restart.
let lastReconcile = Date.now();

function start(p: Promise<unknown>, what: object) {
  const tracked = p
    .then(() => undefined)
    .catch((err: unknown) => log.error({ err, ...what }, "job failed; a decision is claimed again after its lease"))
    .finally(() => {
      inFlight.delete(tracked);
      wake();
    });
  inFlight.add(tracked);
}

async function tick() {
  const free = config.WORKER_CONCURRENCY - inFlight.size;
  const claimed = free > 0 ? await repo.claim(free, config.LEASE_MS) : [];
  for (const d of claimed) start(postDecision(d, posterDeps), { decisionId: d.id });
  const now = Date.now();
  if (now - lastSweep >= 5_000) {
    lastSweep = now;
    for (const { state, n } of await repo.backlog()) metrics.queueBacklog.set({ state }, n);
  }
  if (now - lastReconcile >= config.RECONCILE_INTERVAL_MS) {
    lastReconcile = now;
    start(reconcile(reconcileDeps), { job: "reconcile" });
  }
  return claimed.length;
}

async function loop() {
  while (!stop.signal.aborted) {
    let claimed = 0;
    try {
      claimed = await tick();
    } catch (err) {
      log.error({ err }, "worker tick failed");
    }
    lastLoop = Date.now();
    metrics.workerLastLoop.set(lastLoop / 1000);
    if (claimed > 0 && inFlight.size < config.WORKER_CONCURRENCY) continue;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stop.signal.removeEventListener("abort", done);
        wake = () => {};
        resolve();
      };
      const timer = setTimeout(done, config.POLL_INTERVAL_MS);
      stop.signal.addEventListener("abort", done);
      wake = done;
    });
  }
}

loopDone = loop();
await loopDone;
