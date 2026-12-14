import { and, desc, eq, inArray, lte, ne, or, sql } from "drizzle-orm";
import type { Tx } from "../../db/client.ts";
import { orders, paymentMethods, subscriptions, users } from "../../db/schema/index.ts";
import { planPrice, plans, type Currency } from "../../config/plans.ts";
import { AppError, badRequest, conflict, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { AppContext } from "../../plugins/context.ts";
import { enqueue } from "../email/outbox.ts";
import { dispatchSoon } from "../email/dispatch.ts";
import { GRACE_MS } from "../billing/period.ts";
import { GatewayError, type Gateway, type MethodKind, type SavedMethod } from "./gateways/types.ts";
import { fulfil, gatewayFor, taxOn } from "./service.ts";

type MethodRow = typeof paymentMethods.$inferSelect;
type SubRow = typeof subscriptions.$inferSelect;

/**
 * Indian rules (RBI e-mandates, UPI AutoPay) let a saved card or mandate be charged without the customer
 * approving each payment only up to ₹15,000. Renewals above it are paid from Billing as before.
 */
export const MANDATE_LIMIT_INR = 15_000;
/** Razorpay notifies the customer and debits about a day later, so its charges start ahead of the date. */
const LEAD_MS = { razorpay: 2 * 86_400_000, stripe: 15 * 60_000, mock: 15 * 60_000 } as const;
/** First try, then once a day: four tries inside the 7-day grace period. */
const MAX_TRIES = 4;
const RETRY_MS = 86_400_000;
/** A charge the gateway has not settled after this long is treated as failed (and tried again). */
const STALE_MS = 3 * 86_400_000;

const providerName = { razorpay: "Razorpay", stripe: "Stripe", mock: "Test payments" } as const;

export function methodDto(m: MethodRow) {
  return {
    id: m.id,
    kind: m.kind,
    label: m.label ?? (m.kind === "upi" ? "UPI AutoPay" : "Card"),
    status: m.status === "setting_up" ? ("pending" as const) : m.status,
    provider: providerName[m.provider],
    currency: m.currency,
    ...(m.failureReason ? { failureReason: m.failureReason } : {}),
    since: m.createdAt.toISOString(),
  };
}

/** The workspace's active saved method, if any. */
export async function activeMethod(db: Tx, workspaceId: string) {
  const [m] = await db.select().from(paymentMethods).where(and(eq(paymentMethods.workspaceId, workspaceId), eq(paymentMethods.status, "active"))).orderBy(desc(paymentMethods.updatedAt)).limit(1);
  return m;
}

/** What the next renewal costs (with GST), or null when there is nothing to renew. */
function renewalCost(ctx: AppContext, sub: SubRow) {
  const plan = sub.pendingPlan ?? sub.plan;
  const cycle = sub.pendingCycle ?? sub.cycle;
  if (plan === "free" || sub.status === "cancelling" || sub.status === "paused") return null;
  const amount = planPrice(plan, cycle, sub.currency);
  const tax = taxOn(ctx, amount, sub.currency);
  return { plan, cycle, amount, tax, total: amount + tax };
}

/** Why a saved method cannot pay this subscription's renewals, or null when it can. */
function blocker(ctx: AppContext, sub: SubRow, m: Pick<MethodRow, "currency"> | undefined) {
  const cost = renewalCost(ctx, sub);
  if (!cost) return "nothing_to_renew" as const;
  if (m && m.currency !== sub.currency) return "other_currency" as const;
  if (sub.currency === "INR" && cost.total > MANDATE_LIMIT_INR) return "over_limit" as const;
  return null;
}

/** True when the saved method will pay this subscription's next renewal (used by the period roll and emails). */
export async function autopayCovers(ctx: AppContext, tx: Tx, sub: SubRow): Promise<MethodRow | null> {
  const m = await activeMethod(tx, sub.workspaceId);
  return m && !blocker(ctx, sub, m) ? m : null;
}

/** The renewal this subscription owes: the end of the current period, or of the one that lapsed (past due). */
const anchorOf = (sub: SubRow) => (sub.status === "past_due" && sub.graceUntil ? new Date(sub.graceUntil.getTime() - GRACE_MS) : sub.renewsAt);

async function attemptsFor(db: Tx, workspaceId: string, anchor: Date) {
  return db
    .select()
    .from(orders)
    .where(and(eq(orders.workspaceId, workspaceId), eq(orders.auto, true), sql`${orders.purchase}->>'periodEnd' = ${anchor.toISOString()}`))
    .orderBy(desc(orders.createdAt));
}

/** GET /billing/autopay: the saved method and what it will do next. */
export async function getAutopay(ctx: AppContext, workspaceId: string, sub: SubRow) {
  const [latest] = await ctx.db
    .select()
    .from(paymentMethods)
    .where(and(eq(paymentMethods.workspaceId, workspaceId), ne(paymentMethods.status, "removed"), ne(paymentMethods.status, "setting_up")))
    .orderBy(desc(paymentMethods.updatedAt))
    .limit(1);
  const active = await activeMethod(ctx.db, workspaceId);
  const shown = active ?? latest;
  const why = blocker(ctx, sub, active);
  const cost = renewalCost(ctx, sub);
  const anchor = anchorOf(sub);
  const [last] = await attemptsFor(ctx.db, workspaceId, anchor);
  const paidAhead = !!sub.renewalPaidFor && sub.renewalPaidFor >= sub.renewsAt;
  return {
    method: shown ? methodDto(shown) : null,
    // A newer method waiting for the bank, shown next to the active one.
    ...(active && latest && latest.id !== active.id && latest.status !== "failed" ? { replacing: methodDto(latest) } : {}),
    ...(why && why !== "nothing_to_renew" ? { unavailable: why } : {}),
    limit: { INR: MANDATE_LIMIT_INR },
    ...(active && !why && cost && !paidAhead
      ? { nextCharge: { at: new Date(Math.max(Date.now(), anchor.getTime() - LEAD_MS[active.provider])).toISOString(), amount: cost.total, currency: sub.currency } }
      : {}),
    ...(last ? { lastCharge: { status: last.status, at: last.createdAt.toISOString(), total: last.total, currency: last.currency, ...(last.failureReason ? { reason: last.failureReason } : {}) } } : {}),
  };
}

/** Starts saving a card or UPI mandate. The browser finishes it in Razorpay's window or on Stripe's page. */
export async function startSetup(ctx: AppContext, workspaceId: string, userId: string, kind: MethodKind, sub: SubRow) {
  if (sub.plan === "free") throw conflict("Automatic renewal is for paid plans. Choose a plan first.");
  if (kind === "upi" && sub.currency !== "INR") throw badRequest("UPI AutoPay is for plans paid in INR.");
  const why = blocker(ctx, sub, undefined);
  if (why === "over_limit") throw conflict(`Renewals above ₹${MANDATE_LIMIT_INR.toLocaleString("en-IN")} cannot be charged automatically under RBI rules. Pay them from Billing, or choose monthly billing.`);
  const gateway = gatewayFor(ctx.payments, sub.currency);
  if (!gateway.setup) throw new AppError(503, "payments_unavailable", "Automatic renewal is not available with this payment setup.");
  const [user] = await ctx.db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
  const id = newId("pm");
  await ctx.db.insert(paymentMethods).values({ id, workspaceId, provider: gateway.name, kind, currency: sub.currency, createdBy: userId });
  try {
    const made = await gateway.setup({ ref: id, kind, currency: sub.currency, maxAmount: MANDATE_LIMIT_INR, ...(user ? { name: user.name, email: user.email } : {}) });
    await ctx.db.update(paymentMethods).set({ setupId: made.setupId, customerId: made.customerId ?? null, updatedAt: new Date() }).where(eq(paymentMethods.id, id));
    return { id, checkout: made.checkout };
  } catch (e) {
    await ctx.db.update(paymentMethods).set({ status: "failed", failureReason: "Could not start.", updatedAt: new Date() }).where(eq(paymentMethods.id, id));
    if (e instanceof GatewayError) {
      ctx.log.error({ err: e, methodId: id }, "payment gateway refused the mandate setup");
      throw new AppError(502, "payments_unavailable", "The payment service did not start. Nothing was charged. Try again in a minute.");
    }
    throw e;
  }
}

async function findMethod(ctx: AppContext, workspaceId: string, id: string) {
  const [m] = await ctx.db.select().from(paymentMethods).where(and(eq(paymentMethods.id, id), eq(paymentMethods.workspaceId, workspaceId))).limit(1);
  if (!m) throw notFound("Payment method");
  return m;
}

/** Records what the gateway said about a setup. A newly active method replaces the old one. */
async function applySetup(ctx: AppContext, m: MethodRow, result: SavedMethod | { failed: string }) {
  const now = new Date();
  if ("failed" in result) {
    const [failed] = await ctx.db.update(paymentMethods).set({ status: "failed", failureReason: result.failed, updatedAt: now }).where(and(eq(paymentMethods.id, m.id), inArray(paymentMethods.status, ["setting_up", "pending"]))).returning();
    return failed ?? m;
  }
  const [saved] = await ctx.db
    .update(paymentMethods)
    .set({ status: result.status, customerId: result.customerId, methodId: result.methodId, label: result.label, email: result.email ?? null, contact: result.contact ?? null, failureReason: null, updatedAt: now })
    .where(and(eq(paymentMethods.id, m.id), inArray(paymentMethods.status, ["setting_up", "pending"])))
    .returning();
  if (saved?.status === "active") await activated(ctx, saved);
  return saved ?? m;
}

/** Removes the workspace's other methods once a new one is active, and cancels them at the gateway. */
async function supersede(ctx: AppContext, keep: MethodRow) {
  const old = await ctx.db
    .update(paymentMethods)
    .set({ status: "removed", updatedAt: new Date() })
    .where(and(eq(paymentMethods.workspaceId, keep.workspaceId), ne(paymentMethods.id, keep.id), inArray(paymentMethods.status, ["active", "pending"])))
    .returning();
  await Promise.all(old.map((o) => revokeAtGateway(ctx, o)));
}

async function revokeAtGateway(ctx: AppContext, m: MethodRow) {
  const gw = m.provider === "mock" ? ctx.payments.mock : ctx.payments[m.provider];
  if (!gw?.revoke || !m.customerId || !m.methodId) return;
  await gw.revoke(m.customerId, m.methodId, m.kind).catch((err) => ctx.log.error({ err, methodId: m.id }, "could not cancel the saved method at the gateway"));
}

const gatewayOf = (ctx: AppContext, m: MethodRow): Gateway | undefined => (m.provider === "mock" ? ctx.payments.mock : ctx.payments[m.provider]);

/** The browser came back from the setup. Checks it with the gateway. */
export async function confirmSetup(ctx: AppContext, workspaceId: string, id: string, proof: Record<string, string>) {
  const m = await findMethod(ctx, workspaceId, id);
  if (!["setting_up", "pending"].includes(m.status) || !m.setupId) return methodDto(m);
  const gw = gatewayOf(ctx, m);
  if (!gw?.confirmSetup) throw conflict("This payment setup is no longer available.");
  let result;
  try {
    result = await gw.confirmSetup(m.setupId, proof);
  } catch (e) {
    if (!(e instanceof GatewayError)) throw e;
    ctx.log.warn({ err: e, methodId: id }, "could not check the mandate; waiting for the webhook");
    return methodDto(m);
  }
  if (!result) return methodDto(m);
  const saved = await applySetup(ctx, m, result);
  if (saved.status === "failed") throw new AppError(402, "payment_failed", saved.failureReason ?? "The payment method was not saved.");
  return methodDto(saved);
}

/** Turns automatic renewal off: cancels the mandate or detaches the card. */
export async function removeAutopay(ctx: AppContext, workspaceId: string) {
  const gone = await ctx.db
    .update(paymentMethods)
    .set({ status: "removed", updatedAt: new Date() })
    .where(and(eq(paymentMethods.workspaceId, workspaceId), inArray(paymentMethods.status, ["active", "pending", "setting_up"])))
    .returning();
  await Promise.all(gone.map((m) => revokeAtGateway(ctx, m)));
  return { removed: gone.length };
}

/** Webhooks: a setup's payment settled or failed (matched by its Razorpay order or Stripe session). */
export async function setupEvent(ctx: AppContext, provider: "razorpay" | "stripe", setupId: string, outcome: { paymentId: string } | { proof: Record<string, string> } | { failed: string }) {
  const [m] = await ctx.db.select().from(paymentMethods).where(and(eq(paymentMethods.provider, provider), eq(paymentMethods.setupId, setupId))).limit(1);
  if (!m) return false;
  if (!["setting_up", "pending"].includes(m.status)) return true;
  if ("failed" in outcome) {
    await applySetup(ctx, m, outcome);
    return true;
  }
  const gw = gatewayOf(ctx, m);
  const proof = "paymentId" in outcome ? { razorpay_payment_id: outcome.paymentId } : outcome.proof;
  const result = await gw?.confirmSetup?.(setupId, proof, true);
  if (result) await applySetup(ctx, m, result);
  return true;
}

/** Webhooks: the gateway confirmed, rejected or cancelled a mandate. */
export async function methodEvent(ctx: AppContext, provider: "razorpay" | "stripe", methodId: string, status: "active" | "failed" | "removed", reason?: string) {
  const [m] = await ctx.db.select().from(paymentMethods).where(and(eq(paymentMethods.provider, provider), eq(paymentMethods.methodId, methodId))).limit(1);
  if (!m || m.status === "removed") return;
  if (status === "active" && m.status !== "pending") return;
  const [next] = await ctx.db.update(paymentMethods).set({ status, failureReason: status === "failed" ? (reason ?? null) : null, updatedAt: new Date() }).where(eq(paymentMethods.id, m.id)).returning();
  if (next?.status === "active") await activated(ctx, next);
}

/** From now on each renewal is charged (also for plans bought with mock payments, which otherwise renew free). */
async function activated(ctx: AppContext, m: MethodRow) {
  await ctx.db.update(subscriptions).set({ paidVia: "gateway", updatedAt: new Date() }).where(and(eq(subscriptions.workspaceId, m.workspaceId), ne(subscriptions.plan, "free")));
  await supersede(ctx, m);
}

/** The email after an automatic charge failed, once per renewal. */
export async function notifyFailed(tx: Tx, o: typeof orders.$inferSelect, reason: string) {
  const p = o.purchase;
  if (p.kind !== "renewal" || !p.periodEnd) return;
  const [m] = await tx.select({ label: paymentMethods.label }).from(paymentMethods).where(and(eq(paymentMethods.workspaceId, o.workspaceId), eq(paymentMethods.status, "active"))).limit(1);
  await enqueue(tx, o.workspaceId, `autopay-${p.periodEnd}`, {
    kind: "autopay_failed",
    plan: plans[p.plan].name,
    reason,
    method: m?.label ?? "your saved payment method",
    total: o.total,
    currency: o.currency,
    graceUntil: new Date(new Date(p.periodEnd).getTime() + GRACE_MS).toISOString(),
  });
}

/** True while an automatic charge for this renewal is waiting for the bank (so a manual payment would pay twice). */
export async function autoChargePending(db: Tx, sub: SubRow) {
  const [last] = await attemptsFor(db, sub.workspaceId, anchorOf(sub));
  return !!last && last.status === "created" && Date.now() - last.createdAt.getTime() < STALE_MS;
}

/**
 * Runs with the billing job, before periods roll. Charges saved methods for renewals that are due
 * (Razorpay two days ahead, others at the date), and retries failures once a day inside the grace period.
 */
export async function runAutopay(ctx: AppContext, now = new Date()) {
  const rows = await ctx.db
    .select({ sub: subscriptions, method: paymentMethods })
    .from(subscriptions)
    .innerJoin(paymentMethods, and(eq(paymentMethods.workspaceId, subscriptions.workspaceId), eq(paymentMethods.status, "active")))
    .where(and(ne(subscriptions.plan, "free"), or(and(eq(subscriptions.status, "active"), lte(subscriptions.renewsAt, new Date(now.getTime() + LEAD_MS.razorpay))), eq(subscriptions.status, "past_due"))))
    .limit(200);
  let charged = 0;
  for (const { sub, method } of rows) {
    try {
      if (await chargeIfDue(ctx, sub, method, now)) charged++;
    } catch (err) {
      ctx.log.error({ err, workspaceId: sub.workspaceId }, "automatic renewal failed to run");
    }
  }
  if (charged) dispatchSoon(ctx);
  return charged;
}

async function chargeIfDue(ctx: AppContext, sub: SubRow, method: MethodRow, now: Date) {
  if (blocker(ctx, sub, method)) return false;
  if (sub.status === "active" && sub.renewalPaidFor && sub.renewalPaidFor >= sub.renewsAt) return false;
  const anchor = anchorOf(sub);
  if (sub.status === "active" && anchor.getTime() - LEAD_MS[method.provider] > now.getTime()) return false;
  if (sub.status === "past_due" && sub.graceUntil && sub.graceUntil <= now) return false;

  const tries = await attemptsFor(ctx.db, sub.workspaceId, anchor);
  if (tries.some((o) => o.status === "paid")) return false;
  const last = tries[0];
  if (last?.status === "created") {
    if (now.getTime() - last.createdAt.getTime() < STALE_MS) return false;
    await ctx.db.update(orders).set({ status: "expired", failureReason: "The bank did not settle the automatic payment." }).where(and(eq(orders.id, last.id), eq(orders.status, "created")));
  }
  if (tries.length >= MAX_TRIES) return false;
  if (last && now.getTime() - last.createdAt.getTime() < RETRY_MS) return false;

  const gateway = gatewayOf(ctx, method);
  if (!gateway?.charge || !method.customerId || !method.methodId) return false;
  const cost = renewalCost(ctx, sub)!;
  const item = `${plans[cost.plan].name} plan renewal (${cost.cycle}, automatic)`;
  const [order] = await ctx.db
    .insert(orders)
    .values({
      id: newId("ord"),
      workspaceId: sub.workspaceId,
      userId: method.createdBy,
      purchase: { kind: "renewal", plan: cost.plan, cycle: cost.cycle, periodEnd: anchor.toISOString() },
      item,
      currency: sub.currency as Currency,
      amount: cost.amount,
      tax: cost.tax,
      total: cost.total,
      provider: gateway.name,
      auto: true,
    })
    .returning();
  let result;
  try {
    result = await gateway.charge({
      id: order!.id,
      item,
      currency: sub.currency,
      total: cost.total,
      customerId: method.customerId,
      methodId: method.methodId,
      kind: method.kind,
      ...(method.email ? { email: method.email } : {}),
      ...(method.contact ? { contact: method.contact } : {}),
    });
  } catch (e) {
    // Could not reach the gateway: not the customer's fault, so no email; tried again tomorrow.
    await ctx.db.update(orders).set({ status: "failed", failureReason: "Could not reach the payment service." }).where(eq(orders.id, order!.id));
    if (!(e instanceof GatewayError)) throw e;
    ctx.log.error({ err: e, orderId: order!.id }, "automatic renewal charge did not reach the gateway");
    return true;
  }
  await ctx.db.update(orders).set({ providerOrderId: result.providerOrderId }).where(eq(orders.id, order!.id));
  if ("paid" in result) await fulfil(ctx, order!.id, result.paid);
  else if ("failed" in result) {
    await ctx.db.transaction(async (tx) => {
      const [failed] = await tx.update(orders).set({ status: "failed", failureReason: result.failed }).where(and(eq(orders.id, order!.id), eq(orders.status, "created"))).returning();
      if (failed) await notifyFailed(tx, failed, result.failed);
    });
  }
  return true;
}
