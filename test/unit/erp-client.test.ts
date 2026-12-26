import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ErpClient, ErpUnavailable } from "../../src/modules/erp/client.js";
import { ERP_TOKEN, setFaults, startErp } from "../helpers.js";

// No database: the ERP client against the mock ERP, one fault at a time.
describe("ErpClient against the mock ERP", () => {
  let erp: Awaited<ReturnType<typeof startErp>>;
  let client: ErpClient;
  let n = 0;
  const bill = () => ({
    externalId: `epo-unit-${++n}`,
    vendor: "MAERSK",
    invoiceNumber: `INV-${n}`,
    poNumber: null,
    amountMinor: 1000,
    currency: "USD",
    dueDate: "2027-01-31",
  });

  beforeAll(async () => {
    erp = await startErp();
    client = new ErpClient(erp.url, ERP_TOKEN, 300);
  });
  afterAll(() => erp.close());
  beforeEach(() => setFaults(erp.url, []));

  it("creates, then refuses the same externalId and names the existing record", async () => {
    const b = bill();
    const first = await client.createBill(b);
    expect(first.kind).toBe("created");
    const again = await client.createBill(b);
    expect(again).toEqual({ kind: "duplicate", existingId: first.kind === "created" ? first.doc.id : "" });
    expect((await client.find("bill", b.externalId))?.id).toBe(again.kind === "duplicate" && again.existingId);
    expect(await client.find("bill", "epo-unit-missing")).toBeNull();
  });

  it.each([
    ["commit_then_hang", /TimeoutError/],
    ["commit_then_reset", /fetch failed|socket|other side closed/i],
    ["commit_then_503", /HTTP 503/],
  ])("reports %s as unknown, and the record is there", async (mode, error) => {
    await setFaults(erp.url, [{ op: "create_bill", mode, times: 1, delayMs: 0 }]);
    const b = bill();
    const out = await client.createBill(b);
    expect(out.kind).toBe("unknown");
    expect(out.kind === "unknown" && out.error).toMatch(error);
    expect(await client.find("bill", b.externalId)).not.toBeNull();
  });

  it("reports a refusal before commit as unknown too, and nothing is there", async () => {
    await setFaults(erp.url, [{ op: "create_bill", mode: "reject_503", times: 1 }]);
    const b = bill();
    expect((await client.createBill(b)).kind).toBe("unknown");
    expect(await client.find("bill", b.externalId)).toBeNull();
  });

  it("reports a validation refusal as rejected, which is never retried", async () => {
    const out = await client.createPayment({ externalId: "epo-unit-pay", billId: "VB-none", amountMinor: 1, payDate: "2027-01-01" });
    expect(out).toMatchObject({ kind: "rejected", status: 422 });
  });

  it("throws ErpUnavailable when a lookup fails or the ERP is not there", async () => {
    await setFaults(erp.url, [{ op: "find", mode: "reject_503", times: 1 }]);
    await expect(client.find("bill", "x")).rejects.toBeInstanceOf(ErpUnavailable);
    await expect(new ErpClient("http://127.0.0.1:9", ERP_TOKEN, 300).find("bill", "x")).rejects.toBeInstanceOf(ErpUnavailable);
    expect((await new ErpClient("http://127.0.0.1:9", ERP_TOKEN, 300).createBill(bill())).kind).toBe("unknown");
  });

  it("is refused with a wrong token", async () => {
    expect(await new ErpClient(erp.url, "wrong-token-0123456789", 300).createBill(bill())).toMatchObject({ kind: "rejected", status: 401 });
  });
});
