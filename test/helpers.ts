import type { Server } from "node:http";
import pg from "pg";
import pino from "pino";
import { loadConfig } from "../src/config.js";
import { closeServer } from "../src/lib/lifecycle.js";
import { migrate } from "../src/lib/migrate.js";
import { createPool } from "../src/lib/pool.js";
import { createMockErp, type MockErp } from "../src/mock-erp/app.js";

export const ERP_TOKEN = "test-erp-token-0123456789";
export const ERP_ADMIN = "test-erp-admin-0123456789";
export const silent = pino({ level: "silent" });

export function portOf(server: Server): number {
  const a = server.address();
  if (!a || typeof a === "string") throw new Error("server is not listening on a TCP port");
  return a.port;
}

/** A mock ERP on a free port, in this process, so tests can read its records directly. */
export async function startErp(): Promise<{ erp: MockErp; url: string; close: () => Promise<void> }> {
  const erp = createMockErp({ token: ERP_TOKEN, adminToken: ERP_ADMIN });
  const server = await new Promise<Server>((resolve) => {
    const s = erp.app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return {
    erp,
    url: `http://127.0.0.1:${portOf(server)}`,
    close: () => {
      erp.releaseHanging();
      return closeServer(server);
    },
  };
}

/** Scripts the mock ERP's faults through its admin API, as an operator or the demo would. */
export async function setFaults(url: string, rules: object[]) {
  const res = await fetch(`${url}/_faults`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-erp-admin": ERP_ADMIN },
    body: JSON.stringify({ rules }),
  });
  if (!res.ok) throw new Error(`setFaults: HTTP ${res.status}`);
}

export async function erpAdmin(url: string, path: string, body: object) {
  const res = await fetch(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-erp-admin": ERP_ADMIN },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

/** A fresh database per test file, migrated, dropped at the end. */
export async function freshDatabase(adminUrl: string, label: string) {
  const name = `erpo_${label}_${process.pid}_${Date.now()}`;
  const admin = new pg.Pool({ connectionString: adminUrl, max: 1 });
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const pool = createPool({ DATABASE_URL: url.toString(), DB_POOL_MAX: 20, DB_STATEMENT_TIMEOUT_MS: 10_000 }, silent, "erp-post-once-test");
  await migrate(pool);
  return {
    url: url.toString(),
    pool,
    async drop() {
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}

export const testConfig = (databaseUrl: string, erpUrl: string, extra: Record<string, string> = {}) =>
  loadConfig({ DATABASE_URL: databaseUrl, ERP_URL: erpUrl, ERP_TOKEN, LOG_LEVEL: "silent", ERP_TIMEOUT_MS: "400", ...extra });
