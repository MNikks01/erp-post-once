import pino from "pino";
import { z } from "zod";
import { loadConfig } from "./config.js";
import { migrate } from "./lib/migrate.js";
import { createPool } from "./lib/pool.js";
import { ApiKeyRepository } from "./modules/auth/repository.js";

// Usage: node dist/keys.js <org> <name> <agent|approver|admin>. Prints the key once; only its hash is stored.
const [org, name, role] = z
  .tuple([z.string().regex(/^[\w-]{1,40}$/), z.string().regex(/^[\w.-]{1,60}$/), z.enum(["agent", "approver", "admin"])])
  .parse(process.argv.slice(2));
const config = loadConfig();
const pool = createPool(config, pino({ level: "warn" }), "erp-post-once-keys");
try {
  await migrate(pool);
  console.log(await new ApiKeyRepository(pool).create(org, name, role));
} finally {
  await pool.end();
}
