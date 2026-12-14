import { and, asc, count, eq, ne, sql } from "drizzle-orm";
import { emails } from "../email/templates.ts";
import type { AppContext } from "../../plugins/context.ts";
import { invoices, memberships, notifications, users, workspaces } from "../../db/schema/index.ts";
import { removeAutopay } from "../payments/autopay.ts";
import { createPersonalWorkspace } from "./bootstrap.ts";
import type { Role } from "../../db/schema/workspaces.ts";
import { plans } from "../../config/plans.ts";
import { badRequest, conflict, forbidden, limitReached, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { getSubscription } from "../billing/service.ts";

export async function listForUser(ctx: AppContext, userId: string) {
  return ctx.db
    .select({ id: workspaces.id, name: workspaces.name, role: memberships.role })
    .from(memberships)
    .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
    .where(and(eq(memberships.userId, userId), eq(memberships.status, "active")))
    .orderBy(asc(memberships.createdAt));
}

export async function rename(ctx: AppContext, workspaceId: string, name: string) {
  const [w] = await ctx.db.update(workspaces).set({ name, updatedAt: new Date() }).where(eq(workspaces.id, workspaceId)).returning();
  return { id: w!.id, name: w!.name };
}

/** Members and invites in the frontend's `TeamMember` shape. */
export async function members(ctx: AppContext, workspaceId: string) {
  const rows = await ctx.db
    .select({ m: memberships, name: users.name })
    .from(memberships)
    .leftJoin(users, eq(users.id, memberships.userId))
    .where(eq(memberships.workspaceId, workspaceId))
    .orderBy(asc(memberships.createdAt));
  return rows.map(({ m, name }) => ({
    id: m.id,
    name: name ?? m.email.split("@")[0]!,
    email: m.email,
    role: m.role,
    status: m.status,
    ...(m.invitedAt ? { invitedAt: m.invitedAt.toISOString() } : {}),
  }));
}

async function sendInviteEmail(ctx: AppContext, workspaceId: string, email: string, inviterName: string, role: string) {
  const [w] = await ctx.db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
  const link = `${ctx.env.APP_ORIGIN[0]}/app/signup?email=${encodeURIComponent(email)}`;
  await ctx.mailer.send({ to: email, tag: "invite", ...emails.invite({ inviter: inviterName, workspace: w?.name ?? "their workspace", role, link }) });
}

export async function invite(ctx: AppContext, workspaceId: string, inviter: { id: string; name: string }, email: string, role: Exclude<Role, "owner">) {
  const sub = await getSubscription(ctx.db, workspaceId);
  const [c] = await ctx.db.select({ n: count() }).from(memberships).where(eq(memberships.workspaceId, workspaceId));
  const seats = plans[sub.plan].limits.seats;
  if ((c?.n ?? 0) >= seats) throw limitReached(`Your plan has ${seats} seat${seats > 1 ? "s" : ""}, and all are used. Upgrade to add people.`);
  const [existing] = await ctx.db.select({ id: memberships.id }).from(memberships).where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.email, email))).limit(1);
  if (existing) throw conflict("This person is already a member or has an invite.");
  await ctx.db.insert(memberships).values({ id: newId("mem"), workspaceId, email, role, status: "invited", invitedBy: inviter.id, invitedAt: new Date() });
  await sendInviteEmail(ctx, workspaceId, email, inviter.name, role);
}

async function getMember(ctx: AppContext, workspaceId: string, memberId: string) {
  const [m] = await ctx.db.select().from(memberships).where(and(eq(memberships.id, memberId), eq(memberships.workspaceId, workspaceId))).limit(1);
  if (!m) throw notFound("Member");
  return m;
}

export async function resendInvite(ctx: AppContext, workspaceId: string, memberId: string, inviterName: string) {
  const m = await getMember(ctx, workspaceId, memberId);
  if (m.status !== "invited") throw badRequest("This person has already joined.");
  await ctx.db.update(memberships).set({ invitedAt: new Date() }).where(eq(memberships.id, m.id));
  await sendInviteEmail(ctx, workspaceId, m.email, inviterName, m.role);
}

export async function changeRole(ctx: AppContext, workspaceId: string, memberId: string, role: Exclude<Role, "owner">, actorRole: Role) {
  const m = await getMember(ctx, workspaceId, memberId);
  if (m.role === "owner") throw forbidden("The owner's role cannot be changed.");
  if (actorRole === "admin" && (m.role === "admin" || role === "admin")) throw forbidden("Only the owner can add or change admins.");
  await ctx.db.update(memberships).set({ role }).where(eq(memberships.id, m.id));
  if (m.userId && m.role !== role) {
    const can = { admin: "manage the team, billing and every project", editor: "build, check and publish projects", viewer: "view projects and reports" }[role];
    await ctx.db
      .insert(notifications)
      .values({ id: newId("ntf"), userId: m.userId, workspaceId, kind: "team", key: `role:${m.id}:${Date.now()}`, href: "/app/settings?tab=team", text: `Your role is now ${role}: you can ${can}.` })
      .onConflictDoNothing();
  }
}

export async function removeMember(ctx: AppContext, workspaceId: string, memberId: string, actorRole: Role) {
  const m = await getMember(ctx, workspaceId, memberId);
  if (m.role === "owner") throw forbidden("The owner cannot be removed.");
  if (actorRole === "admin" && m.role === "admin") throw forbidden("Only the owner can remove admins.");
  await ctx.db.delete(memberships).where(eq(memberships.id, m.id));
}

/**
 * Deletes a workspace and everything in it: projects, versions, reports, live sites, invites, the plan.
 * Automatic renewal is cancelled at Razorpay or Stripe first, so nothing is charged afterwards. Invoices are
 * kept (detached) for tax records, and stored files are removed by the storage clean-up job once unused.
 * The other members get an email. Returns the workspace the actor lands in, making a fresh one if it was their
 * last (unless leaveEmpty, used when the whole account is being deleted).
 */
export async function deleteWorkspace(
  ctx: AppContext,
  workspaceId: string,
  actor: { id: string; name: string; email: string; currency: "INR" | "USD" },
  opts: { leaveEmpty?: boolean } = {},
) {
  const [ws] = await ctx.db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
  if (!ws) throw notFound("Workspace");
  await removeAutopay(ctx, workspaceId);
  const others = await ctx.db
    .select({ email: users.email, name: users.name })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.status, "active"), ne(memberships.userId, actor.id)));
  // Invoices outlive the workspace: make sure each keeps who it was billed to.
  await ctx.db
    .update(invoices)
    .set({ billedTo: sql`coalesce(${invoices.billedTo}, '{}'::jsonb) || jsonb_build_object('workspace', ${ws.name}::text)` })
    .where(eq(invoices.workspaceId, workspaceId));
  const next = await ctx.db.transaction(async (tx) => {
    await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
    const [still] = await tx
      .select({ id: memberships.workspaceId })
      .from(memberships)
      .where(and(eq(memberships.userId, actor.id), eq(memberships.status, "active")))
      .orderBy(asc(memberships.createdAt))
      .limit(1);
    if (still || opts.leaveEmpty) return still?.id ?? null;
    return createPersonalWorkspace(tx, actor);
  });
  ctx.log.info({ workspaceId, by: actor.id }, "workspace deleted");
  for (const o of others) await ctx.mailer.send({ to: o.email, tag: "workspace_deleted", ...emails.workspaceDeleted({ name: o.name, workspace: ws.name, by: actor.name }) });
  return { workspaceId: next };
}
