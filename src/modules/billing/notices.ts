import { and, eq, gt, lte, ne, or } from "drizzle-orm";
import { subscriptions } from "../../db/schema/index.ts";
import { planPrice, plans } from "../../config/plans.ts";
import type { AppContext } from "../../plugins/context.ts";
import { dispatchNotices } from "../email/dispatch.ts";
import { enqueue } from "../email/outbox.ts";
import { ensureCurrentPeriod } from "./period.ts";
import { autopayCovers, runAutopay } from "../payments/autopay.ts";
import { taxOn } from "../payments/service.ts";

const REMIND_BEFORE_MS = 3 * 86_400_000;

/**
 * Runs every few minutes:
 * 0. Charges saved methods for renewals that are due (automatic renewal), before periods roll.
 * 1. Moves ended periods forward even for workspaces nobody has opened (past due, drop to Free), which
 *    queues "renewal due" and "plan ended" emails.
 * 2. Queues a reminder 3 days before a gateway-paid plan's renewal date.
 * 3. Sends whatever is queued.
 */
export async function runBillingJobs(ctx: AppContext, now = new Date()) {
  await runAutopay(ctx, now);
  const ended = await ctx.db
    .select({ workspaceId: subscriptions.workspaceId })
    .from(subscriptions)
    .where(or(lte(subscriptions.renewsAt, now), and(eq(subscriptions.status, "past_due"), lte(subscriptions.graceUntil, now))))
    .limit(500);
  for (const { workspaceId } of ended) {
    await ctx.db.transaction((tx) => ensureCurrentPeriod(tx, workspaceId, now)).catch((err) => ctx.log.error({ err, workspaceId }, "could not roll the billing period"));
  }

  const soon = await ctx.db
    .select()
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.status, "active"),
        ne(subscriptions.plan, "free"),
        gt(subscriptions.renewsAt, now),
        lte(subscriptions.renewsAt, new Date(now.getTime() + REMIND_BEFORE_MS)),
      ),
    );
  for (const s of soon) {
    if (s.plan === "free" || (s.renewalPaidFor && s.renewalPaidFor >= s.renewsAt)) continue;
    const method = await autopayCovers(ctx, ctx.db, s);
    if (s.paidVia !== "gateway" && !method) continue;
    const plan = s.pendingPlan ?? s.plan;
    if (plan === "free") continue;
    const amount = planPrice(plan, s.pendingCycle ?? s.cycle, s.currency);
    await enqueue(ctx.db, s.workspaceId, s.renewsAt.toISOString(), {
      kind: "renewal_soon",
      plan: plans[plan].name,
      renewsAt: s.renewsAt.toISOString(),
      amount,
      currency: s.currency,
      ...(method ? { method: method.label ?? "your saved payment method", total: amount + taxOn(ctx, amount, s.currency) } : {}),
    });
  }
  return dispatchNotices(ctx, now);
}
