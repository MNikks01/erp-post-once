import express from "express";
import type pg from "pg";
import type { Logger } from "pino";
import type { Config } from "./config.js";
import { bearerAuth, createBaseApp, finish, keyOf, perMinute } from "./lib/http.js";
import { idempotency } from "./lib/idempotency.js";
import { createMetrics, type Metrics } from "./lib/metrics.js";
import { AuditRepository } from "./modules/audit/repository.js";
import { auditRoutes } from "./modules/audit/routes.js";
import { ApiKeyRepository } from "./modules/auth/repository.js";
import { DecisionRepository } from "./modules/decisions/repository.js";
import { decisionRoutes } from "./modules/decisions/routes.js";
import { DecisionService } from "./modules/decisions/service.js";
import { ErpClient } from "./modules/erp/client.js";
import { healthRoutes } from "./modules/health/routes.js";
import { ReconcileRepository } from "./modules/reconcile/repository.js";
import { reconcileRoutes } from "./modules/reconcile/routes.js";

export interface AppDeps {
  config: Config;
  pool: pg.Pool;
  log: Logger;
  metrics?: Metrics;
  /** True once shutdown has begun, so readiness fails while in-flight requests drain. */
  isShuttingDown?: () => boolean;
}

/** Composition root: wires modules together. HTTP lives in routes, logic in services, SQL in repositories. */
export function buildApp({ config, pool, log, metrics = createMetrics(), isShuttingDown = () => false }: AppDeps) {
  const app = createBaseApp({
    logLevel: config.LOG_LEVEL,
    trustProxy: config.TRUST_PROXY,
    corsOrigins: config.CORS_ORIGINS,
    httpDuration: metrics.httpDuration,
  });
  const keys = new ApiKeyRepository(pool);
  const decisions = new DecisionRepository(pool);
  const audit = new AuditRepository(pool);
  const limits = {
    autoApproveLimitMinor: config.AUTO_APPROVE_LIMIT_MINOR,
    poToleranceBps: config.PO_TOLERANCE_BPS,
    bankChangeHoldDays: config.BANK_CHANGE_HOLD_DAYS,
  };

  app.use(healthRoutes({ metrics, isShuttingDown, ping: () => pool.query("SELECT 1") }));
  app.use(perMinute(config.RATE_LIMIT_PER_MINUTE));
  app.use(express.json({ limit: "32kb" }));
  app.use(bearerAuth((k) => keys.findActive(k)));
  app.use(
    decisionRoutes({
      service: new DecisionService(pool, decisions, limits, metrics),
      repo: decisions,
      audit,
      idempotency: idempotency(pool),
      // Per key: one runaway agent loop is stopped here without starving the others behind the same IP.
      submitLimit: perMinute(config.SUBMIT_RATE_LIMIT_PER_MINUTE, (_req, res) => `key:${keyOf(res).id}`),
    }),
  );
  app.use(auditRoutes(audit));
  app.use(
    reconcileRoutes({
      pool,
      repo: new ReconcileRepository(pool),
      erp: new ErpClient(config.ERP_URL, config.ERP_TOKEN, config.ERP_TIMEOUT_MS, metrics),
      metrics,
      log,
    }),
  );
  return finish(app);
}
