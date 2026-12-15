import { and, count, desc, eq, gte, ilike, inArray, isNotNull, isNull, lt, max, ne, or, sql, sum, type SQL } from "drizzle-orm";
import { aiCostUsd } from "../../config/ai-prices.ts";
import { planPrice, plans, type PlanId } from "../../config/plans.ts";
import {
  aiRuns,
  announcementDeliveries,
  announcements,
  fixes,
  findings,
  invoices,
  memberships,
  orders,
  projects,
  scans,
  subscriptions,
  supportTickets,
  users,
  waitlist,
  workspaces,
  type AnnouncementAudience,
} from "../../db/schema/index.ts";
import { badRequest, conflict, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { AppContext } from "../../plugins/context.ts";
import { exportData } from "../account/export.ts";
import { deleteAccount } from "../account/service.ts";
import { changePlan, getSubscription, isDowngrade, setStatus, subscriptionDto } from "../billing/service.ts";
import { emails } from "../email/templates.ts";
import { audit, type Actor, type PageOpts } from "./service.ts";

const DAY = 86_400_000;
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const n = (v: unknown) => Number(v ?? 0);
const round = (v: number, dp = 2) => Math.round(v * 10 ** dp) / 10 ** dp;
const paging = (o: PageOpts) => {
  const size = o.pageSize ?? 50;
  const p = Math.max(1, o.page ?? 1);
  return { size, p, offset: (p - 1) * size };
};
const pageOf = <T>(items: T[], total: number, pg: ReturnType<typeof paging>) => ({
  items,
  total,
  page: pg.p,
  pageSize: pg.size,
  pages: Math.max(1, Math.ceil(total / pg.size)),
  more: pg.p * pg.size < total,
});

/** A CSV cell: quoted, with formula characters neutralised so a spreadsheet never runs a customer's text. */
export function csvCell(v: unknown) {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}
export const toCsv = (rows: unknown[][]) => "﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";

// ---------- 1. AI usage and cost ----------

type TokenRow = { key: string; model: string | null; input: unknown; output: unknown; runs: unknown };
const addCost = <K extends string>(into: Map<K, { usd: number; runs: number; input: number; output: number }>, key: K, r: TokenRow) => {
  const cur = into.get(key) ?? { usd: 0, runs: 0, input: 0, output: 0 };
  cur.usd += aiCostUsd(r.model, n(r.input), n(r.output));
  cur.runs += n(r.runs);
  cur.input += n(r.input);
  cur.output += n(r.output);
  into.set(key, cur);
};

/** Token totals from builder runs and AI fixes, grouped by `key` and model. */
async function tokenRows(ctx: AppContext, key: "day" | "workspace", since: Date, until?: Date) {
  const runKey = key === "day" ? sql<string>`to_char(${aiRuns.createdAt} at time zone 'UTC', 'YYYY-MM-DD')` : sql<string>`${aiRuns.workspaceId}`;
  const fixKey = key === "day" ? sql<string>`to_char(${fixes.createdAt} at time zone 'UTC', 'YYYY-MM-DD')` : sql<string>`${fixes.workspaceId}`;
  const [a, b] = await Promise.all([
    ctx.db
      .select({ key: runKey, model: aiRuns.model, input: sum(aiRuns.inputTokens), output: sum(aiRuns.outputTokens), runs: count() })
      .from(aiRuns)
      .where(and(gte(aiRuns.createdAt, since), until ? lt(aiRuns.createdAt, until) : undefined))
      .groupBy(sql`1`, aiRuns.model),
    ctx.db
      .select({ key: fixKey, model: fixes.model, input: sum(fixes.inputTokens), output: sum(fixes.outputTokens), runs: count() })
      .from(fixes)
      .where(and(gte(fixes.createdAt, since), until ? lt(fixes.createdAt, until) : undefined))
      .groupBy(sql`1`, fixes.model),
  ]);
  return [...a, ...b] as TokenRow[];
}

export async function aiUsage(ctx: AppContext, opts: { days?: number | undefined }, now = new Date()) {
  const days = opts.days ?? 30;
  const since = new Date(now.getTime() - days * DAY);
  const [daily, byWs, last24, prior7] = await Promise.all([
    tokenRows(ctx, "day", since),
    tokenRows(ctx, "workspace", since),
    tokenRows(ctx, "workspace", new Date(now.getTime() - DAY)),
    tokenRows(ctx, "workspace", new Date(now.getTime() - 8 * DAY), new Date(now.getTime() - DAY)),
  ]);

  const perDay = new Map<string, { usd: number; runs: number; input: number; output: number }>();
  const perModel = new Map<string, { usd: number; runs: number; input: number; output: number }>();
  for (const r of daily) {
    addCost(perDay, r.key, r);
    addCost(perModel, r.model ?? "unknown", r);
  }
  const series = Array.from({ length: days }, (_, i) => {
    const day = new Date(now.getTime() - (days - 1 - i) * DAY).toISOString().slice(0, 10);
    const d = perDay.get(day);
    return { day, usd: round(d?.usd ?? 0), runs: d?.runs ?? 0 };
  });

  const perWs = new Map<string, { usd: number; runs: number; input: number; output: number }>();
  for (const r of byWs) addCost(perWs, r.key, r);
  const recent = new Map<string, { usd: number; runs: number; input: number; output: number }>();
  for (const r of last24) addCost(recent, r.key, r);
  const before = new Map<string, { usd: number; runs: number; input: number; output: number }>();
  for (const r of prior7) addCost(before, r.key, r);

  const ids = [...new Set([...perWs.keys(), ...recent.keys()])];
  const info = ids.length
    ? await ctx.db
        .select({ id: workspaces.id, name: workspaces.name, pausedAt: workspaces.aiPausedAt, pausedReason: workspaces.aiPausedReason, plan: subscriptions.plan })
        .from(workspaces)
        .leftJoin(subscriptions, eq(subscriptions.workspaceId, workspaces.id))
        .where(inArray(workspaces.id, ids))
    : [];
  const describe = (id: string) => {
    const w = info.find((x) => x.id === id);
    return { id, name: w?.name ?? "(deleted)", plan: (w?.plan ?? "free") as PlanId, paused: w?.pausedAt ? { at: w.pausedAt.toISOString(), reason: w.pausedReason } : null };
  };

  const top = [...perWs.entries()]
    .sort((a, b) => b[1].usd - a[1].usd)
    .slice(0, 25)
    .map(([id, c]) => ({ ...describe(id), usd: round(c.usd), runs: c.runs, inputTokens: c.input, outputTokens: c.output, last24Usd: round(recent.get(id)?.usd ?? 0) }));

  // A sudden jump: the last 24 hours cost at least $1 and three times the daily average of the week before.
  const spikes = [...recent.entries()]
    .map(([id, c]) => ({ id, usd: c.usd, avg: (before.get(id)?.usd ?? 0) / 7, runs: c.runs }))
    .filter((x) => x.usd >= 1 && x.usd >= 3 * x.avg)
    .sort((a, b) => b.usd - a.usd)
    .map((x) => ({ ...describe(x.id), last24Usd: round(x.usd), dailyAverageUsd: round(x.avg), runs: x.runs }));

  const total = [...perDay.values()].reduce((t, d) => ({ usd: t.usd + d.usd, runs: t.runs + d.runs, input: t.input + d.input, output: t.output + d.output }), { usd: 0, runs: 0, input: 0, output: 0 });
  const paused = await ctx.db.select({ n: count() }).from(workspaces).where(isNotNull(workspaces.aiPausedAt));
  return {
    days,
    totals: { usd: round(total.usd), runs: total.runs, inputTokens: total.input, outputTokens: total.output, last24Usd: round([...recent.values()].reduce((t, c) => t + c.usd, 0)) },
    series,
    models: [...perModel.entries()].sort((a, b) => b[1].usd - a[1].usd).map(([model, c]) => ({ model, usd: round(c.usd), runs: c.runs, inputTokens: c.input, outputTokens: c.output })),
    top,
    spikes,
    pausedWorkspaces: n(paused[0]?.n),
  };
}

export async function pauseAi(ctx: AppContext, actor: Actor, workspaceId: string, reason: string) {
  const [w] = await ctx.db.update(workspaces).set({ aiPausedAt: new Date(), aiPausedReason: reason }).where(and(eq(workspaces.id, workspaceId), isNull(workspaces.aiPausedAt))).returning({ id: workspaces.id });
  if (!w) throw conflict("AI is already paused for this workspace, or it does not exist.");
  await audit(ctx, actor, "workspace.pause_ai", "workspace", workspaceId, { reason });
}

export async function resumeAi(ctx: AppContext, actor: Actor, workspaceId: string) {
  const [w] = await ctx.db.update(workspaces).set({ aiPausedAt: null, aiPausedReason: null }).where(and(eq(workspaces.id, workspaceId), isNotNull(workspaces.aiPausedAt))).returning({ id: workspaces.id });
  if (!w) throw conflict("AI is not paused for this workspace.");
  await audit(ctx, actor, "workspace.resume_ai", "workspace", workspaceId);
}

// ---------- 2. Paid plans: cancel renewal, undo, move down ----------

/** Stops automatic renewal: the plan stays until the period ends, then moves to Free. */
export async function cancelRenewal(ctx: AppContext, actor: Actor, workspaceId: string, reason: string) {
  const s = await setStatus(ctx.db, workspaceId, "cancelling", { reason: "admin", detail: reason });
  await audit(ctx, actor, "workspace.cancel_renewal", "workspace", workspaceId, { reason, endsAt: s.renewsAt.toISOString() });
  return subscriptionDto(s);
}

/** Undoes a cancellation before the period ends (renewal goes back on). */
export async function undoCancel(ctx: AppContext, actor: Actor, workspaceId: string) {
  const current = await getSubscription(ctx.db, workspaceId);
  if (current.status !== "cancelling") throw conflict("This plan is not set to cancel.");
  if (!current.paidVia) throw conflict("This is a complimentary plan. Give it again instead.");
  const s = await setStatus(ctx.db, workspaceId, "active");
  await audit(ctx, actor, "workspace.undo_cancel", "workspace", workspaceId);
  return subscriptionDto(s);
}

/** A cheaper plan from the next renewal. Moving up needs a payment, which only the customer can make. */
export async function scheduleDowngrade(ctx: AppContext, actor: Actor, workspaceId: string, plan: Exclude<PlanId, "free">, cycle: "monthly" | "annual", reason: string) {
  const current = await getSubscription(ctx.db, workspaceId);
  if (current.plan === "free" || !current.paidVia) throw conflict("Only a paid plan can be moved down. Use a complimentary plan to give a better one.");
  if (!isDowngrade(current, plan, cycle, current.currency)) throw badRequest("That is not a move down. A better plan must be paid for at checkout, or given as a complimentary plan.");
  const s = await changePlan(ctx.db, workspaceId, plan, cycle, current.currency, { gateways: true });
  await audit(ctx, actor, "workspace.change_plan", "workspace", workspaceId, { from: `${current.plan} ${current.cycle}`, to: `${plan} ${cycle}`, reason });
  return subscriptionDto(s);
}

// ---------- 3. Data requests (DPDP): export and delete ----------

async function ownWorkspace(ctx: AppContext, userId: string) {
  const rows = await ctx.db
    .select({ workspaceId: memberships.workspaceId, role: memberships.role })
    .from(memberships)
    .where(and(eq(memberships.userId, userId), eq(memberships.status, "active")));
  return rows.find((r) => r.role === "owner") ?? rows[0];
}

export async function exportUser(ctx: AppContext, actor: Actor, userId: string) {
  const [u] = await ctx.db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!u) throw notFound("Account");
  const ws = await ownWorkspace(ctx, u.id);
  if (!ws) throw conflict("This person is not in any workspace.");
  const out = await exportData(ctx, u, ws.workspaceId, ws.role);
  await audit(ctx, actor, "user.export_data", "user", u.id, { email: u.email });
  return out;
}

/** Deletes the account the same way "Delete account" does. The admin types the email to confirm. */
export async function deleteUser(ctx: AppContext, actor: Actor, userId: string, confirmEmail: string, reason: string) {
  const [u] = await ctx.db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!u) throw notFound("Account");
  if (u.id === actor.user.id || ctx.env.ADMIN_EMAILS.includes(u.email)) throw badRequest("Admin accounts cannot be deleted from the console.");
  if (confirmEmail.trim().toLowerCase() !== u.email) throw badRequest("Type the person's email exactly to confirm.");
  // Recorded first: once the account is gone, the audit entry is the only trace of who asked and why.
  await audit(ctx, actor, "user.delete", "user", u.id, { email: u.email, name: u.name, reason });
  await deleteAccount(ctx, u);
}

// ---------- 4. GST and accounts export ----------

export async function invoicesCsv(ctx: AppContext, from: Date, to: Date) {
  const rows = await ctx.db
    .select({ i: invoices, workspace: workspaces.name })
    .from(invoices)
    .leftJoin(workspaces, eq(workspaces.id, invoices.workspaceId))
    .where(and(gte(invoices.createdAt, from), lt(invoices.createdAt, to)))
    .orderBy(invoices.createdAt);
  const ist = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(d);
  const header = ["Invoice number", "Date (IST)", "Customer name", "Company", "GSTIN", "State (place of supply)", "Country", "Item", "Currency", "Taxable value", "GST", "Total", "Status", "Payment ID", "Workspace"];
  const body = rows.map(({ i, workspace }) => {
    const b = i.billedTo ?? {};
    return [i.number, ist(i.createdAt), b.name ?? "", b.company ?? "", b.gstin ?? "", b.state ?? "", b.country ?? "", i.item, i.currency, i.amount, i.tax, i.total ?? i.amount + i.tax, i.status, i.paymentId ?? "", workspace ?? b.workspace ?? ""];
  });
  const sums = { INR: [0, 0, 0], USD: [0, 0, 0] } as Record<"INR" | "USD", number[]>;
  for (const { i } of rows)
    if (i.status === "paid") {
      const s = sums[i.currency];
      s[0]! += i.amount;
      s[1]! += i.tax;
      s[2]! += i.total ?? i.amount + i.tax;
    }
  return { csv: toCsv([header, ...body]), count: rows.length, totals: sums };
}

// ---------- 6. Growth ----------

const monthKey = (d: Date) => d.toISOString().slice(0, 7);

export async function growth(ctx: AppContext, opts: { months?: number | undefined }, now = new Date()) {
  const months = opts.months ?? 12;
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1));
  const keys = Array.from({ length: months }, (_, i) => monthKey(new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1))));

  const [signups, paidOrders, firstPaid, cancels, scanners, payingUsers] = await Promise.all([
    ctx.db.select({ m: sql<string>`to_char(${users.createdAt} at time zone 'UTC', 'YYYY-MM')`, n: count() }).from(users).where(gte(users.createdAt, start)).groupBy(sql`1`),
    // Plan payments from up to a year before the window, so annual plans bought earlier still count towards MRR.
    ctx.db
      .select({ purchase: orders.purchase, amount: orders.amount, currency: orders.currency, paidAt: orders.paidAt })
      .from(orders)
      .where(and(eq(orders.status, "paid"), ne(orders.provider, "mock"), gte(orders.paidAt, new Date(start.getTime() - 366 * DAY)))),
    ctx.db
      .select({ workspaceId: orders.workspaceId, first: sql<Date>`min(${orders.paidAt})` })
      .from(orders)
      .where(and(eq(orders.status, "paid"), ne(orders.provider, "mock"), sql`${orders.purchase}->>'kind' in ('plan','renewal')`))
      .groupBy(orders.workspaceId),
    ctx.db
      .select({ m: sql<string>`to_char(${subscriptions.updatedAt} at time zone 'UTC', 'YYYY-MM')`, n: count() })
      .from(subscriptions)
      .where(and(isNotNull(subscriptions.cancelReason), gte(subscriptions.updatedAt, start)))
      .groupBy(sql`1`),
    // People who ran a Launch Check, by the month they signed up.
    ctx.db
      .select({ m: sql<string>`to_char(${users.createdAt} at time zone 'UTC', 'YYYY-MM')`, n: sql<number>`count(distinct ${users.id})` })
      .from(users)
      .innerJoin(scans, eq(scans.startedBy, users.id))
      .where(gte(users.createdAt, start))
      .groupBy(sql`1`),
    // People in a workspace that has ever paid for a plan, by the month they signed up.
    ctx.db
      .select({ m: sql<string>`to_char(${users.createdAt} at time zone 'UTC', 'YYYY-MM')`, n: sql<number>`count(distinct ${users.id})` })
      .from(users)
      .innerJoin(memberships, eq(memberships.userId, users.id))
      .innerJoin(orders, and(eq(orders.workspaceId, memberships.workspaceId), eq(orders.status, "paid"), ne(orders.provider, "mock")))
      .where(gte(users.createdAt, start))
      .groupBy(sql`1`),
  ]);
  const byMonth = (rows: { m: string; n: unknown }[]) => new Map(rows.map((r) => [r.m, n(r.n)]));
  const sign = byMonth(signups);
  const canc = byMonth(cancels);
  const scanned = byMonth(scanners);
  const paying = byMonth(payingUsers);
  const newPaying = new Map<string, number>();
  for (const f of firstPaid) {
    const k = monthKey(new Date(f.first));
    newPaying.set(k, (newPaying.get(k) ?? 0) + 1);
  }

  const rows = keys.map((k) => {
    const [y, m] = k.split("-").map(Number) as [number, number];
    const from = new Date(Date.UTC(y, m - 1, 1));
    const end = new Date(Date.UTC(y, m, 1));
    const revenue = { INR: 0, USD: 0 };
    const mrr = { INR: 0, USD: 0 };
    for (const o of paidOrders) {
      if (!o.paidAt) continue;
      if (o.paidAt >= from && o.paidAt < end) revenue[o.currency] += o.amount;
      const p = o.purchase;
      if (p.kind === "plan" || p.kind === "renewal") {
        // A plan payment covers a month (or a year); it counts towards MRR while it covers the month's last moment.
        const covers = p.cycle === "annual" ? 365 * DAY : 31 * DAY;
        // The current month is measured today, not at its (future) end.
        const at = Math.min(end.getTime(), now.getTime());
        if (o.paidAt.getTime() < at && o.paidAt.getTime() + covers >= at) mrr[o.currency] += Math.round(o.amount / (p.cycle === "annual" ? 12 : 1));
      }
    }
    const s = sign.get(k) ?? 0;
    return {
      month: k,
      signups: s,
      ranLaunchCheck: scanned.get(k) ?? 0,
      becamePaying: paying.get(k) ?? 0,
      newPayingWorkspaces: newPaying.get(k) ?? 0,
      cancellations: canc.get(k) ?? 0,
      revenue,
      mrr,
      conversion: s ? round((paying.get(k) ?? 0) / s, 4) : null,
      activation: s ? round((scanned.get(k) ?? 0) / s, 4) : null,
    };
  });
  return { months: rows, prices: Object.fromEntries((["starter", "pro", "agency"] as const).map((p) => [p, { INR: planPrice(p, "monthly", "INR"), name: plans[p].name }])) };
}

// ---------- 7. Every project ----------

export async function listProjects(ctx: AppContext, opts: PageOpts & { q?: string | undefined; status?: "draft" | "live" | "needs_attention" | undefined }) {
  const pg = paging(opts);
  const where: SQL[] = [];
  if (opts.q?.trim()) {
    const q = like(opts.q.trim());
    where.push(or(ilike(projects.name, q), eq(projects.id, opts.q.trim()), ilike(workspaces.name, q), ilike(projects.liveUrl, q))!);
  }
  if (opts.status) where.push(eq(projects.status, opts.status));
  const cond = where.length ? and(...where) : undefined;
  const [rows, total] = await Promise.all([
    ctx.db
      .select({
        p: projects,
        workspace: workspaces.name,
        scans: sql<number>`(select count(*) from scans s where s.project_id = projects.id)`,
        lastScan: sql<Date | null>`(select max(s.started_at) from scans s where s.project_id = projects.id)`,
      })
      .from(projects)
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(cond)
      .orderBy(desc(projects.updatedAt))
      .limit(pg.size)
      .offset(pg.offset),
    ctx.db.select({ n: count() }).from(projects).innerJoin(workspaces, eq(workspaces.id, projects.workspaceId)).where(cond),
  ]);
  return pageOf(
    rows.map((r) => ({
      id: r.p.id,
      name: r.p.name,
      workspaceId: r.p.workspaceId,
      workspace: r.workspace,
      source: r.p.source,
      status: r.p.status,
      score: r.p.latestScore,
      liveUrl: r.p.liveUrl,
      takenDown: !!r.p.takenDownAt,
      scans: n(r.scans),
      lastScan: r.lastScan ? new Date(r.lastScan).toISOString() : null,
      createdAt: r.p.createdAt.toISOString(),
      updatedAt: r.p.updatedAt.toISOString(),
    })),
    n(total[0]?.n),
    pg,
  );
}

/** A read-only look at a project: its Launch Check history and the open issues of the latest check. */
export async function getProject(ctx: AppContext, id: string) {
  const [row] = await ctx.db.select({ p: projects, workspace: workspaces.name }).from(projects).innerJoin(workspaces, eq(workspaces.id, projects.workspaceId)).where(eq(projects.id, id)).limit(1);
  if (!row) throw notFound("Project");
  const p = row.p;
  const [history, runs, creator] = await Promise.all([
    ctx.db.select().from(scans).where(eq(scans.projectId, id)).orderBy(desc(scans.startedAt)).limit(15),
    ctx.db.select({ runs: count(), credits: sum(aiRuns.credits), last: max(aiRuns.createdAt) }).from(aiRuns).where(eq(aiRuns.projectId, id)),
    p.createdBy ? ctx.db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, p.createdBy)).limit(1) : Promise.resolve([]),
  ]);
  const latest = history.find((s) => s.status === "completed");
  const issues = latest
    ? await ctx.db
        .select({ id: findings.id, severity: findings.severity, category: findings.category, title: findings.title, file: findings.file, line: findings.line, status: findings.status })
        .from(findings)
        .where(eq(findings.scanId, latest.id))
    : [];
  const order = { critical: 0, high: 1, medium: 2, low: 3, info: 4 } as Record<string, number>;
  issues.sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9));
  return {
    id: p.id,
    name: p.name,
    workspaceId: p.workspaceId,
    workspace: row.workspace,
    source: p.source,
    status: p.status,
    platform: p.platform,
    score: p.latestScore,
    liveUrl: p.liveUrl,
    github: p.github?.repo ?? null,
    takenDown: p.takenDownAt ? { at: p.takenDownAt.toISOString(), reason: p.takenDownReason } : null,
    createdBy: creator[0] ?? null,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
    ai: { runs: n(runs[0]?.runs), credits: n(runs[0]?.credits), last: iso(runs[0]?.last ? new Date(runs[0].last) : null) },
    scans: history.map((s) => ({ id: s.id, status: s.status, trigger: s.trigger, score: s.score, counts: s.counts, startedAt: s.startedAt.toISOString(), finishedAt: iso(s.finishedAt) })),
    issues,
  };
}

// ---------- 8. Waitlist and contact form ----------

export async function listWaitlist(ctx: AppContext, opts: PageOpts & { q?: string | undefined; source?: string | undefined }) {
  const pg = paging(opts);
  const where: SQL[] = [];
  if (opts.q?.trim()) where.push(ilike(waitlist.email, like(opts.q.trim())));
  if (opts.source) where.push(eq(waitlist.source, opts.source));
  const cond = where.length ? and(...where) : undefined;
  const [rows, total, sources, contacts] = await Promise.all([
    ctx.db
      .select({ w: waitlist, signedUp: sql<boolean>`exists (select 1 from users u where u.email = waitlist.email)` })
      .from(waitlist)
      .where(cond)
      .orderBy(desc(waitlist.createdAt))
      .limit(pg.size)
      .offset(pg.offset),
    ctx.db.select({ n: count() }).from(waitlist).where(cond),
    ctx.db.select({ source: waitlist.source, n: count() }).from(waitlist).groupBy(waitlist.source).orderBy(desc(count())),
    ctx.db.select({ n: count() }).from(supportTickets).where(isNull(supportTickets.userId)),
  ]);
  return {
    ...pageOf(
      rows.map((r) => ({ id: r.w.id, email: r.w.email, source: r.w.source, signedUp: !!r.signedUp, createdAt: r.w.createdAt.toISOString() })),
      n(total[0]?.n),
      pg,
    ),
    sources: sources.map((s) => ({ source: s.source, count: n(s.n) })),
    contactMessages: n(contacts[0]?.n),
  };
}

export async function waitlistCsv(ctx: AppContext, opts: { source?: string | undefined; notSignedUp?: boolean | undefined }) {
  const rows = await ctx.db
    .select({ w: waitlist, signedUp: sql<boolean>`exists (select 1 from users u where u.email = waitlist.email)` })
    .from(waitlist)
    .where(opts.source ? eq(waitlist.source, opts.source) : undefined)
    .orderBy(waitlist.createdAt);
  const list = opts.notSignedUp ? rows.filter((r) => !r.signedUp) : rows;
  return toCsv([["Email", "Source", "Joined (UTC)", "Has an account"], ...list.map((r) => [r.w.email, r.w.source, r.w.createdAt.toISOString(), r.signedUp ? "yes" : "no"])]);
}

// ---------- 9. Announcements ----------

/** Who an announcement reaches: confirmed, not suspended accounts in the audience; news only to those who opted in. */
function audienceWhere(audience: AnnouncementAudience, kind: "news" | "service") {
  const where: SQL[] = [eq(users.emailVerified, true), isNull(users.suspendedAt)];
  if (kind === "news") where.push(sql`coalesce((${users.notificationPrefs}->'product_news'->>'email')::boolean, false)`);
  const paid = sql`exists (select 1 from memberships m join subscriptions s on s.workspace_id = m.workspace_id where m.user_id = users.id and m.status = 'active' and s.plan <> 'free' and s.paid_via is not null)`;
  if (audience === "paying") where.push(paid);
  if (audience === "free") where.push(sql`not ${paid}`);
  if (audience === "teams")
    where.push(sql`exists (select 1 from memberships m1 where m1.user_id = users.id and m1.status = 'active' and (select count(*) from memberships m2 where m2.workspace_id = m1.workspace_id and m2.status = 'active') > 1)`);
  return and(...where);
}

export async function audienceSize(ctx: AppContext, audience: AnnouncementAudience, kind: "news" | "service") {
  const [r] = await ctx.db.select({ n: count() }).from(users).where(audienceWhere(audience, kind));
  return n(r?.n);
}

interface AnnouncementInput {
  kind: "news" | "service";
  audience: AnnouncementAudience;
  subject: string;
  body: string;
  buttonLabel?: string | undefined;
  buttonUrl?: string | undefined;
}

const renderAnnouncement = (ctx: AppContext, a: AnnouncementInput, name: string) =>
  emails.announcement({
    name,
    subject: a.subject,
    body: a.body,
    ...(a.buttonLabel && a.buttonUrl ? { button: { label: a.buttonLabel, url: a.buttonUrl } } : {}),
    settings: `${ctx.env.APP_ORIGIN[0]}/app/settings`,
    kind: a.kind,
  });

/** Sends one copy to the admin, so they can read it in a real inbox before sending to everyone. */
export async function sendTest(ctx: AppContext, actor: Actor & { name: string }, a: AnnouncementInput) {
  const r = renderAnnouncement(ctx, a, actor.name);
  const ok = await ctx.mailer.send({ to: actor.user.email, subject: `[Test] ${r.subject}`, text: r.text, html: r.html, tag: "announcement_test" });
  if (!ok) throw new Error("The test email could not be sent. Check the email settings on the System page.");
}

export async function createAnnouncement(ctx: AppContext, actor: Actor, a: AnnouncementInput) {
  const id = newId("ann");
  const recipients = await ctx.db.transaction(async (tx) => {
    await tx.insert(announcements).values({ id, ...a, buttonLabel: a.buttonLabel ?? null, buttonUrl: a.buttonUrl ?? null, createdBy: actor.user.id, createdByEmail: actor.user.email });
    const inserted = await tx
      .insert(announcementDeliveries)
      .select(
        tx
          .select({ announcementId: sql<string>`${id}`.as("announcement_id"), userId: users.id, email: users.email, name: users.name, attempts: sql<number>`0`.as("attempts"), sentAt: sql<Date | null>`null`.as("sent_at"), lastError: sql<string | null>`null`.as("last_error") })
          .from(users)
          .where(audienceWhere(a.audience, a.kind)),
      )
      .returning({ email: announcementDeliveries.email });
    await tx.update(announcements).set({ recipients: inserted.length }).where(eq(announcements.id, id));
    return inserted.length;
  });
  if (!recipients) {
    await ctx.db.delete(announcements).where(eq(announcements.id, id));
    throw badRequest("Nobody is in this audience yet, so nothing was sent.");
  }
  await audit(ctx, actor, "announcement.send", "announcement", id, { subject: a.subject, audience: a.audience, kind: a.kind, recipients });
  return { id, recipients };
}

export async function listAnnouncements(ctx: AppContext) {
  const rows = await ctx.db
    .select({
      a: announcements,
      sent: sql<number>`(select count(*) from announcement_deliveries d where d.announcement_id = announcements.id and d.sent_at is not null)`,
      failed: sql<number>`(select count(*) from announcement_deliveries d where d.announcement_id = announcements.id and d.sent_at is null and d.attempts >= 5)`,
    })
    .from(announcements)
    .orderBy(desc(announcements.createdAt))
    .limit(100);
  return rows.map((r) => ({
    id: r.a.id,
    kind: r.a.kind,
    audience: r.a.audience,
    subject: r.a.subject,
    body: r.a.body,
    buttonLabel: r.a.buttonLabel,
    buttonUrl: r.a.buttonUrl,
    by: r.a.createdByEmail,
    recipients: r.a.recipients,
    sent: n(r.sent),
    failed: n(r.failed),
    createdAt: r.a.createdAt.toISOString(),
  }));
}

/** The announcements job: sends up to 200 waiting emails a run, retrying a failed one up to 5 times. */
export async function sendAnnouncements(ctx: AppContext, batch = 200) {
  const due = await ctx.db
    .select({ d: announcementDeliveries, a: announcements })
    .from(announcementDeliveries)
    .innerJoin(announcements, eq(announcements.id, announcementDeliveries.announcementId))
    .where(and(isNull(announcementDeliveries.sentAt), lt(announcementDeliveries.attempts, 5)))
    .limit(batch);
  let sent = 0;
  for (const { d, a } of due) {
    const r = renderAnnouncement(ctx, { ...a, buttonLabel: a.buttonLabel ?? undefined, buttonUrl: a.buttonUrl ?? undefined }, d.name);
    const ok = await ctx.mailer.send({
      to: d.email,
      subject: r.subject,
      text: r.text,
      html: r.html,
      tag: `announcement_${a.kind}`,
      idempotencyKey: `ann-${a.id}-${d.email}`,
      ...(a.kind === "news" ? { headers: { "List-Unsubscribe": `<${ctx.env.APP_ORIGIN[0]}/app/settings>` } } : {}),
    });
    const where = and(eq(announcementDeliveries.announcementId, d.announcementId), eq(announcementDeliveries.email, d.email));
    if (ok) {
      sent++;
      await ctx.db.update(announcementDeliveries).set({ sentAt: new Date(), lastError: null }).where(where);
    } else {
      await ctx.db.update(announcementDeliveries).set({ attempts: d.attempts + 1, lastError: "The email provider refused or failed." }).where(where);
    }
  }
  return { sent, tried: due.length };
}
