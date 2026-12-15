import { and, asc, eq, isNull } from "drizzle-orm";
import type { Db, Tx } from "../../db/client.ts";
import { memberships, spendControls, subscriptions, usage, workspaces } from "../../db/schema/index.ts";
import { AppError } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { addMonths } from "../billing/period.ts";

/** Every new account gets its own workspace on the Free plan, with usage and default spending controls. */
export async function createPersonalWorkspace(tx: Tx, user: { id: string; name: string; email: string; currency: "INR" | "USD" }) {
  const id = newId("ws");
  const now = new Date();
  const first = user.name.trim().split(/\s+/)[0] || "My";
  await tx.insert(workspaces).values({ id, name: `${first}'s workspace` });
  await tx.insert(memberships).values({ id: newId("mem"), workspaceId: id, userId: user.id, email: user.email, role: "owner", status: "active" });
  await tx.insert(subscriptions).values({ workspaceId: id, currency: user.currency, periodStart: now, renewsAt: addMonths(now, 1) });
  await tx.insert(usage).values({ workspaceId: id });
  await tx.insert(spendControls).values({ workspaceId: id, monthlyCap: null, alertAt: 80, confirmFrom: null });
  return id;
}

/** Pending invites for this email become active memberships once the person has an account. */
export async function acceptInvites(tx: Tx, user: { id: string; email: string }) {
  await tx
    .update(memberships)
    .set({ userId: user.id, status: "active" })
    .where(and(eq(memberships.email, user.email), eq(memberships.status, "invited"), isNull(memberships.userId)));
}

/** The workspace a user lands in: the oldest one they are an active member of. */
export async function firstWorkspaceId(db: Db, userId: string) {
  const [m] = await db
    .select({ id: memberships.workspaceId })
    .from(memberships)
    .where(and(eq(memberships.userId, userId), eq(memberships.status, "active")))
    .orderBy(asc(memberships.createdAt))
    .limit(1);
  if (!m) throw new Error(`User ${userId} has no workspace`);
  return m.id;
}

/** Refuses AI work (builder, AI fixes) in a workspace an admin has paused it for. */
export async function assertAiAllowed(db: Db, workspaceId: string) {
  const [w] = await db.select({ at: workspaces.aiPausedAt }).from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
  if (w?.at) throw new AppError(403, "ai_paused", "AI is paused for this workspace. Contact Pebblo support to turn it back on.");
}
