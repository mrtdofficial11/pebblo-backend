import { notifyMembers } from "../notifications/service.ts";
import { count, desc, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../../db/client.ts";
import { billingDetails, invoices, memberships, projects, spendControls, subscriptions, usage } from "../../db/schema/index.ts";
import { creditPacks, extraAiFix, planPrice, plans, type BillingCycle, type Currency, type PlanId } from "../../config/plans.ts";
import { AppError, badRequest, conflict, limitReached } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { ensureCurrentPeriod } from "./period.ts";
import { writeInvoice } from "./invoice.ts";

async function row<T>(p: Promise<T[]>): Promise<T> {
  const [r] = await p;
  if (!r) throw new Error("Workspace billing rows are missing");
  return r;
}

export const getSubscription = async (db: Tx, workspaceId: string) => {
  await ensureCurrentPeriod(db, workspaceId);
  return row(db.select().from(subscriptions).where(eq(subscriptions.workspaceId, workspaceId)));
};

export function subscriptionDto(s: typeof subscriptions.$inferSelect) {
  return {
    plan: s.plan,
    cycle: s.cycle,
    currency: s.currency,
    status: s.status,
    renewsAt: s.renewsAt.toISOString(),
    ...(s.cancelReason ? { cancelReason: s.cancelReason } : {}),
    ...(s.graceUntil ? { graceUntil: s.graceUntil.toISOString() } : {}),
    ...(s.renewalPaidFor && s.renewalPaidFor >= s.renewsAt ? { renewalPaid: true } : {}),
    ...(s.status === "paused" ? { pause: { startsAt: (s.resumePlan ? null : s.renewsAt.toISOString()), until: s.pausedUntil?.toISOString() ?? null, plan: s.resumePlan ?? s.pendingPlan ?? s.plan, cycle: s.resumeCycle ?? s.pendingCycle ?? s.cycle } } : {}),
    ...(s.pendingPlan ? { scheduledChange: { plan: s.pendingPlan, cycle: s.pendingCycle ?? s.cycle, at: s.renewsAt.toISOString() } } : {}),
  };
}

/**
 * Plan allowances (credits, AI fixes) reset each period; bought extras are a balance that lasts until used.
 * `used` counts everything spent this period. The plan's allowance is spent first, so whatever was spent past
 * it came from the balance, which goes down as it is spent and is given back first on a refund.
 * `total` is what the period started with plus extras bought since; it does not change as credits are spent.
 */
export function allowance(plan: number, used: number, balance: number) {
  const planLeft = Math.max(0, plan - used);
  return { planLeft, left: planLeft + balance, total: plan + balance + Math.max(0, used - plan) };
}
/** How much of a refund goes back to the bought balance (the last spent, so the first returned). */
const backToBalance = (plan: number, used: number, amount: number) => Math.min(amount, Math.max(0, used - plan));

/** Usage with totals, in the `UsageWithSeats` shape the frontend reads. */
export async function getUsage(db: Tx, workspaceId: string) {
  const sub = await getSubscription(db, workspaceId);
  const u = await row(db.select().from(usage).where(eq(usage.workspaceId, workspaceId)));
  const sc = await row(db.select().from(spendControls).where(eq(spendControls.workspaceId, workspaceId)));
  const [p] = await db.select({ n: count() }).from(projects).where(eq(projects.workspaceId, workspaceId));
  const [m] = await db.select({ n: count() }).from(memberships).where(eq(memberships.workspaceId, workspaceId));
  const limits = plans[sub.plan].limits;
  return {
    credits: { used: u.creditsUsed, total: allowance(limits.credits, u.creditsUsed, u.bonusCredits).total },
    scans: { used: u.scansUsed, total: limits.scans },
    aiFixes: { used: u.aiFixesUsed, total: allowance(limits.aiFixes, u.aiFixesUsed, u.bonusAiFixes).total },
    projects: { used: p?.n ?? 0, total: limits.projects },
    seats: { used: m?.n ?? 0, total: limits.seats },
    creditCap: sc.monthlyCap,
    resetsAt: sub.renewsAt.toISOString(),
  };
}

/**
 * Charges builder credits against the plan allowance and the workspace cap.
 * Runs in one transaction with a row lock, so two requests cannot overspend.
 * Returns the percent crossed when this charge passes the alert level.
 */
export async function spendCredits(db: Db, workspaceId: string, amount: number) {
  if (!Number.isInteger(amount) || amount < 1) throw badRequest("Credits must be a whole number above zero.");
  return db.transaction(async (tx) => {
    const sub = await getSubscription(tx, workspaceId);
    const u = await row(tx.select().from(usage).where(eq(usage.workspaceId, workspaceId)).for("update"));
    const sc = await row(tx.select().from(spendControls).where(eq(spendControls.workspaceId, workspaceId)));
    const a = allowance(plans[sub.plan].limits.credits, u.creditsUsed, u.bonusCredits);
    const limit = sc.monthlyCap !== null ? Math.min(a.total, sc.monthlyCap) : a.total;
    if (amount > a.left || u.creditsUsed + amount > limit) {
      throw limitReached(sc.monthlyCap !== null && u.creditsUsed + amount > sc.monthlyCap && amount <= a.left ? "This would go over your monthly credit cap." : "Not enough builder credits left this month.");
    }
    const used = u.creditsUsed + amount;
    // Plan credits first; the rest comes out of bought credits for good.
    const fromBalance = Math.max(0, amount - a.planLeft);
    await tx.update(usage).set({ creditsUsed: used, bonusCredits: u.bonusCredits - fromBalance, updatedAt: new Date() }).where(eq(usage.workspaceId, workspaceId));
    const pct = (n: number) => Math.round((n / limit) * 100);
    const crossed = sc.alertAt !== null && pct(u.creditsUsed) < sc.alertAt && pct(used) >= sc.alertAt;
    if (crossed) {
      await notifyMembers(tx, workspaceId, {
        kind: "credits_low",
        event: "credits_low",
        key: `credits_low:${sub.periodStart.toISOString()}:${sc.alertAt}`,
        href: "/app/billing",
        text: `${pct(used)}% of this month's builder credits are used (${used} of ${limit}). Add credits or upgrade to keep building.`,
      });
    }
    return { used, limit, alertCrossed: crossed ? pct(used) : null };
  });
}

/** Counts one Launch Check against the plan (402 when the month's scans are used up). */
export async function useScan(db: Db, workspaceId: string) {
  return db.transaction(async (tx) => {
    const sub = await getSubscription(tx, workspaceId);
    const u = await row(tx.select().from(usage).where(eq(usage.workspaceId, workspaceId)).for("update"));
    const max = plans[sub.plan].limits.scans;
    if (max !== "unlimited" && u.scansUsed >= max) {
      throw limitReached(`Your ${plans[sub.plan].name} plan includes ${max} Launch Check${max > 1 ? "s" : ""} a month. Upgrade for more.`);
    }
    await tx.update(usage).set({ scansUsed: u.scansUsed + 1, updatedAt: new Date() }).where(eq(usage.workspaceId, workspaceId));
  });
}

/** Uses one AI fix from the plan plus any bought extras (402 when none are left). */
export async function useAiFix(db: Db, workspaceId: string) {
  return db.transaction(async (tx) => {
    const sub = await getSubscription(tx, workspaceId);
    const u = await row(tx.select().from(usage).where(eq(usage.workspaceId, workspaceId)).for("update"));
    const a = allowance(plans[sub.plan].limits.aiFixes, u.aiFixesUsed, u.bonusAiFixes);
    const total = a.total;
    if (a.left < 1) {
      throw limitReached(total === 0 ? `AI fixes are not included in the ${plans[sub.plan].name} plan. Upgrade or buy extra fixes.` : "You have used all your AI fixes this month. Buy extra fixes or wait for the next month.");
    }
    // The plan's fixes first; after that, one bought fix is used up for good.
    await tx
      .update(usage)
      .set({ aiFixesUsed: u.aiFixesUsed + 1, bonusAiFixes: u.bonusAiFixes - (a.planLeft >= 1 ? 0 : 1), updatedAt: new Date() })
      .where(eq(usage.workspaceId, workspaceId));
  });
}

export async function refundAiFix(db: Db, workspaceId: string) {
  await db.transaction(async (tx) => {
    const sub = await getSubscription(tx, workspaceId);
    const u = await row(tx.select().from(usage).where(eq(usage.workspaceId, workspaceId)).for("update"));
    if (u.aiFixesUsed < 1) return;
    const back = backToBalance(plans[sub.plan].limits.aiFixes, u.aiFixesUsed, 1);
    await tx.update(usage).set({ aiFixesUsed: u.aiFixesUsed - 1, bonusAiFixes: u.bonusAiFixes + back, updatedAt: new Date() }).where(eq(usage.workspaceId, workspaceId));
  });
}

/** Gives a scan back when it could not finish. */
export async function refundScan(db: Db, workspaceId: string) {
  await db
    .update(usage)
    .set({ scansUsed: sql`greatest(${usage.scansUsed} - 1, 0)`, updatedAt: new Date() })
    .where(eq(usage.workspaceId, workspaceId));
}

/**
 * Settles a request that cost more than was taken up front: charges the rest, but never more than is
 * left (the work is done, so it is not refused). Returns what was charged and any spending alert crossed.
 */
export async function chargeUpTo(db: Db, workspaceId: string, amount: number) {
  if (amount < 1) return { charged: 0, alertCrossed: null as number | null };
  const sub = await getSubscription(db, workspaceId);
  const u = await row(db.select().from(usage).where(eq(usage.workspaceId, workspaceId)));
  const sc = await row(db.select().from(spendControls).where(eq(spendControls.workspaceId, workspaceId)));
  const a = allowance(plans[sub.plan].limits.credits, u.creditsUsed, u.bonusCredits);
  const capLeft = sc.monthlyCap !== null ? sc.monthlyCap - u.creditsUsed : Infinity;
  const take = Math.min(amount, a.left, Math.max(0, capLeft));
  if (take < 1) return { charged: 0, alertCrossed: null };
  const r = await spendCredits(db, workspaceId, take).catch(() => null);
  return r ? { charged: take, alertCrossed: r.alertCrossed } : { charged: 0, alertCrossed: null };
}

/** Gives credits back after a charge whose work failed or cost less. Bought credits spent last come back first. */
export async function refundCredits(db: Db, workspaceId: string, amount: number) {
  if (amount < 1) return;
  await db.transaction(async (tx) => {
    const sub = await getSubscription(tx, workspaceId);
    const u = await row(tx.select().from(usage).where(eq(usage.workspaceId, workspaceId)).for("update"));
    const give = Math.min(amount, u.creditsUsed);
    const back = backToBalance(plans[sub.plan].limits.credits, u.creditsUsed, give);
    await tx.update(usage).set({ creditsUsed: u.creditsUsed - give, bonusCredits: u.bonusCredits + back, updatedAt: new Date() }).where(eq(usage.workspaceId, workspaceId));
  });
}

/** Mock payments still get a numbered invoice, from the same gapless series. */
async function addInvoice(db: Tx, workspaceId: string, item: string, amount: number, currency: Currency) {
  await writeInvoice(db, workspaceId, { item, amount, currency });
}

/**
 * Changes the plan right away. With PAYMENTS_PROVIDER=mock, paid changes are recorded as paid
 * without charging anyone. The Razorpay/Stripe flow will confirm payment before this runs.
 */
export async function changePlan(db: Db, workspaceId: string, plan: PlanId, cycle: BillingCycle, currency: Currency, opts: { gateways?: boolean } = {}) {
  return db.transaction(async (tx) => {
    const current = await getSubscription(tx, workspaceId);
    // With real payments, anything that costs more goes through checkout (POST /billing/orders).
    if (opts.gateways && needsPayment(current, plan, cycle, currency)) throw new AppError(402, "payment_required", "Pay for this plan at checkout.");
    if (current.plan === plan && current.cycle === cycle && current.status === "active") {
      // Choosing the current plan again keeps it: a scheduled downgrade is called off.
      if (!current.pendingPlan) throw conflict("You are already on this plan.");
      const [kept] = await tx.update(subscriptions).set({ pendingPlan: null, pendingCycle: null, updatedAt: new Date() }).where(eq(subscriptions.workspaceId, workspaceId)).returning();
      return kept!;
    }
    lockedByPaidRenewal(current);
    const [members] = await tx.select({ n: count() }).from(memberships).where(eq(memberships.workspaceId, workspaceId));
    if ((members?.n ?? 0) > plans[plan].limits.seats) throw conflict(`${plans[plan].name} has ${plans[plan].limits.seats} seat(s). Remove members or invites first.`);
    // A move down keeps the current plan, already paid for, until the period ends (ensureCurrentPeriod applies it).
    if (isDowngrade(current, plan, cycle, currency) && current.status !== "past_due") {
      const [scheduled] = await tx
        .update(subscriptions)
        .set({ pendingPlan: plan, pendingCycle: cycle, status: "active", cancelReason: null, cancelDetail: null, resumePlan: null, resumeCycle: null, pausedUntil: null, updatedAt: new Date() })
        .where(eq(subscriptions.workspaceId, workspaceId))
        .returning();
      return scheduled!;
    }
    const price = planPrice(plan, cycle, currency);
    const [next] = await tx
      .update(subscriptions)
      .set({ plan, cycle, currency, status: "active", cancelReason: null, cancelDetail: null, pendingPlan: null, pendingCycle: null, resumePlan: null, resumeCycle: null, pausedUntil: null, updatedAt: new Date() })
      .where(eq(subscriptions.workspaceId, workspaceId))
      .returning();
    if (price > 0) await addInvoice(tx, workspaceId, `${plans[plan].name} plan (${cycle})`, price, currency);
    return next!;
  });
}

/**
 * Once an automatic renewal is paid ahead of the date, the next period is bought: moving down or cancelling
 * waits until it starts (then it is an ordinary change), rather than throwing away a paid period.
 */
export function lockedByPaidRenewal(s: typeof subscriptions.$inferSelect) {
  if (s.renewalPaidFor && s.renewalPaidFor >= s.renewsAt) {
    const on = s.renewsAt.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    throw conflict(`Your renewal on ${on} is already paid. You can change or cancel the plan from that date. Paid renewals are not refunded.`);
  }
}

/** A cheaper plan, or annual to monthly on the same plan, in the same currency: it waits for the renewal. */
export function isDowngrade(current: { plan: PlanId; cycle: BillingCycle; currency: Currency }, plan: PlanId, cycle: BillingCycle, currency: Currency) {
  if (current.plan === "free" || current.currency !== currency) return false;
  const now = plans[current.plan].monthly[currency];
  const next = plans[plan].monthly[currency];
  return next < now || (next === now && current.cycle === "annual" && cycle === "monthly");
}

/** True when moving to this plan costs more than the current one, so it must be paid first. */
export function needsPayment(current: { plan: PlanId; cycle: BillingCycle; currency: Currency; status: string }, plan: PlanId, cycle: BillingCycle, currency: Currency) {
  if (planPrice(plan, cycle, currency) === 0) return false;
  if (current.plan === "free" || current.status === "past_due" || current.currency !== currency) return true;
  if (current.cycle === "monthly" && cycle === "annual") return true;
  return plans[plan].monthly[currency] > plans[current.plan].monthly[currency];
}

export async function setStatus(db: Db, workspaceId: string, status: "active" | "cancelling" | "paused", reason?: { reason: string; detail?: string }, opts: { gateways?: boolean } = {}) {
  const current = await getSubscription(db, workspaceId);
  // Resuming a pause that has started means buying the plan again (at checkout with real payments).
  if (status === "active" && current.status === "paused" && current.resumePlan) {
    return changePlan(db, workspaceId, current.resumePlan, current.resumeCycle ?? "monthly", current.currency, opts);
  }
  if (current.status === "paused" && status === "cancelling") throw conflict("Your plan is paused. Resume it first, or leave it: it moves to Free when the pause ends.");
  if (status === "paused" && current.status !== "active") throw conflict("Only an active plan can be paused.");
  if (status === "paused" && current.pendingPlan === "free") throw conflict("Your plan already moves to Free at the renewal.");
  if (current.plan === "free" && status !== "active") throw conflict("The Free plan has nothing to cancel or pause.");
  if (current.status === "past_due" && status === "active") throw conflict("The renewal is not paid yet. Pay it from Billing to keep your plan.");
  if (status !== "active") lockedByPaidRenewal(current);
  const [next] = await db
    .update(subscriptions)
    .set({ status, cancelReason: reason?.reason ?? null, cancelDetail: reason?.detail ?? null, ...(status === "cancelling" ? { pendingPlan: null, pendingCycle: null } : {}), updatedAt: new Date() })
    .where(eq(subscriptions.workspaceId, workspaceId))
    .returning();
  return next!;
}

/** Buys extra AI fixes or a credit pack. Prices come from the server, never from the request. */
export async function buyAddOn(db: Db, workspaceId: string, input: { kind: "ai_fixes"; quantity: number } | { kind: "credits"; packId: string }, currency: Currency) {
  return db.transaction(async (tx) => {
    if (input.kind === "ai_fixes") {
      await tx.update(usage).set({ bonusAiFixes: sql`${usage.bonusAiFixes} + ${input.quantity}`, updatedAt: new Date() }).where(eq(usage.workspaceId, workspaceId));
      await addInvoice(tx, workspaceId, `${input.quantity} extra AI fix${input.quantity > 1 ? "es" : ""}`, extraAiFix[currency] * input.quantity, currency);
      return;
    }
    const pack = creditPacks.find((p) => p.id === input.packId);
    if (!pack) throw badRequest("Unknown credit pack.");
    await tx.update(usage).set({ bonusCredits: sql`${usage.bonusCredits} + ${pack.credits}`, updatedAt: new Date() }).where(eq(usage.workspaceId, workspaceId));
    await addInvoice(tx, workspaceId, `${pack.credits} builder credits`, pack.price[currency], currency);
  });
}

export async function listInvoices(db: Db, workspaceId: string) {
  const rows = await db.select().from(invoices).where(eq(invoices.workspaceId, workspaceId)).orderBy(desc(invoices.createdAt)).limit(100);
  // `amount` is what was paid (tax included), as the app shows it.
  return rows.map((i) => ({ id: i.id, number: i.number, item: i.item, date: i.createdAt.toISOString(), amount: i.total ?? i.amount + i.tax, tax: i.tax, currency: i.currency, status: i.status }));
}

export async function getSpendControls(db: Db, workspaceId: string) {
  const sc = await row(db.select().from(spendControls).where(eq(spendControls.workspaceId, workspaceId)));
  return { monthlyCap: sc.monthlyCap, alertAt: sc.alertAt, confirmFrom: sc.confirmFrom };
}

export async function saveSpendControls(db: Db, workspaceId: string, c: { monthlyCap: number | null; alertAt: number | null; confirmFrom: number | null }) {
  await db.update(spendControls).set({ ...c, updatedAt: new Date() }).where(eq(spendControls.workspaceId, workspaceId));
  return getSpendControls(db, workspaceId);
}

export async function getBillingDetails(db: Db, workspaceId: string) {
  const [d] = await db.select().from(billingDetails).where(eq(billingDetails.workspaceId, workspaceId)).limit(1);
  if (!d) return null;
  const { workspaceId: _w, updatedAt: _u, ...rest } = d;
  return Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== null));
}

export async function saveBillingDetails(db: Db, workspaceId: string, d: { name: string; company?: string; gstin?: string; address?: string; city?: string; postalCode?: string; state?: string; country: string }) {
  const india = d.country === "India";
  const values = {
    ...d,
    company: d.company || null,
    gstin: india ? d.gstin || null : null,
    state: india ? d.state || null : null,
    address: d.address || null,
    city: d.city || null,
    postalCode: d.postalCode || null,
    updatedAt: new Date(),
  };
  await db.insert(billingDetails).values({ workspaceId, ...values }).onConflictDoUpdate({ target: billingDetails.workspaceId, set: values });
  return getBillingDetails(db, workspaceId);
}
