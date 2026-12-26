/**
 * Business rules checked before an agent's decision may reach the ERP. Pure: the caller loads the facts.
 * A `reject` violation stops the decision; a `review` violation parks it until a person approves it.
 */

export type Severity = "reject" | "review";
export interface Violation {
  code: string;
  severity: Severity;
  message: string;
}

export interface Vendor {
  code: string;
  currency: string;
  status: "active" | "blocked";
  bankChangedAt: Date | null;
}
export interface PurchaseOrder {
  number: string;
  vendorCode: string;
  currency: string;
  amountMinor: number;
  /** Sum of live bills already against this PO, not counting the one being checked. */
  billedMinor: number;
}
export interface Limits {
  autoApproveLimitMinor: number;
  poToleranceBps: number;
  bankChangeHoldDays: number;
}

export interface BillFacts {
  amountMinor: number;
  currency: string;
  poNumber: string | null;
  vendor: Vendor | undefined;
  po: PurchaseOrder | undefined;
  /** A live bill from the same vendor for the same amount under another invoice number, if any. */
  lookalikeInvoice: string | undefined;
}

export interface PaymentFacts {
  amountMinor: number;
  now: Date;
  vendor: Vendor | undefined;
  bill: { status: string; amountMinor: number; currency: string } | undefined;
  /** Sum of live payments already against the bill. */
  paidMinor: number;
}

const v = (code: string, severity: Severity, message: string): Violation => ({ code, severity, message });

function vendorChecks(vendor: Vendor | undefined): Violation[] {
  if (!vendor) return [v("vendor_unknown", "reject", "Vendor is not in the vendor master")];
  if (vendor.status === "blocked") return [v("vendor_blocked", "reject", `Vendor ${vendor.code} is blocked`)];
  return [];
}

export function checkBill(f: BillFacts, limits: Limits): Violation[] {
  const out = vendorChecks(f.vendor);
  if (f.vendor && f.currency !== f.vendor.currency)
    out.push(v("currency_mismatch", "reject", `Bill is in ${f.currency}; vendor ${f.vendor.code} bills in ${f.vendor.currency}`));
  if (f.poNumber === null) out.push(v("no_po", "review", "Bill has no purchase order"));
  else if (!f.po) out.push(v("po_unknown", "reject", `PO ${f.poNumber} does not exist`));
  else {
    if (f.vendor && f.po.vendorCode !== f.vendor.code)
      out.push(v("po_vendor_mismatch", "reject", `PO ${f.po.number} belongs to vendor ${f.po.vendorCode}`));
    if (f.po.currency !== f.currency) out.push(v("po_currency_mismatch", "reject", `PO ${f.po.number} is in ${f.po.currency}`));
    // Integer arithmetic: the allowed total is po * (1 + bps/10000), rounded down.
    const allowed = Math.floor((f.po.amountMinor * (10_000 + limits.poToleranceBps)) / 10_000);
    if (f.po.billedMinor + f.amountMinor > allowed)
      out.push(
        v(
          "over_po",
          "reject",
          `Bills on PO ${f.po.number} would total ${f.po.billedMinor + f.amountMinor}, above ${allowed} (PO amount plus ${limits.poToleranceBps / 100}%)`,
        ),
      );
  }
  if (f.lookalikeInvoice)
    out.push(v("possible_duplicate", "review", `Same vendor and amount as invoice ${f.lookalikeInvoice}, which is already billed`));
  if (f.amountMinor > limits.autoApproveLimitMinor)
    out.push(v("over_limit", "review", `Above the auto-approve limit of ${limits.autoApproveLimitMinor}`));
  return out;
}

export function checkPayment(f: PaymentFacts, limits: Limits): Violation[] {
  if (!f.bill) return [v("bill_unknown", "reject", "Bill does not exist")];
  if (f.bill.status === "rejected" || f.bill.status === "failed")
    return [v("bill_not_payable", "reject", `Bill is ${f.bill.status} and will never be in the ERP`)];
  const out = vendorChecks(f.vendor);
  if (f.paidMinor + f.amountMinor > f.bill.amountMinor)
    out.push(v("overpayment", "reject", `Payments would total ${f.paidMinor + f.amountMinor}, above the bill's ${f.bill.amountMinor}`));
  const bank = f.vendor?.bankChangedAt;
  if (bank && f.now.getTime() - bank.getTime() < limits.bankChangeHoldDays * 86_400_000)
    out.push(v("recent_bank_change", "review", `Vendor bank details changed on ${bank.toISOString().slice(0, 10)}`));
  if (f.amountMinor > limits.autoApproveLimitMinor)
    out.push(v("over_limit", "review", `Above the auto-approve limit of ${limits.autoApproveLimitMinor}`));
  return out;
}

/** The status a decision starts in, from its violations. */
export const initialStatus = (violations: Violation[]) =>
  violations.some((x) => x.severity === "reject") ? "rejected" : violations.length ? "pending_approval" : "queued";
