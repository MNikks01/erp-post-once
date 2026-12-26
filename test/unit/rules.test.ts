import { describe, expect, it } from "vitest";
import { checkBill, checkPayment, initialStatus, type Vendor } from "../../src/modules/decisions/rules.js";

const limits = { autoApproveLimitMinor: 5_000_000, poToleranceBps: 200, bankChangeHoldDays: 7 };
const vendor: Vendor = { code: "MAERSK", currency: "USD", status: "active", bankChangedAt: null };
const po = { number: "PO-1", vendorCode: "MAERSK", currency: "USD", amountMinor: 1_000_000, billedMinor: 0 };
const bill = { amountMinor: 1_000_000, currency: "USD", poNumber: "PO-1", vendor, po, lookalikeInvoice: undefined };
const codes = (vs: { code: string }[]) => vs.map((v) => v.code);

describe("checkBill", () => {
  it("passes a clean bill on its PO", () => {
    expect(checkBill(bill, limits)).toEqual([]);
    expect(initialStatus([])).toBe("queued");
  });

  it("allows the PO amount plus tolerance, to the cent", () => {
    // 2% over 1,000,000 is 1,020,000.
    expect(checkBill({ ...bill, amountMinor: 1_020_000 }, limits)).toEqual([]);
    expect(codes(checkBill({ ...bill, amountMinor: 1_020_001 }, limits))).toEqual(["over_po"]);
  });

  it("counts bills already on the PO", () => {
    expect(codes(checkBill({ ...bill, amountMinor: 30_000, po: { ...po, billedMinor: 1_000_000 } }, limits))).toEqual(["over_po"]);
  });

  it("rejects unknown or blocked vendors, wrong currency and foreign POs", () => {
    expect(codes(checkBill({ ...bill, vendor: undefined }, limits))).toContain("vendor_unknown");
    expect(codes(checkBill({ ...bill, vendor: { ...vendor, status: "blocked" } }, limits))).toContain("vendor_blocked");
    expect(codes(checkBill({ ...bill, currency: "EUR" }, limits))).toEqual(["currency_mismatch", "po_currency_mismatch"]);
    expect(codes(checkBill({ ...bill, po: { ...po, vendorCode: "MSC" } }, limits))).toEqual(["po_vendor_mismatch"]);
    expect(codes(checkBill({ ...bill, po: undefined }, limits))).toEqual(["po_unknown"]);
  });

  it("sends no-PO, look-alike and large bills to a person", () => {
    const v = checkBill({ ...bill, poNumber: null, po: undefined, lookalikeInvoice: "INV-7", amountMinor: 6_000_000 }, limits);
    expect(codes(v)).toEqual(["no_po", "possible_duplicate", "over_limit"]);
    expect(initialStatus(v)).toBe("pending_approval");
  });

  it("rejects when any violation is a reject, even alongside review ones", () => {
    expect(initialStatus(checkBill({ ...bill, poNumber: "PO-X", po: undefined, amountMinor: 9_000_000 }, limits))).toBe("rejected");
  });
});

describe("checkPayment", () => {
  const now = new Date("2026-12-26T00:00:00Z");
  const pay = { amountMinor: 400_000, now, vendor, bill: { status: "posted", amountMinor: 1_000_000, currency: "USD" }, paidMinor: 0 };

  it("passes a payment within the open amount", () => expect(checkPayment(pay, limits)).toEqual([]));

  it("rejects overpayment, counting earlier payments", () => {
    expect(codes(checkPayment({ ...pay, paidMinor: 600_001 }, limits))).toEqual(["overpayment"]);
    expect(checkPayment({ ...pay, paidMinor: 600_000 }, limits)).toEqual([]);
  });

  it("holds payments soon after a bank-detail change", () => {
    const changed = (days: number) => ({ ...vendor, bankChangedAt: new Date(now.getTime() - days * 86_400_000) });
    expect(codes(checkPayment({ ...pay, vendor: changed(2) }, limits))).toEqual(["recent_bank_change"]);
    expect(checkPayment({ ...pay, vendor: changed(8) }, limits)).toEqual([]);
  });

  it("refuses to pay a bill that will never be in the ERP", () => {
    expect(codes(checkPayment({ ...pay, bill: { ...pay.bill, status: "rejected" } }, limits))).toEqual(["bill_not_payable"]);
    expect(codes(checkPayment({ ...pay, bill: undefined }, limits))).toEqual(["bill_unknown"]);
  });
});
