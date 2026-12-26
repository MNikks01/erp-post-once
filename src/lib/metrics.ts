import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

/** Process, per-route latency, per-dependency health and worker metrics. One registry per process. */
export function createMetrics() {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const httpDuration = new Histogram({
    name: "http_request_duration_seconds",
    help: "HTTP request duration",
    labelNames: ["method", "route", "status_code"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  const dependencyUp = new Gauge({
    name: "dependency_up",
    help: "1 if the last call to the dependency succeeded",
    labelNames: ["dependency"],
    registers: [registry],
  });
  const dependencyLatency = new Histogram({
    name: "dependency_latency_seconds",
    help: "Latency of calls to a dependency",
    labelNames: ["dependency"],
    buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 30],
    registers: [registry],
  });

  /** Times a call to a dependency and records whether it worked. answered: an error that is a proper answer, such as "not found". */
  async function track<T>(dependency: string, fn: () => Promise<T>, answered: (err: unknown) => boolean = () => false): Promise<T> {
    const end = dependencyLatency.startTimer({ dependency });
    try {
      const result = await fn();
      dependencyUp.set({ dependency }, 1);
      return result;
    } catch (err) {
      dependencyUp.set({ dependency }, answered(err) ? 1 : 0);
      throw err;
    } finally {
      end();
    }
  }

  const decisions = new Counter({
    name: "decisions_total",
    help: "Agent decisions received, by kind and the status the rules gave them (queued, pending_approval, rejected)",
    labelNames: ["kind", "status"],
    registers: [registry],
  });
  const erpCalls = new Counter({
    name: "erp_calls_total",
    help: "ERP calls by operation and outcome (created, duplicate, found, not_found, rejected, unknown)",
    labelNames: ["op", "outcome"],
    registers: [registry],
  });
  const posted = new Counter({
    name: "decisions_posted_total",
    help: "Decisions confirmed in the ERP, by how (create, duplicate, lookup, reconcile)",
    labelNames: ["by"],
    registers: [registry],
  });
  const postFailed = new Counter({
    name: "decisions_failed_total",
    help: "Decisions given up on after the last attempt or a permanent ERP rejection",
    registers: [registry],
  });
  const reconcile = new Counter({
    name: "reconcile_findings_total",
    help: "Reconciler findings: repaired (posted in the ERP but not in the ledger) and discrepancies by kind",
    labelNames: ["kind"],
    registers: [registry],
  });
  const reconcileLastRun = new Gauge({
    name: "reconcile_last_run_timestamp_seconds",
    help: "Unix time the reconciler last finished a scan",
    registers: [registry],
  });
  const queueBacklog = new Gauge({
    name: "decision_backlog",
    help: "Decisions by state: queued, posting, pending_approval, failed, open_discrepancies",
    labelNames: ["state"],
    registers: [registry],
  });
  const workerLastLoop = new Gauge({
    name: "worker_last_loop_timestamp_seconds",
    help: "Unix time the worker last completed a poll",
    registers: [registry],
  });

  return {
    registry,
    httpDuration,
    track,
    decisions,
    erpCalls,
    posted,
    postFailed,
    reconcile,
    reconcileLastRun,
    queueBacklog,
    workerLastLoop,
  };
}

export type Metrics = ReturnType<typeof createMetrics>;
