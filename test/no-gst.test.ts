import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { subscriptions } from "../src/db/schema/index.ts";
import { runBillingJobs } from "../src/modules/billing/notices.ts";
import { API_PREFIX } from "../src/app.ts";
import { setup, signUp } from "./helpers.ts";

const DAY = 86_400_000;

/** Selling as an individual who is not registered under GST: GST_PERCENT=0 and no SELLER_GSTIN. */
describe("selling without GST registration", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => (t = await setup({ env: { GST_PERCENT: "0", SELLER_NAME: "Asha Rao (trading as Pebblo)", SELLER_STATE: "Tamil Nadu" } })));
  afterAll(() => t.close());

  it("charges no GST and issues a plain invoice that says why", async () => {
    const s = await signUp(t.app);
    await s.c.put("/billing/details", { name: "Ravi Kumar", country: "India", state: "Karnataka" });
    const order = (await s.c.post("/billing/orders", { kind: "credits", packId: "pack-m", currency: "INR" })).body;
    expect(order).toMatchObject({ amount: 2399, gst: 0, total: 2399 });
    await s.c.post(`/billing/orders/${order.id}/confirm`, { method: "upi", upiId: "ravi@okhdfc" });

    const [inv] = (await s.c.get("/billing/invoices")).body;
    expect(inv).toMatchObject({ amount: 2399, tax: 0 });
    const pdf = (await t.app.inject({ method: "GET", url: `${API_PREFIX}/billing/invoices/${inv.id}/pdf`, headers: { cookie: s.c.cookie() } })).rawPayload.toString("latin1");
    for (const text of ["INVOICE", "Asha Rao \\(trading as Pebblo\\)", "Subtotal", "Rs. 2,399.00", "The seller is not registered under GST, so no GST is charged."]) expect(pdf).toContain(`(${text}`);
    for (const text of ["TAX INVOICE", "CGST", "SGST", "IGST", "GSTIN:", "reverse charge"]) expect(pdf).not.toContain(text);

    const receipt = t.mailer.sent.find((m) => m.to === s.email && m.subject.startsWith("Receipt"));
    expect(receipt?.text).toContain("Total paid: ₹2,399");
    expect(receipt?.text).not.toContain("GST");
  });

  it("renewal reminders do not add GST", async () => {
    const s = await signUp(t.app);
    await t.db.update(subscriptions).set({ plan: "pro", paidVia: "gateway", renewsAt: new Date(Date.now() + 2 * DAY) }).where(eq(subscriptions.workspaceId, s.user.workspaceId));
    await runBillingJobs(t.app.ctx);
    const reminder = t.mailer.sent.find((m) => m.to === s.email && m.subject.includes("renews on"));
    expect(reminder?.text).toContain("₹1,499");
    expect(reminder?.text).not.toContain("GST");
  });
});
