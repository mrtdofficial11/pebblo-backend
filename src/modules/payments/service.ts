import { and, count, eq, inArray } from "drizzle-orm";
import { memberships, orders, subscriptions, usage, users, type OrderPurchase } from "../../db/schema/index.ts";
import { creditPacks, extraAiFix, planPrice, plans, type Currency } from "../../config/plans.ts";
import { AppError, badRequest, conflict, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { AppContext } from "../../plugins/context.ts";
import { writeInvoice } from "../billing/invoice.ts";
import { dispatchNotices, dispatchSoon } from "../email/dispatch.ts";
import { enqueue } from "../email/outbox.ts";
import { addMonths } from "../billing/period.ts";
import { getSubscription, lockedByPaidRenewal, needsPayment } from "../billing/service.ts";
import { GatewayError, type CheckoutPayload, type Gateway } from "./gateways/types.ts";
import { autoChargePending, methodEvent, notifyFailed, setupEvent } from "./autopay.ts";

type OrderRow = typeof orders.$inferSelect;

export type PurchaseInput =
  | { kind: "plan"; plan: "starter" | "pro" | "agency"; cycle: "monthly" | "annual"; currency: Currency }
  | { kind: "renewal" }
  | { kind: "ai_fixes"; quantity: number; currency: Currency }
  | { kind: "credits"; packId: string; currency: Currency };

export interface Gateways {
  mode: "mock" | "gateways";
  razorpay?: Gateway;
  stripe?: Gateway;
  mock: Gateway;
}

const label = { razorpay: "Razorpay", stripe: "Stripe" } as const;

export function gatewayFor(g: Gateways, currency: Currency): Gateway {
  if (g.mode === "mock") return g.mock;
  const gw = currency === "INR" ? g.razorpay : g.stripe;
  if (!gw) throw new AppError(503, "payments_unavailable", `Payments in ${currency} are not set up yet. Try the other currency or contact support.`);
  return gw;
}

export const taxOn = (ctx: AppContext, amount: number, currency: Currency) => (currency === "INR" ? Math.round((amount * ctx.env.GST_PERCENT) / 100) : 0);

/** The `CheckoutOrder` shape the app reads, plus what the browser needs to pay. */
export function orderDto(o: OrderRow, checkout?: CheckoutPayload) {
  return {
    id: o.id,
    item: o.item,
    currency: o.currency,
    amount: o.amount,
    gst: o.tax,
    total: o.total,
    // Mock orders show the gateway the currency would use.
    provider: o.provider === "mock" ? (o.currency === "INR" ? "Razorpay" : "Stripe") : label[o.provider],
    status: o.status,
    ...(o.failureReason ? { failureReason: o.failureReason } : {}),
    ...(checkout ? { checkout } : {}),
  };
}

/** Prices come from the server's plan table, never from the request. */
async function price(ctx: AppContext, workspaceId: string, input: PurchaseInput): Promise<{ purchase: OrderPurchase; item: string; amount: number; currency: Currency }> {
  const sub = await getSubscription(ctx.db, workspaceId);
  if (input.kind === "renewal") {
    if (sub.status !== "past_due" || sub.plan === "free") throw badRequest("There is no renewal to pay right now.");
    if (await autoChargePending(ctx.db, sub)) throw conflict("The automatic payment for this renewal is still with your bank. Wait for it to finish before paying again.");
    return { purchase: { kind: "renewal", plan: sub.plan, cycle: sub.cycle }, item: `${plans[sub.plan].name} plan renewal (${sub.cycle})`, amount: planPrice(sub.plan, sub.cycle, sub.currency), currency: sub.currency };
  }
  if (input.kind === "plan") {
    if (!needsPayment(sub, input.plan, input.cycle, input.currency)) throw conflict("This change does not need a payment. Change the plan directly.");
    lockedByPaidRenewal(sub);
    const [m] = await ctx.db.select({ n: count() }).from(memberships).where(eq(memberships.workspaceId, workspaceId));
    if ((m?.n ?? 0) > plans[input.plan].limits.seats) throw conflict(`${plans[input.plan].name} has ${plans[input.plan].limits.seats} seat(s). Remove members or invites first.`);
    return { purchase: { kind: "plan", plan: input.plan, cycle: input.cycle }, item: `${plans[input.plan].name} plan (${input.cycle})`, amount: planPrice(input.plan, input.cycle, input.currency), currency: input.currency };
  }
  if (input.kind === "ai_fixes") {
    return { purchase: { kind: "ai_fixes", quantity: input.quantity }, item: `${input.quantity} extra AI fix${input.quantity > 1 ? "es" : ""}`, amount: extraAiFix[input.currency] * input.quantity, currency: input.currency };
  }
  const pack = creditPacks.find((p) => p.id === input.packId);
  if (!pack) throw badRequest("Unknown credit pack.");
  return { purchase: { kind: "credits", packId: pack.id, credits: pack.credits }, item: `${pack.credits} builder credits`, amount: pack.price[input.currency], currency: input.currency };
}

export async function createOrder(ctx: AppContext, workspaceId: string, userId: string, input: PurchaseInput) {
  const { purchase, item, amount, currency } = await price(ctx, workspaceId, input);
  const gateway = gatewayFor(ctx.payments, currency);
  const tax = taxOn(ctx, amount, currency);
  const [order] = await ctx.db
    .insert(orders)
    .values({ id: newId("ord"), workspaceId, userId, purchase, item, currency, amount, tax, total: amount + tax, provider: gateway.name })
    .returning();
  const [user] = await ctx.db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
  try {
    const made = await gateway.create({ id: order!.id, item, currency, total: order!.total, ...(user ? { name: user.name, email: user.email } : {}) });
    const [saved] = await ctx.db.update(orders).set({ providerOrderId: made.providerOrderId }).where(eq(orders.id, order!.id)).returning();
    return orderDto(saved!, made.checkout);
  } catch (e) {
    await ctx.db.update(orders).set({ status: "failed", failureReason: "Could not start the payment." }).where(eq(orders.id, order!.id));
    if (e instanceof GatewayError) {
      ctx.log.error({ err: e, orderId: order!.id }, "payment gateway refused the order");
      throw new AppError(502, "payments_unavailable", "The payment service did not start the checkout. No money was taken. Try again in a minute.");
    }
    throw e;
  }
}

async function findOrder(ctx: AppContext, workspaceId: string, orderId: string) {
  const [o] = await ctx.db.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.workspaceId, workspaceId))).limit(1);
  if (!o) throw notFound("Order");
  return o;
}

export const getOrder = async (ctx: AppContext, workspaceId: string, orderId: string) => orderDto(await findOrder(ctx, workspaceId, orderId));

/**
 * The browser says the payment went through. Checks it with the gateway (Razorpay: the signature;
 * Stripe: asks for the session) and fulfils the order. Stays "created" when the gateway has not
 * confirmed yet; the webhook finishes it then.
 */
export async function confirm(ctx: AppContext, workspaceId: string, orderId: string, proof: Record<string, string>) {
  const o = await findOrder(ctx, workspaceId, orderId);
  if (o.status === "paid" || !o.providerOrderId) return orderDto(o);
  const gateway = gatewayFor(ctx.payments, o.currency);
  if (gateway.name !== o.provider) throw conflict("This order was made with a different payment setup.");
  let result: Awaited<ReturnType<Gateway["verify"]>>;
  try {
    result = await gateway.verify(o.providerOrderId, proof);
  } catch (e) {
    if (!(e instanceof GatewayError)) throw e;
    ctx.log.warn({ err: e, orderId }, "could not check payment; waiting for the webhook");
    return orderDto(o);
  }
  if (!result) return orderDto(o);
  if ("failed" in result) {
    const [failed] = await ctx.db.update(orders).set({ status: "failed", failureReason: result.failed }).where(and(eq(orders.id, o.id), eq(orders.status, "created"))).returning();
    throw new AppError(402, "payment_failed", (failed ?? o).failureReason ?? result.failed);
  }
  await fulfil(ctx, o.id, result.paymentId);
  // The receipt goes out before the page shows "paid"; a mail failure only logs (and retries later).
  await dispatchNotices(ctx).catch((err) => ctx.log.error({ err }, "could not send the receipt"));
  return getOrder(ctx, workspaceId, orderId);
}

/** Applies a paid order exactly once, whichever of confirm or webhook gets here first. */
export async function fulfil(ctx: AppContext, orderId: string, paymentId: string) {
  await ctx.db.transaction(async (tx) => {
    const now = new Date();
    // A payment can succeed after an earlier failed attempt on the same order, so failed orders can still be paid.
    const [o] = await tx
      .update(orders)
      .set({ status: "paid", providerPaymentId: paymentId, paidAt: now, failureReason: null })
      .where(and(eq(orders.id, orderId), inArray(orders.status, ["created", "failed", "expired"])))
      .returning();
    if (!o) return; // already paid
    const p = o.purchase;
    const paidVia = o.provider === "mock" ? ("mock" as const) : ("gateway" as const);
    const [sub] = await tx.select().from(subscriptions).where(eq(subscriptions.workspaceId, o.workspaceId)).for("update");

    if (p.kind === "renewal" && sub?.status === "past_due" && sub.plan === p.plan) {
      await tx.update(subscriptions).set({ status: "active", graceUntil: null, paidVia: o.auto ? "gateway" : paidVia, updatedAt: now }).where(eq(subscriptions.workspaceId, o.workspaceId));
    } else if (p.kind === "renewal" && p.periodEnd && sub && sub.plan !== "free" && sub.status !== "past_due") {
      // An automatic renewal charged ahead of the date (or settling after the renewal was paid by hand):
      // it pays for the coming renewal, and the period rolls on as active.
      await tx.update(subscriptions).set({ renewalPaidFor: sub.renewsAt, updatedAt: now }).where(eq(subscriptions.workspaceId, o.workspaceId));
    } else if (p.kind === "plan" || p.kind === "renewal") {
      // A new paid plan (or a renewal paid after the plan lapsed) starts a fresh period today.
      await tx
        .update(subscriptions)
        .set({ plan: p.plan, cycle: p.cycle, currency: o.currency, status: "active", paidVia, graceUntil: null, cancelReason: null, cancelDetail: null, pendingPlan: null, pendingCycle: null, renewalPaidFor: null, resumePlan: null, resumeCycle: null, pausedUntil: null, periodStart: now, renewsAt: addMonths(now, p.cycle === "annual" ? 12 : 1), updatedAt: now })
        .where(eq(subscriptions.workspaceId, o.workspaceId));
      await tx.update(usage).set({ creditsUsed: 0, scansUsed: 0, aiFixesUsed: 0, updatedAt: now }).where(eq(usage.workspaceId, o.workspaceId));
    } else if (p.kind === "ai_fixes") {
      const [u] = await tx.select().from(usage).where(eq(usage.workspaceId, o.workspaceId)).for("update");
      await tx.update(usage).set({ bonusAiFixes: (u?.bonusAiFixes ?? 0) + p.quantity, updatedAt: now }).where(eq(usage.workspaceId, o.workspaceId));
    } else {
      const [u] = await tx.select().from(usage).where(eq(usage.workspaceId, o.workspaceId)).for("update");
      await tx.update(usage).set({ bonusCredits: (u?.bonusCredits ?? 0) + p.credits, updatedAt: now }).where(eq(usage.workspaceId, o.workspaceId));
    }
    const inv = await writeInvoice(tx, o.workspaceId, { item: o.item, amount: o.amount, tax: o.tax, currency: o.currency, orderId: o.id, paymentId });
    await tx.update(orders).set({ invoiceId: inv.id }).where(eq(orders.id, o.id));
    await enqueue(tx, o.workspaceId, inv.id, {
      kind: "receipt",
      item: o.item,
      number: inv.number,
      date: now.toISOString(),
      amount: o.amount,
      tax: o.tax,
      currency: o.currency,
      provider: o.provider === "stripe" ? "Stripe" : o.provider === "razorpay" ? "Razorpay" : "Test payment",
    });
  });
}

/** A signed webhook from Razorpay or Stripe. Unknown orders are acknowledged and ignored. */
export async function webhook(ctx: AppContext, provider: "razorpay" | "stripe", raw: Buffer, headers: Record<string, string | string[] | undefined>) {
  const gateway = ctx.payments[provider];
  if (!gateway?.webhook) throw new AppError(404, "not_found", "Webhook not set up.");
  let ev;
  try {
    ev = gateway.webhook(raw, headers);
  } catch (e) {
    ctx.log.warn({ err: e, provider }, "rejected webhook");
    throw new AppError(400, "bad_signature", "Bad signature.");
  }
  if (ev.type === "ignored") return;
  if (ev.type === "setup_done") return void (await setupEvent(ctx, provider, ev.setupId, { proof: ev.proof }));
  if (ev.type === "method") return methodEvent(ctx, provider, ev.methodId, ev.status, ev.reason);
  const [o] = await ctx.db.select().from(orders).where(and(eq(orders.provider, provider), eq(orders.providerOrderId, ev.providerOrderId))).limit(1);
  if (!o) {
    // Razorpay's ₹1 mandate payment and Stripe's setup session are not orders.
    const known = await setupEvent(ctx, provider, ev.providerOrderId, ev.type === "paid" ? { paymentId: ev.paymentId } : { failed: ev.reason });
    if (!known) ctx.log.warn({ provider, providerOrderId: ev.providerOrderId }, "webhook for an unknown order");
    return;
  }
  if (ev.type === "paid") {
    await fulfil(ctx, o.id, ev.paymentId);
    return dispatchSoon(ctx);
  }
  await ctx.db.transaction(async (tx) => {
    const [failed] = await tx.update(orders).set({ status: ev.type, failureReason: ev.reason }).where(and(eq(orders.id, o.id), eq(orders.status, "created"))).returning();
    if (failed?.auto) await notifyFailed(tx, failed, ev.reason);
  });
  if (o.auto) dispatchSoon(ctx);
}
