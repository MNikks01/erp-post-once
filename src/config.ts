import { z } from "zod";

const ConfigSchema = z.object({
  DATABASE_URL: z.string().url(),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(3000),
  /** 0 picks a free port (tests run several workers). */
  WORKER_PORT: z.coerce.number().int().min(0).default(9091),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(600),
  /** Decisions one key may submit per minute: a looping agent is stopped here, not in the ERP. */
  SUBMIT_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(120),
  TRUST_PROXY: z.stringbool().default(false),
  /** The ERP's REST API and the token the worker uses for it. */
  ERP_URL: z.url(),
  ERP_TOKEN: z.string().min(16),
  /** A create that has not answered by then has an unknown outcome and is looked up before it is sent again. */
  ERP_TIMEOUT_MS: z.coerce.number().int().min(200).default(10_000),
  /** Bills above this amount (minor units) wait for an approver. */
  AUTO_APPROVE_LIMIT_MINOR: z.coerce.number().int().positive().default(5_000_000),
  /** A bill may exceed what is left on its PO by this many basis points (100 = 1%) before it is rejected. */
  PO_TOLERANCE_BPS: z.coerce.number().int().min(0).max(5_000).default(200),
  /** A payment within this many days of a vendor's bank-detail change waits for an approver. */
  BANK_CHANGE_HOLD_DAYS: z.coerce.number().int().min(0).max(90).default(7),
  /** How long a worker owns a claimed decision. A crashed worker's decisions are claimed again after this; the ERP's unique externalId, not the lease, is what stops a double post. */
  LEASE_MS: z.coerce.number().int().min(500).default(30_000),
  POST_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(8),
  /** First retry waits up to this long; each later one doubles it (full jitter, 60 s cap). */
  RETRY_BASE_MS: z.coerce.number().int().min(10).default(2_000),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(8),
  POLL_INTERVAL_MS: z.coerce.number().int().min(20).default(500),
  RECONCILE_INTERVAL_MS: z.coerce.number().int().min(1000).default(60_000),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  /** Server-side cap per SQL statement; a runaway query fails instead of holding a connection. */
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).default(10_000),
  /** Hard deadline for graceful shutdown before the process exits non-zero. */
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).default(20_000),
  /** Comma-separated browser origins allowed by CORS; unset means no cross-origin access. */
  CORS_ORIGINS: z
    .string()
    .default("")
    .transform((s) =>
      s
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.url())),
  /** Error tracking is off unless a Sentry DSN is set. */
  SENTRY_DSN: z.url().optional(),
  APP_ENV: z.enum(["development", "staging", "production"]).default("development"),
  /** Release identifier for error tracking; CI sets it to the git SHA. */
  GIT_SHA: z.string().max(64).optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

function parse<T extends z.ZodType>(schema: T, env: NodeJS.ProcessEnv): z.infer<T> {
  // Compose passes unset optional variables as "", which must mean "not configured".
  const parsed = schema.safeParse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== "")));
  if (!parsed.success) throw new Error(`Invalid configuration: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => parse(ConfigSchema, env);

/** The stand-in ERP (src/mock-erp), for demos, the Compose stack and tests. */
const MockErpSchema = z.object({
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(4000),
  ERP_TOKEN: z.string().min(16),
  /** Guards the fault-injection and record-editing endpoints. */
  ERP_ADMIN_TOKEN: z.string().min(16),
});
export const loadMockErpConfig = (env: NodeJS.ProcessEnv = process.env) => parse(MockErpSchema, env);
