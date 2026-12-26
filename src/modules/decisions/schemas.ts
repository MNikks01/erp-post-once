import { z } from "zod";
import { line } from "../../lib/params.js";

const code = z.string().regex(/^[A-Za-z0-9][\w.-]{0,39}$/, "letters, digits, _ . or -, up to 40");
const amount = z.number().int().positive().max(1_000_000_000_000);
const currency = z.string().regex(/^[A-Z]{3}$/, "ISO 4217 code such as USD");
const common = {
  /** The agent's own explanation, kept in the audit trail. */
  reason: line(1000),
  agentRunId: line(100).optional(),
};

export const SubmitBody = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("post_bill"),
    vendor: code,
    invoiceNumber: line(60),
    poNumber: code.nullable().default(null),
    amountMinor: amount,
    currency,
    dueDate: z.iso.date(),
    ...common,
  }),
  z.object({
    kind: z.literal("pay_bill"),
    billId: z.uuid(),
    amountMinor: amount,
    payDate: z.iso.date(),
    ...common,
  }),
]);
export type SubmitBody = z.infer<typeof SubmitBody>;

export const ListQuery = z.object({
  status: z.enum(["pending_approval", "queued", "posting", "posted", "rejected", "failed"]).optional(),
  kind: z.enum(["post_bill", "pay_bill"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

export const UuidParams = z.object({ id: z.uuid() });
export const ReviewBody = z.object({ note: line(500).optional() });
export const RejectBody = z.object({ note: line(500) });

export const VendorParams = z.object({ code });
export const VendorBody = z.object({
  name: line(200),
  currency,
  status: z.enum(["active", "blocked"]).default("active"),
  bankChangedAt: z.iso.datetime().nullable().default(null),
});
export const PoParams = z.object({ number: code });
export const PoBody = z.object({ vendor: code, currency, amountMinor: amount });
