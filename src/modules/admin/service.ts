import { and, count, desc, eq, gte, ilike, inArray, isNotNull, isNull, lt, ne, or, sql, sum, type SQL } from "drizzle-orm";
import {
  adminAudit,
  alertState,
  dbBackups,
  emailOutbox,
  invoices,
  jobLeases,
  loginEvents,
  memberships,
  orders,
  projects,
  recoveryCodes,
  scans,
  sessions,
  sites,
  subscriptions,
  supportTickets,
  usage,
  users,
  waitlist,
  workspaces,
} from "../../db/schema/index.ts";
import { plans, planPrice, type PlanId } from "../../config/plans.ts";
import { badRequest, conflict, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { AppContext, UserRow } from "../../plugins/context.ts";
import { getSubscription, getUsage, subscriptionDto } from "../billing/service.ts";
import { restoreSite, suspendUser, takeDownSite, unsuspendUser } from "../moderation/service.ts";

/**
 * The admin console's reads and actions. Routes (routes.ts) check that the caller is an admin; every change goes
 * through `audit` so there is a permanent record of who did what.
 */

export const PAGE_SIZE = 50;
const DAY = 86_400_000;
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export interface PageOpts {
  page?: number | undefined;
  pageSize?: number | undefined;
}
const paging = (o: PageOpts) => {
  const size = o.pageSize ?? PAGE_SIZE;
  const p = Math.max(1, o.page ?? 1);
  return { size, p, offset: (p - 1) * size };
};
/** A page of a list, with how many there are in all (for "1–50 of 312" and numbered pages). */
const pageOf = <T>(items: T[], total: number, pg: ReturnType<typeof paging>) => ({
  items,
  total,
  page: pg.p,
  pageSize: pg.size,
  pages: Math.max(1, Math.ceil(total / pg.size)),
  more: pg.p * pg.size < total,
});
const countOf = async (q: Promise<{ n: number | string | null }[]>) => Number((await q)[0]?.n ?? 0);

/** People who are active in the workspace (invites not yet accepted don't count). More than one makes it a team. */
const activeMembers = sql<number>`(select count(*) from ${memberships} where ${memberships.workspaceId} = ${workspaces.id} and ${memberships.status} = 'active')`;
/** The person is an active member of at least one workspace with two or more active members. */
const inTeam = sql<boolean>`exists (select 1 from memberships m1 where m1.user_id = ${users.id} and m1.status = 'active' and (select count(*) from memberships m2 where m2.workspace_id = m1.workspace_id and m2.status = 'active') > 1)`;
const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export type Role = "admin" | "support";

/** Support teammates do not see money: revenue, payments and invoices are blanked for them. */
export function forRole<T extends object>(data: T, role: Role): T {
  if (role === "admin") return data;
  const out = { ...data } as Record<string, unknown>;
  for (const k of ["mrr", "revenue30", "failedPayments7"]) if (k in out) out[k] = null;
  for (const k of ["orders", "invoices"]) if (k in out) out[k] = [];
  return out as T;
}

export interface Actor {
  user: Pick<UserRow, "id" | "email">;
  ip?: string | undefined;
}

export async function audit(ctx: AppContext, actor: Actor, action: string, targetType: (typeof adminAudit.$inferInsert)["targetType"], targetId: string, detail: Record<string, unknown> = {}) {
  await ctx.db.insert(adminAudit).values({ id: newId("aud"), actorId: actor.user.id, actorEmail: actor.user.email, action, targetType, targetId, detail, ip: actor.ip ?? null });
}

// ---------- Overview ----------

export async function overview(ctx: AppContext, now = new Date()) {
  const { db } = ctx;
  const d7 = new Date(now.getTime() - 7 * DAY);
  const d30 = new Date(now.getTime() - 30 * DAY);
  const one = async (q: Promise<{ n: number | string | null }[]>) => Number((await q)[0]?.n ?? 0);

  const [usersTotal, users7, users30, suspended, unverified, twoFactor, workspacesTotal, waitlistTotal] = await Promise.all([
    one(db.select({ n: count() }).from(users)),
    one(db.select({ n: count() }).from(users).where(gte(users.createdAt, d7))),
    one(db.select({ n: count() }).from(users).where(gte(users.createdAt, d30))),
    one(db.select({ n: count() }).from(users).where(isNotNull(users.suspendedAt))),
    one(db.select({ n: count() }).from(users).where(eq(users.emailVerified, false))),
    one(db.select({ n: count() }).from(users).where(isNotNull(users.totpEnabledAt))),
    one(db.select({ n: count() }).from(workspaces)),
    one(db.select({ n: count() }).from(waitlist)),
  ]);

  // Paid plans: by plan and status. MRR counts plans someone pays for (not complimentary ones), annual as 1/12.
  const subs = await db
    .select({ plan: subscriptions.plan, cycle: subscriptions.cycle, currency: subscriptions.currency, status: subscriptions.status, paidVia: subscriptions.paidVia })
    .from(subscriptions)
    .where(ne(subscriptions.plan, "free"));
  const byPlan: Record<string, number> = {};
  const mrr = { INR: 0, USD: 0 };
  let complimentary = 0;
  let pastDue = 0;
  for (const s of subs) {
    byPlan[s.plan] = (byPlan[s.plan] ?? 0) + 1;
    if (s.status === "past_due") pastDue++;
    if (!s.paidVia) complimentary++;
    else if (s.status !== "paused") mrr[s.currency] += Math.round(planPrice(s.plan, s.cycle, s.currency) / (s.cycle === "annual" ? 12 : 1));
  }

  const revenue = await db
    .select({ currency: orders.currency, total: sum(orders.total), n: count() })
    .from(orders)
    .where(and(eq(orders.status, "paid"), gte(orders.paidAt, d30), ne(orders.provider, "mock")))
    .groupBy(orders.currency);
  const revenue30 = { INR: 0, USD: 0, payments: 0 };
  for (const r of revenue) {
    revenue30[r.currency] = Number(r.total ?? 0);
    revenue30.payments += Number(r.n);
  }

  const [failedPayments7, projectsTotal, publishedSites, takenDown, scans7, tickets7, ticketsUndelivered, emailWaiting, emailGivenUp, jobsFailing, alertsFiring] = await Promise.all([
    one(db.select({ n: count() }).from(orders).where(and(eq(orders.status, "failed"), gte(orders.createdAt, d7)))),
    one(db.select({ n: count() }).from(projects)),
    one(db.select({ n: count() }).from(sites).where(isNotNull(sites.liveDeployId))),
    one(db.select({ n: count() }).from(projects).where(isNotNull(projects.takenDownAt))),
    one(db.select({ n: count() }).from(scans).where(gte(scans.startedAt, d7))),
    one(db.select({ n: count() }).from(supportTickets).where(gte(supportTickets.createdAt, d7))),
    one(db.select({ n: count() }).from(supportTickets).where(isNull(supportTickets.sentAt))),
    one(db.select({ n: count() }).from(emailOutbox).where(and(isNull(emailOutbox.sentAt), lt(emailOutbox.attempts, 5)))),
    one(db.select({ n: count() }).from(emailOutbox).where(and(isNull(emailOutbox.sentAt), gte(emailOutbox.attempts, 5)))),
    one(db.select({ n: count() }).from(jobLeases).where(sql`${jobLeases.failures} > 0`)),
    one(db.select({ n: count() }).from(alertState).where(eq(alertState.firing, true))),
  ]);
  const [lastBackup] = await db.select().from(dbBackups).orderBy(desc(dbBackups.startedAt)).limit(1);
  const [teamWorkspaces, peopleInTeams] = await Promise.all([
    one(db.select({ n: count() }).from(workspaces).where(sql`${activeMembers} > 1`)),
    one(db.select({ n: count() }).from(users).where(inTeam)),
  ]);

  // Sign-ups per day for the last 30 days (UTC days), oldest first, with zero days filled in.
  const daily = await db
    .select({ day: sql<string>`to_char(${users.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`, n: count() })
    .from(users)
    .where(gte(users.createdAt, d30))
    .groupBy(sql`1`);
  const perDay = new Map(daily.map((d) => [d.day, Number(d.n)]));
  const signups = Array.from({ length: 30 }, (_, i) => {
    const day = new Date(now.getTime() - (29 - i) * DAY).toISOString().slice(0, 10);
    return { day, n: perDay.get(day) ?? 0 };
  });

  return {
    users: { total: usersTotal, new7: users7, new30: users30, suspended, unverified, twoFactor },
    workspaces: workspacesTotal,
    accounts: { teamWorkspaces, individualWorkspaces: workspacesTotal - teamWorkspaces, peopleInTeams, individuals: usersTotal - peopleInTeams },
    waitlist: waitlistTotal,
    plans: { byPlan, complimentary, pastDue, paying: subs.length - complimentary },
    mrr,
    revenue30,
    failedPayments7,
    projects: { total: projectsTotal, published: publishedSites, takenDown },
    scans7,
    support: { last7: tickets7, undelivered: ticketsUndelivered },
    email: { waiting: emailWaiting, givenUp: emailGivenUp },
    jobsFailing,
    alertsFiring,
    lastBackup: lastBackup ? { status: lastBackup.status, at: iso(lastBackup.finishedAt ?? lastBackup.startedAt), bytes: lastBackup.bytes } : null,
    signups,
  };
}

// ---------- Users ----------

export async function listUsers(ctx: AppContext, opts: PageOpts & { q?: string | undefined; filter?: "suspended" | "unverified" | undefined; type?: "individual" | "team" | undefined }) {
  const pg = paging(opts);
  const where: SQL[] = [];
  if (opts.type === "team") where.push(inTeam);
  if (opts.type === "individual") where.push(sql`not ${inTeam}`);
  if (opts.q?.trim()) where.push(or(ilike(users.email, like(opts.q.trim())), ilike(users.name, like(opts.q.trim())), eq(users.id, opts.q.trim()))!);
  if (opts.filter === "suspended") where.push(isNotNull(users.suspendedAt));
  if (opts.filter === "unverified") where.push(eq(users.emailVerified, false));
  const lastActive = ctx.db.select({ userId: sessions.userId, at: sql<Date>`max(${sessions.lastActiveAt})`.as("at") }).from(sessions).groupBy(sessions.userId).as("last_active");
  const cond = where.length ? and(...where) : undefined;
  const [rows, total] = await Promise.all([
    ctx.db
      .select({
        user: users,
        lastActive: lastActive.at,
        team: inTeam,
        workspaces: sql<number>`(select count(*) from ${memberships} where ${memberships.userId} = ${users.id} and ${memberships.status} = 'active')`,
      })
      .from(users)
      .leftJoin(lastActive, eq(lastActive.userId, users.id))
      .where(cond)
      .orderBy(desc(users.createdAt))
      .limit(pg.size)
      .offset(pg.offset),
    countOf(ctx.db.select({ n: count() }).from(users).where(cond)),
  ]);
  return pageOf(
    rows.map((r) => ({
      ...userSummary(r.user),
      lastActive: r.lastActive ? new Date(r.lastActive).toISOString() : null,
      type: r.team ? ("team" as const) : ("individual" as const),
      workspaceCount: Number(r.workspaces ?? 0),
    })),
    total,
    pg,
  );
}

const userSummary = (u: UserRow) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  emailVerified: u.emailVerified,
  twoFactor: !!u.totpEnabledAt,
  suspended: u.suspendedAt ? { at: u.suspendedAt.toISOString(), reason: u.suspendedReason } : null,
  currency: u.currency,
  country: u.onboarding?.country ?? null,
  createdAt: u.createdAt.toISOString(),
});

export async function getUser(ctx: AppContext, id: string) {
  const { db } = ctx;
  const [u] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  if (!u) throw notFound("Account");
  const [ws, sess, logins, recentOrders, auditTrail] = await Promise.all([
    db
      .select({ id: workspaces.id, name: workspaces.name, role: memberships.role, status: memberships.status, plan: subscriptions.plan, planStatus: subscriptions.status, members: activeMembers })
      .from(memberships)
      .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
      .leftJoin(subscriptions, eq(subscriptions.workspaceId, workspaces.id))
      .where(eq(memberships.userId, id)),
    db.select().from(sessions).where(eq(sessions.userId, id)).orderBy(desc(sessions.lastActiveAt)),
    db.select().from(loginEvents).where(eq(loginEvents.userId, id)).orderBy(desc(loginEvents.at)).limit(15),
    db.select().from(orders).where(eq(orders.userId, id)).orderBy(desc(orders.createdAt)).limit(20),
    db.select().from(adminAudit).where(and(eq(adminAudit.targetType, "user"), eq(adminAudit.targetId, id))).orderBy(desc(adminAudit.createdAt)).limit(20),
  ]);
  return {
    ...userSummary(u),
    timeZone: u.timeZone,
    language: u.language,
    onboarding: u.onboarding ?? null,
    hasPassword: !!u.passwordHash,
    workspaces: ws.map((w) => ({ ...w, members: Number(w.members ?? 0), type: Number(w.members ?? 0) > 1 ? ("team" as const) : ("individual" as const) })),
    type: ws.some((w) => w.status === "active" && Number(w.members ?? 0) > 1) ? ("team" as const) : ("individual" as const),
    sessions: sess.map((s) => ({ id: s.id, device: s.device, ip: s.ip, createdAt: iso(s.createdAt), lastActive: iso(s.lastActiveAt), expiresAt: iso(s.expiresAt) })),
    logins: logins.map((l) => ({ device: l.device, ip: l.ip, result: l.result, at: iso(l.at) })),
    orders: recentOrders.map(orderDto),
    audit: auditTrail.map(auditDto),
  };
}

const userById = async (ctx: AppContext, id: string) => {
  const [u] = await ctx.db.select().from(users).where(eq(users.id, id)).limit(1);
  if (!u) throw notFound("Account");
  return u;
};

export async function suspend(ctx: AppContext, actor: Actor, id: string, reason: string, takeDownSites: boolean) {
  const u = await userById(ctx, id);
  if (u.id === actor.user.id) throw badRequest("You cannot suspend your own account.");
  if (ctx.env.ADMIN_EMAILS.includes(u.email)) throw badRequest("Remove this person from ADMIN_EMAILS before suspending them.");
  const { takenDown } = await suspendUser(ctx, u.email, reason, { sites: takeDownSites });
  await audit(ctx, actor, "user.suspend", "user", id, { reason, sites: takenDown });
  return { takenDown };
}

export async function unsuspend(ctx: AppContext, actor: Actor, id: string) {
  const u = await userById(ctx, id);
  await unsuspendUser(ctx, u.email);
  await audit(ctx, actor, "user.unsuspend", "user", id);
}

export async function signOutEverywhere(ctx: AppContext, actor: Actor, id: string) {
  await userById(ctx, id);
  const gone = await ctx.db.delete(sessions).where(eq(sessions.userId, id)).returning({ id: sessions.id });
  await audit(ctx, actor, "user.sign_out", "user", id, { sessions: gone.length });
  return { sessions: gone.length };
}

export async function verifyEmail(ctx: AppContext, actor: Actor, id: string) {
  const u = await userById(ctx, id);
  if (u.emailVerified) throw conflict("This email is already confirmed.");
  await ctx.db.update(users).set({ emailVerified: true, updatedAt: new Date() }).where(eq(users.id, id));
  await audit(ctx, actor, "user.verify_email", "user", id);
}

/** For someone locked out of two-factor sign-in (lost phone and recovery codes). Check who they are first. */
export async function resetTwoFactor(ctx: AppContext, actor: Actor, id: string, reason: string) {
  const u = await userById(ctx, id);
  if (!u.totpEnabledAt && !u.totpPending) throw conflict("Two-factor sign-in is not turned on for this account.");
  await ctx.db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ totpSecret: null, totpPending: null, totpEnabledAt: null, totpLastStep: null, totpFailures: 0, totpLockedUntil: null, updatedAt: new Date() })
      .where(eq(users.id, id));
    await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, id));
    await tx.delete(sessions).where(eq(sessions.userId, id));
  });
  await audit(ctx, actor, "user.reset_2fa", "user", id, { reason });
}

// ---------- Workspaces ----------

export async function listWorkspaces(ctx: AppContext, opts: PageOpts & { q?: string | undefined; plan?: PlanId | undefined; type?: "individual" | "team" | undefined }) {
  const pg = paging(opts);
  const where: SQL[] = [];
  if (opts.type === "team") where.push(sql`${activeMembers} > 1`);
  if (opts.type === "individual") where.push(sql`${activeMembers} <= 1`);
  if (opts.q?.trim()) {
    const q = like(opts.q.trim());
    const byOwner = ctx.db.select({ id: memberships.workspaceId }).from(memberships).where(ilike(memberships.email, q));
    where.push(or(ilike(workspaces.name, q), eq(workspaces.id, opts.q.trim()), inArray(workspaces.id, byOwner))!);
  }
  if (opts.plan === "free") where.push(or(isNull(subscriptions.plan), eq(subscriptions.plan, "free"))!);
  else if (opts.plan) where.push(eq(subscriptions.plan, opts.plan));
  const cond = where.length ? and(...where) : undefined;
  const [rows, total] = await Promise.all([
    ctx.db
      .select({
        w: workspaces,
        s: subscriptions,
        members: activeMembers,
        invited: sql<number>`(select count(*) from ${memberships} where ${memberships.workspaceId} = ${workspaces.id} and ${memberships.status} = 'invited')`,
        projects: sql<number>`(select count(*) from ${projects} where ${projects.workspaceId} = ${workspaces.id})`,
      })
      .from(workspaces)
      .leftJoin(subscriptions, eq(subscriptions.workspaceId, workspaces.id))
      .where(cond)
      .orderBy(desc(workspaces.createdAt))
      .limit(pg.size)
      .offset(pg.offset),
    countOf(ctx.db.select({ n: count() }).from(workspaces).leftJoin(subscriptions, eq(subscriptions.workspaceId, workspaces.id)).where(cond)),
  ]);
  const ids = rows.map((r) => r.w.id);
  const owners = ids.length
    ? await ctx.db.select({ workspaceId: memberships.workspaceId, email: memberships.email }).from(memberships).where(and(inArray(memberships.workspaceId, ids), eq(memberships.role, "owner")))
    : [];
  return pageOf(
    rows.map((r) => ({
      id: r.w.id,
      name: r.w.name,
      type: Number(r.members ?? 0) > 1 ? ("team" as const) : ("individual" as const),
      invited: Number(r.invited ?? 0),
      createdAt: r.w.createdAt.toISOString(),
      plan: r.s?.plan ?? "free",
      cycle: r.s?.cycle ?? "monthly",
      currency: r.s?.currency ?? "INR",
      status: r.s?.status ?? "active",
      complimentary: !!r.s && r.s.plan !== "free" && !r.s.paidVia,
      members: Number(r.members ?? 0),
      projects: Number(r.projects ?? 0),
      owner: owners.find((o) => o.workspaceId === r.w.id)?.email ?? null,
    })),
    total,
    pg,
  );
}

export async function getWorkspace(ctx: AppContext, id: string) {
  const { db } = ctx;
  const [w] = await db.select().from(workspaces).where(eq(workspaces.id, id)).limit(1);
  if (!w) throw notFound("Workspace");
  const sub = await getSubscription(db, id);
  const [u] = await db.select().from(usage).where(eq(usage.workspaceId, id)).limit(1);
  const [members, projectRows, recentOrders, invoiceRows, auditTrail] = await Promise.all([
    db
      .select({ id: memberships.id, userId: memberships.userId, email: memberships.email, role: memberships.role, status: memberships.status, name: users.name })
      .from(memberships)
      .leftJoin(users, eq(users.id, memberships.userId))
      .where(eq(memberships.workspaceId, id)),
    db.select().from(projects).where(eq(projects.workspaceId, id)).orderBy(desc(projects.updatedAt)),
    db.select().from(orders).where(eq(orders.workspaceId, id)).orderBy(desc(orders.createdAt)).limit(30),
    db.select().from(invoices).where(eq(invoices.workspaceId, id)).orderBy(desc(invoices.createdAt)).limit(30),
    db.select().from(adminAudit).where(and(eq(adminAudit.targetType, "workspace"), eq(adminAudit.targetId, id))).orderBy(desc(adminAudit.createdAt)).limit(20),
  ]);
  return {
    id: w.id,
    name: w.name,
    aiPaused: w.aiPausedAt ? { at: w.aiPausedAt.toISOString(), reason: w.aiPausedReason } : null,
    createdAt: w.createdAt.toISOString(),
    subscription: { ...subscriptionDto(sub), paidVia: sub.paidVia, complimentary: sub.plan !== "free" && !sub.paidVia, periodStart: sub.periodStart.toISOString() },
    usage: await getUsage(db, id),
    bonus: { credits: u?.bonusCredits ?? 0, aiFixes: u?.bonusAiFixes ?? 0 },
    members,
    projects: projectRows.map((p) => ({
      id: p.id,
      name: p.name,
      status: p.status,
      source: p.source,
      liveUrl: p.liveUrl,
      score: p.latestScore,
      takenDown: p.takenDownAt ? { at: p.takenDownAt.toISOString(), reason: p.takenDownReason } : null,
      updatedAt: p.updatedAt.toISOString(),
    })),
    orders: recentOrders.map(orderDto),
    invoices: invoiceRows.map(invoiceDto),
    audit: auditTrail.map(auditDto),
  };
}

/** Free credits or AI fixes, added to the bought balance (they last until used, like a credit pack). */
export async function grant(ctx: AppContext, actor: Actor, id: string, g: { credits: number; aiFixes: number; reason: string }) {
  if (g.credits <= 0 && g.aiFixes <= 0) throw badRequest("Give at least one credit or AI fix.");
  const [w] = await ctx.db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, id)).limit(1);
  if (!w) throw notFound("Workspace");
  await getUsage(ctx.db, id); // makes sure the usage row exists
  await ctx.db
    .update(usage)
    .set({ bonusCredits: sql`${usage.bonusCredits} + ${g.credits}`, bonusAiFixes: sql`${usage.bonusAiFixes} + ${g.aiFixes}`, updatedAt: new Date() })
    .where(eq(usage.workspaceId, id));
  await audit(ctx, actor, "workspace.grant", "workspace", id, g);
}

/**
 * A free plan until a date: no payment, no renewal. On that date it ends and the workspace moves to Free (the owners get
 * the usual "plan ended" email). Not allowed over a plan someone is paying for.
 */
export async function setComplimentaryPlan(ctx: AppContext, actor: Actor, id: string, c: { plan: Exclude<PlanId, "free">; until: Date; reason: string }) {
  const now = new Date();
  if (c.until.getTime() < now.getTime() + DAY) throw badRequest("Choose an end date at least a day from now.");
  if (c.until.getTime() > now.getTime() + 2 * 366 * DAY) throw badRequest("Choose an end date within two years.");
  const sub = await getSubscription(ctx.db, id);
  if (sub.plan !== "free" && sub.paidVia && sub.status !== "past_due") {
    throw conflict("This workspace pays for its plan. Wait until it ends or is cancelled, or give credits instead.");
  }
  const [members] = await ctx.db.select({ n: count() }).from(memberships).where(eq(memberships.workspaceId, id));
  if ((members?.n ?? 0) > plans[c.plan].limits.seats) throw conflict(`${plans[c.plan].name} has ${plans[c.plan].limits.seats} seat(s); this workspace has more members.`);
  await ctx.db
    .update(subscriptions)
    .set({
      plan: c.plan,
      cycle: "monthly",
      status: "cancelling",
      paidVia: null,
      graceUntil: null,
      cancelReason: "Complimentary plan from Pebblo",
      cancelDetail: c.reason,
      pendingPlan: null,
      pendingCycle: null,
      resumePlan: null,
      resumeCycle: null,
      pausedUntil: null,
      renewalPaidFor: null,
      periodStart: now,
      renewsAt: c.until,
      updatedAt: now,
    })
    .where(eq(subscriptions.workspaceId, id));
  await audit(ctx, actor, "workspace.comp_plan", "workspace", id, { plan: c.plan, until: c.until.toISOString(), reason: c.reason, previous: sub.plan });
}

/** Ends a complimentary plan now (back to Free). Paid plans are left alone. */
export async function endComplimentaryPlan(ctx: AppContext, actor: Actor, id: string) {
  const sub = await getSubscription(ctx.db, id);
  if (sub.plan === "free" || sub.paidVia) throw conflict("This workspace has no complimentary plan.");
  const now = new Date();
  await ctx.db
    .update(subscriptions)
    .set({ plan: "free", cycle: "monthly", status: "active", cancelReason: null, cancelDetail: null, periodStart: now, renewsAt: new Date(now.getTime() + 30 * DAY), updatedAt: now })
    .where(eq(subscriptions.workspaceId, id));
  await audit(ctx, actor, "workspace.end_comp_plan", "workspace", id, { plan: sub.plan });
}

// ---------- Payments ----------

const orderDto = (o: typeof orders.$inferSelect) => ({
  id: o.id,
  workspaceId: o.workspaceId,
  userId: o.userId,
  item: o.item,
  currency: o.currency,
  amount: o.amount,
  tax: o.tax,
  total: o.total,
  provider: o.provider,
  providerPaymentId: o.providerPaymentId,
  status: o.status,
  failureReason: o.failureReason,
  auto: o.auto,
  invoiceId: o.invoiceId,
  createdAt: o.createdAt.toISOString(),
  paidAt: iso(o.paidAt),
});

const invoiceDto = (i: typeof invoices.$inferSelect) => ({
  id: i.id,
  number: i.number,
  item: i.item,
  amount: i.amount,
  tax: i.tax,
  total: i.total ?? i.amount,
  currency: i.currency,
  status: i.status,
  createdAt: i.createdAt.toISOString(),
});

export async function listOrders(ctx: AppContext, opts: PageOpts & { status?: (typeof orders.$inferSelect)["status"] | undefined; q?: string | undefined }) {
  const pg = paging(opts);
  const where: SQL[] = [];
  if (opts.status) where.push(eq(orders.status, opts.status));
  if (opts.q?.trim()) {
    const q = opts.q.trim();
    where.push(or(eq(orders.id, q), eq(orders.providerPaymentId, q), eq(orders.providerOrderId, q), ilike(users.email, like(q)), ilike(workspaces.name, like(q)))!);
  }
  const cond = where.length ? and(...where) : undefined;
  const [rows, total] = await Promise.all([
    ctx.db
      .select({ o: orders, email: users.email, workspace: workspaces.name })
      .from(orders)
      .leftJoin(users, eq(users.id, orders.userId))
      .leftJoin(workspaces, eq(workspaces.id, orders.workspaceId))
      .where(cond)
      .orderBy(desc(orders.createdAt))
      .limit(pg.size)
      .offset(pg.offset),
    countOf(ctx.db.select({ n: count() }).from(orders).leftJoin(users, eq(users.id, orders.userId)).leftJoin(workspaces, eq(workspaces.id, orders.workspaceId)).where(cond)),
  ]);
  return pageOf(rows.map((r) => ({ ...orderDto(r.o), email: r.email, workspace: r.workspace })), total, pg);
}

export async function invoiceWorkspace(ctx: AppContext, invoiceId: string) {
  const [i] = await ctx.db.select({ workspaceId: invoices.workspaceId }).from(invoices).where(eq(invoices.id, invoiceId)).limit(1);
  if (!i?.workspaceId) throw notFound("Invoice");
  return i.workspaceId;
}

// ---------- Sites ----------

export async function listSites(ctx: AppContext, opts: PageOpts & { q?: string | undefined; filter?: "taken_down" | undefined }) {
  const pg = paging(opts);
  const where: SQL[] = [or(isNotNull(projects.liveUrl), isNotNull(projects.takenDownAt))!];
  if (opts.q?.trim()) where.push(or(ilike(projects.name, like(opts.q.trim())), ilike(projects.liveUrl, like(opts.q.trim())), eq(projects.id, opts.q.trim()))!);
  if (opts.filter === "taken_down") where.push(isNotNull(projects.takenDownAt));
  const [rows, total] = await Promise.all([
    ctx.db
      .select({ p: projects, workspace: workspaces.name })
      .from(projects)
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(and(...where))
      .orderBy(desc(projects.updatedAt))
      .limit(pg.size)
      .offset(pg.offset),
    countOf(ctx.db.select({ n: count() }).from(projects).where(and(...where))),
  ]);
  return pageOf(
    rows.map((r) => ({
      id: r.p.id,
      name: r.p.name,
      liveUrl: r.p.liveUrl,
      workspaceId: r.p.workspaceId,
      workspace: r.workspace,
      score: r.p.latestScore,
      takenDown: r.p.takenDownAt ? { at: r.p.takenDownAt.toISOString(), reason: r.p.takenDownReason } : null,
      updatedAt: r.p.updatedAt.toISOString(),
    })),
    total,
    pg,
  );
}

export async function takeDown(ctx: AppContext, actor: Actor, projectId: string, reason: string, notify: boolean) {
  const found = await takeDownSite(ctx, projectId, reason, { notify });
  await audit(ctx, actor, "site.take_down", "site", found.project.id, { reason, notify, url: found.project.liveUrl });
}

export async function restore(ctx: AppContext, actor: Actor, projectId: string) {
  const found = await restoreSite(ctx, projectId);
  await audit(ctx, actor, "site.restore", "site", found.project.id, { url: found.project.liveUrl });
}

// ---------- Support ----------

export async function listTickets(ctx: AppContext, opts: PageOpts & { q?: string | undefined }) {
  const pg = paging(opts);
  const where = opts.q?.trim()
    ? or(ilike(supportTickets.email, like(opts.q.trim())), ilike(supportTickets.subject, like(opts.q.trim())), eq(supportTickets.reference, opts.q.trim().toUpperCase()))
    : undefined;
  const [rows, total] = await Promise.all([
    ctx.db.select().from(supportTickets).where(where).orderBy(desc(supportTickets.createdAt)).limit(pg.size).offset(pg.offset),
    countOf(ctx.db.select({ n: count() }).from(supportTickets).where(where)),
  ]);
  return pageOf(
    rows.map((t) => ({
      id: t.id,
      reference: t.reference,
      userId: t.userId,
      workspaceId: t.workspaceId,
      email: t.email,
      name: t.name,
      subject: t.subject,
      message: t.message,
      createdAt: t.createdAt.toISOString(),
      delivered: !!t.sentAt,
      attempts: t.attempts,
      lastError: t.lastError,
    })),
    total,
    pg,
  );
}

// ---------- System ----------

export async function system(ctx: AppContext) {
  const { db, env } = ctx;
  const [jobs, backups, alerts, stuckEmails] = await Promise.all([
    db.select().from(jobLeases).orderBy(jobLeases.name),
    db.select().from(dbBackups).orderBy(desc(dbBackups.startedAt)).limit(10),
    db.select().from(alertState).orderBy(desc(alertState.since)),
    db.select().from(emailOutbox).where(and(isNull(emailOutbox.sentAt), gte(emailOutbox.attempts, 1))).orderBy(desc(emailOutbox.createdAt)).limit(30),
  ]);
  return {
    release: env.RELEASE ?? null,
    environment: env.NODE_ENV,
    node: process.version,
    uptimeSeconds: Math.round(process.uptime()),
    providers: {
      payments: env.PAYMENTS_PROVIDER,
      razorpay: !!env.RAZORPAY_KEY_ID,
      razorpayLive: !!env.RAZORPAY_KEY_ID?.startsWith("rzp_live_"),
      stripe: !!env.STRIPE_SECRET_KEY,
      mail: env.MAIL_DRIVER,
      storage: env.STORAGE_DRIVER,
      ai: env.AI_PROVIDER,
      backups: env.BACKUPS,
      gstPercent: env.GST_PERCENT,
      sentry: !!env.SENTRY_DSN,
    },
    jobs: jobs.map((j) => ({ name: j.name, lastSuccessAt: iso(j.lastSuccessAt), lastFailureAt: iso(j.lastFailureAt), failures: j.failures, lastError: j.lastError })),
    backups: backups.map((b) => ({ id: b.id, status: b.status, bytes: b.bytes, error: b.error, startedAt: iso(b.startedAt), finishedAt: iso(b.finishedAt) })),
    alerts: alerts.map((a) => ({ key: a.key, firing: a.firing, summary: a.summary, since: iso(a.since) })),
    emails: stuckEmails.map((e) => ({ id: e.id, kind: e.kind, workspaceId: e.workspaceId, attempts: e.attempts, lastError: e.lastError, createdAt: iso(e.createdAt), givenUp: e.attempts >= 5 })),
  };
}

/** Sends a stuck email again on the next run of the email job. */
export async function retryEmail(ctx: AppContext, actor: Actor, id: string) {
  const [e] = await ctx.db
    .update(emailOutbox)
    .set({ attempts: 0, claimedAt: null, lastError: null })
    .where(and(eq(emailOutbox.id, id), isNull(emailOutbox.sentAt)))
    .returning({ id: emailOutbox.id, kind: emailOutbox.kind });
  if (!e) throw notFound("Unsent email");
  await audit(ctx, actor, "email.retry", "email", id, { kind: e.kind });
}

// ---------- Audit ----------

const auditDto = (a: typeof adminAudit.$inferSelect) => ({
  id: a.id,
  actorEmail: a.actorEmail,
  action: a.action,
  targetType: a.targetType,
  targetId: a.targetId,
  detail: a.detail,
  ip: a.ip,
  at: a.createdAt.toISOString(),
});

export async function listAudit(ctx: AppContext, opts: PageOpts) {
  const pg = paging(opts);
  const [rows, total] = await Promise.all([
    ctx.db.select().from(adminAudit).orderBy(desc(adminAudit.createdAt)).limit(pg.size).offset(pg.offset),
    countOf(ctx.db.select({ n: count() }).from(adminAudit)),
  ]);
  return pageOf(rows.map(auditDto), total, pg);
}
