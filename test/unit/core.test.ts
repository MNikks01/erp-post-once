import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { backoffMs } from "../../src/lib/retry.js";
import { type AuditEvent, canonical, eventHash, GENESIS, verifyChain } from "../../src/modules/audit/chain.js";

function chain(org: string, n: number): AuditEvent[] {
  const out: AuditEvent[] = [];
  let prev = GENESIS;
  for (let seq = 1; seq <= n; seq++) {
    const e = {
      seq,
      type: "decision.posted",
      actor: "worker",
      decisionId: null,
      data: { n: seq },
      createdAt: new Date(seq * 1000).toISOString(),
    };
    const hash = eventHash(org, prev, e);
    out.push({ ...e, prevHash: prev, hash });
    prev = hash;
  }
  return out;
}
const headOf = (es: AuditEvent[]) => ({ lastSeq: es.length, lastHash: es.at(-1)?.hash ?? GENESIS });

describe("audit chain", () => {
  it("verifies an intact log", async () => {
    const es = chain("acme", 5);
    expect(await verifyChain("acme", es, headOf(es))).toMatchObject({ valid: true, events: 5 });
  });

  it("catches an edited, removed or truncated event, and a log moved to another org", async () => {
    const es = chain("acme", 5);
    const head = headOf(es);
    const edited = es.map((e) => (e.seq === 3 ? { ...e, data: { n: 99 } } : e));
    expect(await verifyChain("acme", edited, head)).toMatchObject({ valid: false, brokenAtSeq: 3 });
    expect(
      await verifyChain(
        "acme",
        es.filter((e) => e.seq !== 2),
        head,
      ),
    ).toMatchObject({ valid: false, brokenAtSeq: 3 });
    expect(await verifyChain("acme", es.slice(0, 4), head)).toMatchObject({
      valid: false,
      reason: "events are missing from the end of the log",
    });
    expect(await verifyChain("globex", es, head)).toMatchObject({ valid: false, brokenAtSeq: 1 });
  });

  it("hashes keys in a stable order", () => expect(canonical({ b: 1, a: [{ d: 2, c: null }] })).toBe('{"a":[{"c":null,"d":2}],"b":1}'));
});

describe("config", () => {
  const base = { DATABASE_URL: "postgres://u:p@localhost:5432/db", ERP_URL: "http://erp:4000", ERP_TOKEN: "0123456789abcdef" };

  it("applies safe defaults", () =>
    expect(loadConfig(base)).toMatchObject({ PORT: 3000, ERP_TIMEOUT_MS: 10_000, LEASE_MS: 30_000, CORS_ORIGINS: [], TRUST_PROXY: false }));

  it("treats empty strings as unset and fails fast on bad values", () => {
    expect(loadConfig({ ...base, SENTRY_DSN: "", CORS_ORIGINS: "" }).SENTRY_DSN).toBeUndefined();
    expect(() => loadConfig({ ...base, ERP_TOKEN: "short" })).toThrow(/ERP_TOKEN/);
    expect(() => loadConfig({ ...base, CORS_ORIGINS: "not a url" })).toThrow(/CORS_ORIGINS/);
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });
});

describe("backoffMs", () => {
  it("doubles from the base with full jitter and caps at 60 s", () => {
    expect(backoffMs(1, () => 1, 100)).toBe(100);
    expect(backoffMs(4, () => 1, 100)).toBe(800);
    expect(backoffMs(30, () => 1)).toBe(60_000);
    expect(backoffMs(3, () => 0)).toBe(0);
  });
});
