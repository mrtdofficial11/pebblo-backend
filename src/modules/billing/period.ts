import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "../../db/client.ts";
import { orders, subscriptions, usage } from "../../db/schema/index.ts";
import { planPrice, plans } from "../../config/plans.ts";
import { enqueue } from "../email/outbox.ts";

export function addMonths(date: Date, months: number) {
  const d = new Date(date);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

export const GRACE_MS = 7 * 86_400_000;
const noPause = { resumePlan: null, resumeCycle: null, pausedUntil: null };
const toFree = { plan: "free" as const, cycle: "monthly" as const, status: "active" as const, cancelReason: null, cancelDetail: null, paidVia: null, graceUntil: null, pendingPlan: null, pendingCycle: null, ...noPause };
/** How long a pause lasts before the workspace simply stays on Free. */
export const PAUSE_MONTHS = 3;

/**
 * Rolls the usage period forward when renewsAt has passed: counters reset, a cancelling plan drops to Free,
 * and a scheduled downgrade (pendingPlan) takes effect.
 *
 * A plan paid through Razorpay or Stripe renews only when the renewal is paid. When its period ends it
 * becomes past_due and keeps working for 7 days (graceUntil); unpaid after that, it drops to Free.
 * Mock-paid plans (development) renew by themselves.
 *
 * With automatic renewal the saved method is charged before the date (payments/autopay.ts). A renewal paid
 * ahead (renewalPaidFor) rolls on as active; one still unpaid becomes past_due like any other, but without
 * the "renewal due" email when an automatic charge was already tried (its own email covers it).
 */
export async function ensureCurrentPeriod(tx: Tx, workspaceId: string, now = new Date()) {
  const [sub] = await tx.select().from(subscriptions).where(eq(subscriptions.workspaceId, workspaceId)).limit(1);
  if (!sub) return sub;

  // Grace ran out without a payment.
  if (sub.status === "past_due" && sub.graceUntil && sub.graceUntil <= now) {
    const [next] = await tx.update(subscriptions).set({ ...toFree, updatedAt: now }).where(eq(subscriptions.workspaceId, workspaceId)).returning();
    if (sub.plan !== "free") await enqueue(tx, workspaceId, `ended-${sub.graceUntil.toISOString()}`, { kind: "plan_ended", plan: plans[sub.plan].name, reason: "unpaid" });
    return next;
  }
  // A pause that ran its 3 months without resuming: the workspace stays on Free.
  if (sub.status === "paused" && sub.pausedUntil && sub.pausedUntil <= now) {
    const [next] = await tx.update(subscriptions).set({ ...toFree, updatedAt: now }).where(eq(subscriptions.workspaceId, workspaceId)).returning();
    if (sub.resumePlan && sub.resumePlan !== "free") await enqueue(tx, workspaceId, `pause-ended-${sub.pausedUntil.toISOString()}`, { kind: "plan_ended", plan: plans[sub.resumePlan].name, reason: "pause_ended" });
    return ensureCurrentPeriod(tx, workspaceId, now);
  }
  if (sub.renewsAt > now) return sub;

  // Paused: when the paid period ends the pause starts (Free limits, nothing charged, the plan remembered);
  // while it lasts, periods roll on monthly like Free.
  if (sub.status === "paused") {
    const back = sub.resumePlan ?? sub.pendingPlan ?? sub.plan;
    if (back !== "free") {
      let start = sub.periodStart;
      let renews = sub.renewsAt;
      while (renews <= now) {
        start = renews;
        renews = addMonths(renews, 1);
      }
      const starting = !sub.resumePlan;
      const [next] = await tx
        .update(subscriptions)
        .set({
          periodStart: start,
          renewsAt: renews,
          ...(starting
            ? { plan: "free" as const, cycle: "monthly" as const, resumePlan: back, resumeCycle: sub.pendingCycle ?? sub.cycle, pausedUntil: addMonths(sub.renewsAt, PAUSE_MONTHS), paidVia: null, graceUntil: null, pendingPlan: null, pendingCycle: null, renewalPaidFor: null }
            : {}),
          updatedAt: now,
        })
        .where(eq(subscriptions.workspaceId, workspaceId))
        .returning();
      await tx.update(usage).set({ creditsUsed: 0, scansUsed: 0, aiFixesUsed: 0, updatedAt: now }).where(eq(usage.workspaceId, workspaceId));
      return next;
    }
  }

  // From the renewal on, the plan is the scheduled one, if any.
  const plan = sub.pendingPlan ?? sub.plan;
  const cycle = sub.pendingCycle ?? sub.cycle;
  const step = cycle === "annual" ? 12 : 1;
  let start = sub.periodStart;
  let renews = sub.renewsAt;
  while (renews <= now) {
    start = renews;
    renews = addMonths(renews, step);
  }
  const graceUntil = new Date(sub.renewsAt.getTime() + GRACE_MS);
  const paidAhead = !!sub.renewalPaidFor && sub.renewalPaidFor >= sub.renewsAt;
  const needsRenewal = sub.paidVia === "gateway" && plan !== "free" && sub.status !== "cancelling" && !paidAhead;
  const ended = sub.status === "cancelling" || plan === "free" || (needsRenewal && graceUntil <= now);
  const [next] = await tx
    .update(subscriptions)
    .set({
      periodStart: start,
      renewsAt: ended ? addMonths(start, 1) : renews,
      ...(ended ? toFree : { plan, cycle, pendingPlan: null, pendingCycle: null, ...(needsRenewal ? { status: "past_due" as const, graceUntil } : {}) }),
      updatedAt: now,
    })
    .where(eq(subscriptions.workspaceId, workspaceId))
    .returning();
  await tx.update(usage).set({ creditsUsed: 0, scansUsed: 0, aiFixesUsed: 0, updatedAt: now }).where(eq(usage.workspaceId, workspaceId));
  if (sub.plan !== "free" && ended && sub.pendingPlan !== "free") {
    await enqueue(tx, workspaceId, `ended-${sub.renewsAt.toISOString()}`, { kind: "plan_ended", plan: plans[sub.plan].name, reason: sub.status === "cancelling" ? "cancelled" : "unpaid" });
  } else if (sub.plan !== "free" && needsRenewal && !ended && !(await autoChargeTried(tx, workspaceId, sub.renewsAt))) {
    await enqueue(tx, workspaceId, graceUntil.toISOString(), { kind: "renewal_due", plan: plans[plan].name, graceUntil: graceUntil.toISOString(), amount: planPrice(plan, cycle, sub.currency), currency: sub.currency });
  }
  return next;
}

async function autoChargeTried(tx: Tx, workspaceId: string, periodEnd: Date) {
  const [o] = await tx
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.workspaceId, workspaceId), eq(orders.auto, true), sql`${orders.purchase}->>'periodEnd' = ${periodEnd.toISOString()}`))
    .limit(1);
  return !!o;
}
