import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import type { ApiKey, Role } from "../../lib/http.js";

export const hashKey = (raw: string) => createHash("sha256").update(raw).digest("hex");
export const generateKey = () => `epo_${randomBytes(32).toString("base64url")}`;

/** API keys are stored only as SHA-256 hashes; the raw key is returned once at creation. */
export class ApiKeyRepository {
  constructor(readonly pool: pg.Pool) {}

  async create(org: string, name: string, role: Role) {
    const raw = generateKey();
    await this.pool.query("INSERT INTO api_keys (org, name, role, key_hash) VALUES ($1, $2, $3, $4)", [org, name, role, hashKey(raw)]);
    return raw;
  }

  async findActive(rawKey: string): Promise<ApiKey | undefined> {
    const { rows } = await this.pool.query<ApiKey>("SELECT id, org, name, role FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL", [
      hashKey(rawKey),
    ]);
    return rows[0];
  }
}
