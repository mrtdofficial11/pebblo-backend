import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { API_PREFIX } from "../src/app.ts";
import { invoices, orders, subscriptions } from "../src/db/schema/index.ts";
import { runBillingJobs } from "../src/modules/billing/notices.ts";
import { setup, signUp } from "./helpers.ts";

const DAY = 86_400_000;
const hmac = (secret: string, data: string) => createHmac("sha256", secret).update(data).digest("hex");

type T = Awaited<ReturnType<typeof setup>>;
const setSub = (t: T, ws: string, values: Partial<typeof subscriptions.$inferInsert>) => t.db.update(subscriptions).set(values).where(eq(subscriptions.workspaceId, ws));
const subOf = async (t: T, ws: string) => (await t.db.select().from(subscriptions).where(eq(subscriptions.workspaceId, ws)))[0]!;
const autoOrders = (t: T, ws: string) => t.db.select().from(orders).where(and(eq(orders.workspaceId, ws), eq(orders.auto, true)));
const mailsTo = (t: T, email: string, word: string) => t.mailer.sent.filter((m) => m.to === email && m.subject.includes(word));

/** Buys Pro monthly in INR with mock payments, so the plan is a paid one. */
async function onPro(t: T, s: Awaited<ReturnType<typeof signUp>>, cycle = "monthly") {
  const order = (await s.c.post("/billing/orders", { kind: "plan", plan: "pro", cycle, currency: "INR" })).body;
  await s.c.post(`/billing/orders/${order.id}/confirm`, { method: "upi", upiId: "asha@okhdfc" });
}

describe("automatic renewal with mock payments", () => {
  let t: T;
  beforeAll(async () => (t = await setup()));
  afterAll(() => t.close());

  it("saves a method, charges the renewal ahead of the date, and rolls on as active", async () => {
    const s = await signUp(t.app);
    const ws = s.user.workspaceId;
    expect((await s.c.post("/billing/autopay", { kind: "card" })).status).toBe(409); // Free plan
    await onPro(t, s);

    const started = await s.c.post("/billing/autopay", { kind: "card" });
    expect(started.status).toBe(201);
    expect(started.body.checkout).toEqual({ kind: "mock" });
    const saved = (await s.c.post(`/billing/autopay/${started.body.id}/confirm`, {})).body;
    expect(saved).toMatchObject({ kind: "card", label: "Test card •••• 4242", status: "active" });
    const view = (await s.c.get("/billing/autopay")).body;
    expect(view.method.status).toBe("active");
    expect(view.nextCharge).toMatchObject({ amount: 1769, currency: "INR" });

    // Not due yet: nothing is charged.
    await runBillingJobs(t.app.ctx);
    expect(await autoOrders(t, ws)).toHaveLength(0);

    const renewsAt = new Date(Date.now() + 10 * 60_000);
    await setSub(t, ws, { renewsAt });
    await runBillingJobs(t.app.ctx);
    await runBillingJobs(t.app.ctx);
    const charged = await autoOrders(t, ws);
    expect(charged).toHaveLength(1);
    expect(charged[0]).toMatchObject({ status: "paid", total: 1769, item: "Pro plan renewal (monthly, automatic)" });
    expect((await subOf(t, ws)).renewalPaidFor?.getTime()).toBe(renewsAt.getTime());
    expect((await s.c.get("/billing/subscription")).body.renewalPaid).toBe(true);
    expect(mailsTo(t, s.email, "Pro plan renewal")).toHaveLength(1); // the receipt
    // The paid period is not thrown away by a downgrade or a cancellation.
    expect((await s.c.post("/billing/subscription/cancel", { reason: "Too expensive" })).status).toBe(409);
    expect((await s.c.post("/billing/subscription/change", { plan: "starter", cycle: "monthly", currency: "INR" })).status).toBe(409);

    // The date passes: a new period, still active, nothing due.
    await setSub(t, ws, { renewsAt: new Date(Date.now() - 60_000), renewalPaidFor: new Date(Date.now() - 60_000) });
    const sub = (await s.c.get("/billing/subscription")).body;
    expect(sub).toMatchObject({ plan: "pro", status: "active" });
    expect(sub.renewalPaid).toBeUndefined();
    expect(new Date(sub.renewsAt).getTime()).toBeGreaterThan(Date.now() + 25 * DAY);
    expect(mailsTo(t, s.email, "Action needed")).toHaveLength(0);
    expect(await t.db.select().from(invoices).where(eq(invoices.workspaceId, ws))).toHaveLength(2);
  });

  it("a declined charge: one email, a retry a day later, and the renewal can be paid by hand", async () => {
    const s = await signUp(t.app);
    const ws = s.user.workspaceId;
    await onPro(t, s);
    const { id } = (await s.c.post("/billing/autopay", { kind: "upi" })).body;
    expect((await s.c.post(`/billing/autopay/${id}/confirm`, { upiId: "decline@upi" })).body.label).toBe("UPI AutoPay (decline@upi)");

    const renewsAt = new Date(Date.now() + 5 * 60_000);
    await setSub(t, ws, { renewsAt });
    await runBillingJobs(t.app.ctx);
    await runBillingJobs(t.app.ctx);
    expect((await autoOrders(t, ws)).map((o) => o.status)).toEqual(["failed"]);
    const failed = mailsTo(t, s.email, "could not renew");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.text).toContain("declined");
    expect((await s.c.get("/billing/autopay")).body.lastCharge).toMatchObject({ status: "failed", reason: "The bank declined the automatic payment." });

    // The date passes unpaid: past due, but no second "action needed" email on top of the failure one.
    await runBillingJobs(t.app.ctx, new Date(renewsAt.getTime() + 60_000));
    expect((await subOf(t, ws)).status).toBe("past_due");
    expect(mailsTo(t, s.email, "Action needed")).toHaveLength(0);
    // Tried again a day later; still declined; still one email.
    await runBillingJobs(t.app.ctx, new Date(Date.now() + DAY + 60_000));
    expect(await autoOrders(t, ws)).toHaveLength(2);
    expect(mailsTo(t, s.email, "could not renew")).toHaveLength(1);

    const manual = (await s.c.post("/billing/orders", { kind: "renewal" })).body;
    await s.c.post(`/billing/orders/${manual.id}/confirm`, { method: "upi", upiId: "asha@okhdfc" });
    expect((await subOf(t, ws)).status).toBe("active");
    // Paid: no more tries for that renewal.
    await runBillingJobs(t.app.ctx, new Date(Date.now() + 2 * DAY + 60_000));
    expect(await autoOrders(t, ws)).toHaveLength(2);
  });

  it("refuses renewals above ₹15,000, and turning it off stops the charges", async () => {
    const s = await signUp(t.app);
    await onPro(t, s, "annual"); // ₹14,990 + GST
    const over = await s.c.post("/billing/autopay", { kind: "card" });
    expect(over.status).toBe(409);
    expect(over.body.error.message).toContain("15,000");

    const other = await signUp(t.app);
    await onPro(t, other);
    const { id } = (await other.c.post("/billing/autopay", { kind: "card" })).body;
    await other.c.post(`/billing/autopay/${id}/confirm`, {});
    expect((await other.c.del("/billing/autopay")).body).toEqual({ removed: 1 });
    expect((await other.c.get("/billing/autopay")).body.method).toBeNull();
    await setSub(t, other.user.workspaceId, { renewsAt: new Date(Date.now() + 60_000) });
    await runBillingJobs(t.app.ctx);
    expect(await autoOrders(t, other.user.workspaceId)).toHaveLength(0);
    // Another workspace cannot confirm or see it.
    expect((await s.c.post(`/billing/autopay/${id}/confirm`, {})).status).toBe(404);
  });
});

/** Stands in for Razorpay's customers, orders, payments, tokens and recurring APIs, and Stripe's. */
function fakeGateways() {
  const calls: { url: string; body: string }[] = [];
  const state = { token: "initiated", piFails: false };
  let n = 0;
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push({ url: `${method} ${url.host}${url.pathname}`, body: String(init.body ?? "") });
    const p = url.pathname;
    if (url.host === "api.razorpay.com") {
      if (p === "/v1/customers") return json({ id: "cust_1" });
      if (p === "/v1/orders") return json({ id: `order_RZ${++n}` });
      if (p.startsWith("/v1/payments/") && method === "GET") {
        const orderId = /^pay_for_(.+)$/.exec(p.split("/")[3]!)?.[1];
        return json({ id: p.split("/")[3], order_id: orderId, status: "captured", token_id: "token_1", customer_id: "cust_1", email: "asha@example.com", contact: "+919999999999", method: "upi", vpa: "asha@okhdfc" });
      }
      if (p === "/v1/customers/cust_1/tokens/token_1" && method === "GET") return json({ id: "token_1", recurring_details: { status: state.token } });
      if (p === "/v1/payments/create/recurring") return json({ razorpay_payment_id: "pay_rec_1" });
      if (p === "/v1/customers/cust_1/tokens/token_1/cancel") return json({ status: "cancellation_initiated" });
    }
    if (url.host === "api.stripe.com") {
      if (p === "/v1/customers") return json({ id: "cus_1" });
      if (p === "/v1/checkout/sessions") return json({ id: `cs_setup_${++n}`, url: "https://checkout.stripe.com/c/setup" });
      if (p.startsWith("/v1/checkout/sessions/"))
        return json({ id: p.split("/")[4], status: "complete", customer: "cus_1", setup_intent: { status: "succeeded", payment_method: { id: "pm_1", card: { brand: "visa", last4: "4242" } } } });
      if (p === "/v1/payment_intents")
        return state.piFails
          ? json({ error: { code: "authentication_required", message: "Authentication required.", payment_intent: { id: "pi_auth_1" } } }, 402)
          : json({ id: `pi_${++n}`, status: "succeeded" });
      if (p === "/v1/payment_methods/pm_1/detach") return json({ id: "pm_1" });
    }
    return json({ error: { description: "not found" } }, 404);
  };
  return { fetch: fetch as typeof globalThis.fetch, calls, state };
}

describe("automatic renewal with Razorpay and Stripe", () => {
  const gw = fakeGateways();
  const keys = { PAYMENTS_PROVIDER: "gateways", RAZORPAY_KEY_ID: "rzp_test_key", RAZORPAY_KEY_SECRET: "rzp_secret", RAZORPAY_WEBHOOK_SECRET: "rzp_whsec", STRIPE_SECRET_KEY: "sk_test_123", STRIPE_WEBHOOK_SECRET: "whsec_123" };
  let t: T;
  beforeAll(async () => (t = await setup({ fetch: gw.fetch, env: keys })));
  afterAll(() => t.close());

  const hook = (provider: string, body: object, headers: Record<string, string>) =>
    t.app.inject({ method: "POST", url: `${API_PREFIX}/webhooks/${provider}`, headers: { "content-type": "application/json", ...headers }, payload: JSON.stringify(body) });
  const rzpHook = (body: object) => hook("razorpay", body, { "x-razorpay-signature": hmac("rzp_whsec", JSON.stringify(body)) });
  const stripeHook = (body: object, ts = Math.floor(Date.now() / 1000)) => hook("stripe", body, { "stripe-signature": `t=${ts},v1=${hmac("whsec_123", `${ts}.${JSON.stringify(body)}`)}` });
  const paidPlan = (ws: string, currency: "INR" | "USD") => setSub(t, ws, { plan: "pro", cycle: "monthly", currency, paidVia: "gateway", renewsAt: new Date(Date.now() + 20 * DAY) });

  it("Razorpay: a UPI AutoPay mandate, confirmed by webhook, then a recurring charge settled by webhook", async () => {
    const s = await signUp(t.app);
    const ws = s.user.workspaceId;
    await paidPlan(ws, "INR");
    const started = (await s.c.post("/billing/autopay", { kind: "upi" })).body;
    expect(started.checkout).toMatchObject({ kind: "razorpay", amount: 100, customerId: "cust_1", recurring: true });
    const mandateOrder = JSON.parse(gw.calls.filter((c) => c.url === "POST api.razorpay.com/v1/orders").at(-1)!.body);
    expect(mandateOrder).toMatchObject({ amount: 100, method: "upi", customer_id: "cust_1", token: { max_amount: 1_500_000, frequency: "as_presented" } });

    const setupOrder = started.checkout.orderId;
    const forged = await s.c.post(`/billing/autopay/${started.id}/confirm`, { razorpay_payment_id: `pay_for_${setupOrder}`, razorpay_signature: "0".repeat(64) });
    expect(forged.body.status).toBe("pending"); // not checked: still waiting
    expect(gw.calls.some((c) => c.url.includes("/v1/payments/pay_for_"))).toBe(false);

    const ok = await s.c.post(`/billing/autopay/${started.id}/confirm`, { razorpay_payment_id: `pay_for_${setupOrder}`, razorpay_signature: hmac("rzp_secret", `${setupOrder}|pay_for_${setupOrder}`) });
    expect(ok.body).toMatchObject({ status: "pending", label: "UPI AutoPay (asha@okhdfc)" });
    expect((await rzpHook({ event: "token.confirmed", payload: { token: { entity: { id: "token_1", recurring_details: { status: "confirmed" } } } } })).statusCode).toBe(200);
    expect((await s.c.get("/billing/autopay")).body.method.status).toBe("active");

    // Two days before the date, the charge starts; Razorpay settles it later.
    await setSub(t, ws, { renewsAt: new Date(Date.now() + DAY) });
    await runBillingJobs(t.app.ctx);
    const rec = JSON.parse(gw.calls.find((c) => c.url === "POST api.razorpay.com/v1/payments/create/recurring")!.body);
    expect(rec).toMatchObject({ amount: 176900, customer_id: "cust_1", token: "token_1", recurring: true, method: "upi", email: "asha@example.com", contact: "+919999999999" });
    const [pending] = await autoOrders(t, ws);
    expect(pending!.status).toBe("created");
    // While it is with the bank, no second charge.
    await runBillingJobs(t.app.ctx);
    expect(await autoOrders(t, ws)).toHaveLength(1);

    await rzpHook({ event: "payment.captured", payload: { payment: { entity: { id: "pay_rec_1", order_id: pending!.providerOrderId } } } });
    expect((await autoOrders(t, ws))[0]!.status).toBe("paid");
    expect((await s.c.get("/billing/subscription")).body.renewalPaid).toBe(true);

    // Turning it off cancels the mandate at Razorpay.
    await s.c.del("/billing/autopay");
    expect(gw.calls.some((c) => c.url === "PUT api.razorpay.com/v1/customers/cust_1/tokens/token_1/cancel")).toBe(true);
  });

  it("Stripe: a card saved on Stripe's page, and a charge the bank wants approved fails with an email", async () => {
    const s = await signUp(t.app);
    const ws = s.user.workspaceId;
    await paidPlan(ws, "USD");
    expect((await s.c.post("/billing/autopay", { kind: "upi" })).status).toBe(400);
    const started = (await s.c.post("/billing/autopay", { kind: "card" })).body;
    expect(started.checkout).toEqual({ kind: "stripe", url: "https://checkout.stripe.com/c/setup" });
    const session = gw.calls.filter((c) => c.url === "POST api.stripe.com/v1/checkout/sessions").at(-1)!.body;
    expect(new URLSearchParams(session).get("mode")).toBe("setup");

    // The browser never came back; the webhook finishes it.
    const sessionId = (await t.app.ctx.db.query.paymentMethods.findFirst({ where: (m, { eq }) => eq(m.id, started.id) }))!.setupId!;
    await stripeHook({ type: "checkout.session.completed", data: { object: { id: sessionId, mode: "setup" } } });
    expect((await s.c.get("/billing/autopay")).body.method).toMatchObject({ status: "active", label: "Visa •••• 4242", provider: "Stripe" });

    gw.state.piFails = true;
    await setSub(t, ws, { renewsAt: new Date(Date.now() + 60_000) });
    await runBillingJobs(t.app.ctx);
    const pi = new URLSearchParams(gw.calls.find((c) => c.url === "POST api.stripe.com/v1/payment_intents")!.body);
    expect(Object.fromEntries(pi)).toMatchObject({ amount: "1900", currency: "usd", customer: "cus_1", payment_method: "pm_1", off_session: "true", confirm: "true" });
    expect((await autoOrders(t, ws))[0]).toMatchObject({ status: "failed", failureReason: "Your bank asked you to approve this payment. Pay the renewal from Billing." });
    expect(mailsTo(t, s.email, "could not renew")).toHaveLength(1);

    // Next day the card works.
    gw.state.piFails = false;
    await runBillingJobs(t.app.ctx, new Date(Date.now() + DAY + 120_000));
    expect((await autoOrders(t, ws)).map((o) => o.status).sort()).toEqual(["failed", "paid"]);
    expect((await subOf(t, ws)).status).toBe("active");
  });
});
