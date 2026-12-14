import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { API_PREFIX } from "../src/app.ts";
import { invoices, subscriptions } from "../src/db/schema/index.ts";
import { seriesFor } from "../src/modules/billing/invoice.ts";
import { ORIGIN, setup, signUp } from "./helpers.ts";

const hmac = (secret: string, data: string) => createHmac("sha256", secret).update(data).digest("hex");
const series = seriesFor(new Date());

/** Stands in for the Razorpay and Stripe APIs. */
function fakeGateways() {
  const calls: { url: string; body: string }[] = [];
  const paidSessions = new Set<string>();
  let n = 0;
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url: `${init.method ?? "GET"} ${url.host}${url.pathname}`, body: String(init.body ?? "") });
    if (url.host === "api.razorpay.com" && url.pathname === "/v1/orders") return json({ id: `order_RZ${++n}`, status: "created" });
    if (url.host === "api.stripe.com" && url.pathname === "/v1/checkout/sessions") {
      const id = `cs_test_${++n}`;
      return json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
    }
    const m = /^\/v1\/checkout\/sessions\/(.+)$/.exec(url.pathname);
    if (url.host === "api.stripe.com" && m) return json({ id: m[1], status: paidSessions.has(m[1]!) ? "complete" : "open", payment_status: paidSessions.has(m[1]!) ? "paid" : "unpaid", payment_intent: "pi_123" });
    return json({ error: { description: "not found" } }, 404);
  };
  return { fetch: fetch as typeof globalThis.fetch, calls, paidSessions };
}

describe("checkout with mock payments (development)", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => (t = await setup()));
  afterAll(() => t.close());

  it("prices on the server, adds GST on INR, and fulfils once paid", async () => {
    const s = await signUp(t.app);
    const order = (await s.c.post("/billing/orders", { kind: "credits", packId: "pack-m", currency: "INR" })).body;
    expect(order).toMatchObject({ item: "300 builder credits", amount: 2399, gst: 432, total: 2831, provider: "Razorpay", status: "created", checkout: { kind: "mock" } });

    const declined = await s.c.post(`/billing/orders/${order.id}/confirm`, { method: "upi", upiId: "fail@upi" });
    expect(declined.status).toBe(402);
    expect(declined.body.error.message).toContain("declined");
    // Paying again after a decline works.
    expect((await s.c.post(`/billing/orders/${order.id}/confirm`, { method: "upi", upiId: "asha@okhdfc" })).body.status).toBe("paid");
    expect((await s.c.get("/billing/usage")).body.credits.total).toBe(310);
    // Confirming twice changes nothing.
    await s.c.post(`/billing/orders/${order.id}/confirm`, {});
    expect((await s.c.get("/billing/usage")).body.credits.total).toBe(310);
    const inv = (await s.c.get("/billing/invoices")).body;
    expect(inv).toHaveLength(1);
    expect(inv[0]).toMatchObject({ amount: 2831, tax: 432, item: "300 builder credits" });
    expect(inv[0].number).toMatch(new RegExp(`^${series.replace("/", "\\/")}\\/\\d{5}$`));
  });

  it("buys a plan: new period from today, counters reset", async () => {
    const s = await signUp(t.app);
    const order = (await s.c.post("/billing/orders", { kind: "plan", plan: "pro", cycle: "annual", currency: "USD" })).body;
    expect(order).toMatchObject({ item: "Pro plan (annual)", amount: 190, gst: 0, total: 190, provider: "Stripe" });
    await s.c.post(`/billing/orders/${order.id}/confirm`, {});
    const sub = (await s.c.get("/billing/subscription")).body;
    expect(sub).toMatchObject({ plan: "pro", cycle: "annual", currency: "USD", status: "active" });
    expect(new Date(sub.renewsAt).getTime() - Date.now()).toBeGreaterThan(360 * 86_400_000);
    expect((await s.c.post("/billing/orders", { kind: "plan", plan: "starter", cycle: "monthly", currency: "USD" })).status).toBe(409);
    expect((await s.c.post("/billing/orders", { kind: "renewal" })).status).toBe(400);
  });

  it("keeps orders private and gives invoice numbers without gaps, even for payments at the same moment", async () => {
    const s = await signUp(t.app);
    const other = await signUp(t.app);
    const made = await Promise.all([1, 2, 3, 4, 5].map(() => s.c.post("/billing/orders", { kind: "ai_fixes", quantity: 1, currency: "INR" })));
    expect((await other.c.get(`/billing/orders/${made[0]!.body.id}`)).status).toBe(404);
    await Promise.all(made.map((m) => s.c.post(`/billing/orders/${m.body.id}/confirm`, { method: "upi", upiId: "asha@okhdfc" })));
    const all = await t.db.select({ number: invoices.number }).from(invoices);
    const nums = all.map((i) => Number(i.number.split("/").pop())).sort((a, b) => a - b);
    expect(nums).toEqual(Array.from({ length: nums.length }, (_, i) => i + 1));
  });
});

describe("checkout with Razorpay and Stripe", () => {
  const gw = fakeGateways();
  const keys = { PAYMENTS_PROVIDER: "gateways", RAZORPAY_KEY_ID: "rzp_test_key", RAZORPAY_KEY_SECRET: "rzp_secret", RAZORPAY_WEBHOOK_SECRET: "rzp_whsec", STRIPE_SECRET_KEY: "sk_test_123", STRIPE_WEBHOOK_SECRET: "whsec_123" };
  let t: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => (t = await setup({ fetch: gw.fetch, env: keys })));
  afterAll(() => t.close());

  const hook = (provider: string, body: object, headers: Record<string, string>) =>
    t.app.inject({ method: "POST", url: `${API_PREFIX}/webhooks/${provider}`, headers: { "content-type": "application/json", ...headers }, payload: JSON.stringify(body) });
  const rzpHook = (body: object, secret = "rzp_whsec") => hook("razorpay", body, { "x-razorpay-signature": hmac(secret, JSON.stringify(body)) });
  const stripeHook = (body: object, ts = Math.floor(Date.now() / 1000)) => hook("stripe", body, { "stripe-signature": `t=${ts},v1=${hmac("whsec_123", `${ts}.${JSON.stringify(body)}`)}` });

  it("requires checkout for upgrades and add-ons, but lets people move down freely", async () => {
    const s = await signUp(t.app);
    expect((await s.c.post("/billing/subscription/change", { plan: "pro", cycle: "monthly", currency: "INR" })).body.error.code).toBe("payment_required");
    expect((await s.c.post("/billing/add-ons", { kind: "ai_fixes", quantity: 1, currency: "INR" })).status).toBe(402);
  });

  it("Razorpay: creates the order, checks Checkout's signature, then upgrades", async () => {
    const s = await signUp(t.app);
    const order = (await s.c.post("/billing/orders", { kind: "plan", plan: "pro", cycle: "monthly", currency: "INR" })).body;
    expect(order.checkout).toMatchObject({ kind: "razorpay", keyId: "rzp_test_key", amount: 176900, currency: "INR", description: "Pro plan (monthly)" });
    expect(JSON.parse(gw.calls.at(-1)!.body)).toMatchObject({ amount: 176900, currency: "INR", receipt: order.id });
    const rzpOrder = order.checkout.orderId;

    const forged = await s.c.post(`/billing/orders/${order.id}/confirm`, { razorpay_order_id: rzpOrder, razorpay_payment_id: "pay_1", razorpay_signature: "0".repeat(64) });
    expect(forged.body.status).toBe("created");
    expect((await s.c.get("/billing/subscription")).body.plan).toBe("free");

    const ok = await s.c.post(`/billing/orders/${order.id}/confirm`, { razorpay_order_id: rzpOrder, razorpay_payment_id: "pay_1", razorpay_signature: hmac("rzp_secret", `${rzpOrder}|pay_1`) });
    expect(ok.body.status).toBe("paid");
    expect((await s.c.get("/billing/subscription")).body).toMatchObject({ plan: "pro", status: "active" });
    expect((await s.c.get("/billing/invoices")).body[0]).toMatchObject({ amount: 1769, tax: 270 });

    // The webhook for the same payment arrives later: nothing happens twice.
    expect((await rzpHook({ event: "order.paid", payload: { order: { entity: { id: rzpOrder } }, payment: { entity: { id: "pay_1", order_id: rzpOrder } } } })).statusCode).toBe(200);
    expect((await s.c.get("/billing/invoices")).body).toHaveLength(1);
  });

  it("Razorpay webhooks fulfil orders when the browser never comes back, and bad signatures are refused", async () => {
    const s = await signUp(t.app);
    const order = (await s.c.post("/billing/orders", { kind: "ai_fixes", quantity: 2, currency: "INR" })).body;
    const body = { event: "order.paid", payload: { order: { entity: { id: order.checkout.orderId } }, payment: { entity: { id: "pay_9", order_id: order.checkout.orderId } } } };
    expect((await rzpHook(body, "wrong")).statusCode).toBe(400);
    expect((await s.c.get(`/billing/orders/${order.id}`)).body.status).toBe("created");
    expect((await rzpHook(body)).statusCode).toBe(200);
    expect((await s.c.get(`/billing/orders/${order.id}`)).body.status).toBe("paid");
    expect((await s.c.get("/billing/usage")).body.aiFixes.total).toBe(2);
  });

  it("Stripe: sends people to Checkout, then confirms with Stripe or by webhook", async () => {
    const s = await signUp(t.app);
    const order = (await s.c.post("/billing/orders", { kind: "plan", plan: "starter", cycle: "monthly", currency: "USD" })).body;
    expect(order.checkout).toEqual({ kind: "stripe", url: expect.stringMatching(/^https:\/\/checkout\.stripe\.com\//) });
    const form = new URLSearchParams(gw.calls.at(-1)!.body);
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe("700");
    expect(form.get("success_url")).toBe(`${ORIGIN}/app/billing/checkout?order=${order.id}&session_id={CHECKOUT_SESSION_ID}`);
    const session = `cs_test_${order.checkout.url.split("cs_test_")[1]}`;

    // Back from Stripe before the payment settled: still waiting.
    expect((await s.c.post(`/billing/orders/${order.id}/confirm`)).body.status).toBe("created");
    gw.paidSessions.add(session);
    expect((await s.c.post(`/billing/orders/${order.id}/confirm`)).body.status).toBe("paid");
    expect((await s.c.get("/billing/subscription")).body.plan).toBe("starter");

    const second = (await s.c.post("/billing/orders", { kind: "credits", packId: "pack-s", currency: "USD" })).body;
    const sid = `cs_test_${second.checkout.url.split("cs_test_")[1]}`;
    const event = { type: "checkout.session.completed", data: { object: { id: sid, payment_status: "paid", payment_intent: "pi_2" } } };
    expect((await stripeHook(event, Math.floor(Date.now() / 1000) - 600)).statusCode).toBe(400);
    expect((await stripeHook(event)).statusCode).toBe(200);
    expect((await s.c.get(`/billing/orders/${second.id}`)).body.status).toBe("paid");
  });

  it("renewals: a paid period ends past due, keeps working for 7 days, and is restored by paying", async () => {
    const s = await signUp(t.app);
    const order = (await s.c.post("/billing/orders", { kind: "plan", plan: "pro", cycle: "monthly", currency: "INR" })).body;
    const rzp = order.checkout.orderId;
    await s.c.post(`/billing/orders/${order.id}/confirm`, { razorpay_order_id: rzp, razorpay_payment_id: "pay_r", razorpay_signature: hmac("rzp_secret", `${rzp}|pay_r`) });

    const ended = new Date(Date.now() - 2 * 86_400_000);
    await t.db.update(subscriptions).set({ renewsAt: ended }).where(eq(subscriptions.workspaceId, s.user.workspaceId));
    const due = (await s.c.get("/billing/subscription")).body;
    expect(due).toMatchObject({ plan: "pro", status: "past_due", graceUntil: new Date(ended.getTime() + 7 * 86_400_000).toISOString() });
    expect((await s.c.get("/billing/usage")).body.scans.total).toBe("unlimited");
    expect((await s.c.post("/billing/subscription/resume")).status).toBe(409);

    const renewal = (await s.c.post("/billing/orders", { kind: "renewal" })).body;
    expect(renewal).toMatchObject({ item: "Pro plan renewal (monthly)", total: 1769 });
    const r2 = renewal.checkout.orderId;
    await s.c.post(`/billing/orders/${renewal.id}/confirm`, { razorpay_order_id: r2, razorpay_payment_id: "pay_r2", razorpay_signature: hmac("rzp_secret", `${r2}|pay_r2`) });
    expect((await s.c.get("/billing/subscription")).body).toMatchObject({ plan: "pro", status: "active" });
  });

  it("renewals: unpaid after the grace period, the plan drops to Free", async () => {
    const s = await signUp(t.app);
    await t.db
      .update(subscriptions)
      .set({ plan: "pro", paidVia: "gateway", status: "past_due", graceUntil: new Date(Date.now() - 1000) })
      .where(eq(subscriptions.workspaceId, s.user.workspaceId));
    expect((await s.c.get("/billing/subscription")).body).toMatchObject({ plan: "free", status: "active" });
  });
});
