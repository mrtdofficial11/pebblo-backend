import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { amountInWords, gstSplit } from "../src/modules/billing/invoice-pdf.ts";
import { pdfSafe, wrap } from "../src/lib/pdf.ts";
import { API_PREFIX } from "../src/app.ts";
import { setup, signUp } from "./helpers.ts";

describe("invoice building blocks", () => {
  it("writes amounts in words, Indian style for rupees", () => {
    expect(amountInWords(1769, "INR")).toBe("Rupees One Thousand Seven Hundred Sixty-Nine Only");
    expect(amountInWords(17688, "INR")).toBe("Rupees Seventeen Thousand Six Hundred Eighty-Eight Only");
    expect(amountInWords(12_34_56_789, "INR")).toBe("Rupees Twelve Crore Thirty-Four Lakh Fifty-Six Thousand Seven Hundred Eighty-Nine Only");
    expect(amountInWords(190, "USD")).toBe("US Dollars One Hundred Ninety Only");
    expect(amountInWords(1_001_000, "USD")).toBe("US Dollars One Million One Thousand Only");
  });

  it("splits GST by place of supply", () => {
    const env = { SELLER_GSTIN: "29ABCDE1234F1Z5", SELLER_STATE: undefined };
    expect(gstSplit(env, { state: "Karnataka" })).toEqual({ kind: "cgst_sgst", placeOfSupply: "29" });
    expect(gstSplit(env, { state: "Maharashtra" })).toEqual({ kind: "igst", placeOfSupply: "27" });
    // The buyer's GSTIN wins over the address.
    expect(gstSplit(env, { state: "Karnataka", gstin: "27AAAPR1234C1Z9" }).kind).toBe("igst");
    // No address on record: the seller's location, so CGST + SGST.
    expect(gstSplit(env, null)).toEqual({ kind: "cgst_sgst", placeOfSupply: "29" });
    expect(gstSplit({ SELLER_GSTIN: undefined, SELLER_STATE: "Delhi" }, { state: "Delhi" }).kind).toBe("cgst_sgst");
    expect(gstSplit({ SELLER_GSTIN: undefined, SELLER_STATE: undefined }, { state: "Delhi" }).kind).toBe("gst");
  });

  it("keeps text inside the built-in fonts", () => {
    expect(pdfSafe("₹1,769 — café")).toBe("Rs. 1,769 — café");
    expect(pdfSafe("आशा")).toBe("???");
    expect(wrap("one two three four five six", 40, 10).length).toBeGreaterThan(1);
  });
});

describe("invoice PDFs", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => (t = await setup({ env: { SELLER_GSTIN: "29ABCDE1234F1Z5", SELLER_NAME: "Pebblo Technologies Pvt Ltd", SELLER_ADDRESS: "12 MG Road | Bengaluru 560001" } })));
  afterAll(() => t.close());

  const details = { name: "Asha Rao", address: "22 Church Street", city: "Bengaluru", postalCode: "560001", state: "Karnataka", country: "India" };

  it("checks the state and that a GSTIN belongs to it", async () => {
    const s = await signUp(t.app);
    expect((await s.c.put("/billing/details", { ...details, state: "Atlantis" })).status).toBe(400);
    expect((await s.c.put("/billing/details", { ...details, gstin: "27AAAPR1234C1Z9" })).status).toBe(400);
    expect((await s.c.put("/billing/details", details)).body.state).toBe("Karnataka");
    // Outside India there is no state.
    expect((await s.c.put("/billing/details", { ...details, country: "Singapore" })).body.state).toBeUndefined();
  });

  it("downloads a tax invoice with CGST and SGST, and attaches it to the receipt", async () => {
    const s = await signUp(t.app);
    await s.c.put("/billing/details", details);
    const order = (await s.c.post("/billing/orders", { kind: "credits", packId: "pack-m", currency: "INR" })).body;
    await s.c.post(`/billing/orders/${order.id}/confirm`, { method: "upi", upiId: "asha@okhdfc" });
    const [inv] = (await s.c.get("/billing/invoices")).body;

    const res = await t.app.inject({ method: "GET", url: `${API_PREFIX}/billing/invoices/${inv.id}/pdf`, headers: { cookie: s.c.cookie() } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["content-disposition"]).toBe(`attachment; filename="${inv.number.replaceAll("/", "-")}.pdf"`);
    const pdf = res.rawPayload.toString("latin1");
    expect(pdf.startsWith("%PDF-1.4")).toBe(true);
    expect(pdf.trimEnd().endsWith("%%EOF")).toBe(true);
    for (const text of ["TAX INVOICE", inv.number, "Pebblo Technologies Pvt Ltd", "GSTIN: 29ABCDE1234F1Z5", "State: Karnataka \\(29\\)", "CGST @ 9%", "SGST @ 9%", "Rs. 216.00", "Rs. 2,831.00", "300 builder credits", "Amount in words: Rupees Two Thousand Eight Hundred Thirty-One Only"]) {
      expect(pdf).toContain(`(${text}`);
    }
    // The xref offsets point at the objects.
    const xref = Number(/startxref\n(\d+)/.exec(pdf)![1]);
    expect(pdf.slice(xref, xref + 4)).toBe("xref");
    const first = Number(/\n0000000000 65535 f \n(\d{10})/.exec(pdf)![1]);
    expect(pdf.slice(first, first + 7)).toBe("1 0 obj");

    const receipt = t.mailer.sent.find((m) => m.to === s.email && m.subject.startsWith("Receipt"));
    expect(receipt?.attachments?.[0]).toMatchObject({ filename: `${inv.number.replaceAll("/", "-")}.pdf`, contentType: "application/pdf" });
    expect(receipt!.attachments![0]!.content.subarray(0, 8).toString()).toBe("%PDF-1.4");

    const other = await signUp(t.app);
    expect((await t.app.inject({ method: "GET", url: `${API_PREFIX}/billing/invoices/${inv.id}/pdf`, headers: { cookie: other.c.cookie() } })).statusCode).toBe(404);
  });
});
