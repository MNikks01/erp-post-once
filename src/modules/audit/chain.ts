import { createHash } from "node:crypto";

/** prev_hash of an org's first event. */
export const GENESIS = "0".repeat(64);

export interface AuditEvent {
  seq: number;
  type: string;
  actor: string;
  decisionId: string | null;
  data: Record<string, unknown>;
  createdAt: string;
  prevHash: string;
  hash: string;
}

/** JSON with sorted keys, so the same event always hashes the same way. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object")
    return `{${Object.entries(v)
      .filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, value]) => `${JSON.stringify(k)}:${canonical(value)}`)
      .join(",")}}`;
  return JSON.stringify(v ?? null);
}

/** The org is hashed in, so an event cannot be moved to another org's log. */
export const eventHash = (org: string, prevHash: string, e: Omit<AuditEvent, "prevHash" | "hash">) =>
  createHash("sha256")
    .update(
      `${prevHash}\n${canonical({ org, seq: e.seq, type: e.type, actor: e.actor, decisionId: e.decisionId, data: e.data, createdAt: e.createdAt })}`,
    )
    .digest("hex");

export type ChainResult =
  { valid: true; events: number; headHash: string } | { valid: false; events: number; brokenAtSeq: number; reason: string };

/**
 * Recomputes the chain in order: catches edited, deleted, reordered or inserted events. `head` is the stored chain
 * head; comparing against it also catches events cut off the end.
 */
export async function verifyChain(
  org: string,
  events: AsyncIterable<AuditEvent> | Iterable<AuditEvent>,
  head: { lastSeq: number; lastHash: string },
): Promise<ChainResult> {
  let prev = GENESIS;
  let n = 0;
  for await (const e of events) {
    n++;
    const broken = (reason: string): ChainResult => ({ valid: false, events: n, brokenAtSeq: e.seq, reason });
    if (e.seq !== n) return broken(`expected event ${n}`);
    if (e.prevHash !== prev) return broken("does not follow from the event before it");
    if (eventHash(org, prev, e) !== e.hash) return broken("contents do not match the hash");
    prev = e.hash;
    // Events appended while this runs are not part of the head being checked.
    if (n === head.lastSeq) break;
  }
  if (n !== head.lastSeq || prev !== head.lastHash)
    return { valid: false, events: n, brokenAtSeq: n + 1, reason: "events are missing from the end of the log" };
  return { valid: true, events: n, headHash: prev };
}
