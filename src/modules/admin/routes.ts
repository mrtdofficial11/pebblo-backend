import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { PLAN_IDS } from "../../config/plans.ts";
import { ANNOUNCEMENT_AUDIENCES } from "../../db/schema/index.ts";
import { AppError } from "../../lib/errors.ts";
import { authOf, requireAuth } from "../../plugins/auth.ts";
import { loadInvoicePdf } from "../billing/invoice-pdf.ts";
import * as extra from "./extra.ts";
import * as admin from "./service.ts";

/** An admin must sign in again after this long, even if their session is still valid for the main app. */
export const ADMIN_SESSION_HOURS = 12;

const id = z.object({ id: z.string().min(3).max(80) });
const pageQuery = {
  q: z.string().max(200).optional(),
  page: z.coerce.number().int().min(1).max(10_000).optional(),
  pageSize: z.coerce.number().int().min(10).max(100).optional(),
};
const type = z.enum(["individual", "team"]).optional();
const reason = z.string().trim().min(3, "Write a reason (at least 3 characters).").max(1000);

/**
 * The admin console API (/api/v1/admin/*). Only for people in ADMIN_EMAILS, with a confirmed email, two-factor
 * sign-in turned on (production), a session from the last 12 hours, and an allowed IP when ADMIN_IPS is set.
 * Everything that changes data is written to the admin audit log.
 */
export async function adminRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const ctx = app.ctx;

  const roleOf = (email: string): admin.Role | null => (ctx.env.ADMIN_EMAILS.includes(email) ? "admin" : ctx.env.SUPPORT_EMAILS.includes(email) ? "support" : null);
  /** Anyone allowed into the console: admins and support teammates. */
  const guard = async (req: FastifyRequest) => {
    await requireAuth(req);
    const { user, session } = authOf(req);
    if (ctx.env.ADMIN_IPS.length && !ctx.env.ADMIN_IPS.includes(req.ip)) throw new AppError(403, "admin_only", "The admin console is not available from this network.");
    if (!roleOf(user.email) || !user.emailVerified) throw new AppError(403, "admin_only", "This account is not a Pebblo admin.");
    if (ctx.env.NODE_ENV === "production" && !user.totpEnabledAt) {
      throw new AppError(403, "admin_needs_2fa", "Turn on two-factor sign-in for this account (in the Pebblo app: Settings, Security) before using the admin console.");
    }
    if (Date.now() - session.createdAt.getTime() > ADMIN_SESSION_HOURS * 3_600_000) {
      throw new AppError(401, "admin_reauth", "For safety, sign in again to use the admin console.");
    }
  };
  /** Admins only: money, plans, suspensions, deletions, announcements, the audit log. */
  const full = async (req: FastifyRequest) => {
    await guard(req);
    if (roleOf(authOf(req).user.email) !== "admin") throw new AppError(403, "admin_full_only", "Only full admins can do this. Ask an admin.");
  };
  const role = (req: FastifyRequest) => roleOf(authOf(req).user.email) ?? "support";
  const actor = (req: FastifyRequest): admin.Actor => ({ user: authOf(req).user, ip: req.ip });

  app.addHook("onRequest", async (req, reply) => {
    if (req.url.includes("/admin/")) reply.header("cache-control", "no-store");
  });

  r.get("/admin/me", { preHandler: guard }, async (req) => {
    const { user, session } = authOf(req);
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      twoFactor: !!user.totpEnabledAt,
      role: role(req),
      sessionExpiresAt: new Date(session.createdAt.getTime() + ADMIN_SESSION_HOURS * 3_600_000).toISOString(),
    };
  });

  r.get("/admin/overview", { preHandler: guard }, async (req) => admin.forRole(await admin.overview(ctx), role(req)));

  // Users
  r.get("/admin/users", { preHandler: guard, schema: { querystring: z.object({ ...pageQuery, filter: z.enum(["suspended", "unverified"]).optional(), type }) } }, async (req) =>
    admin.listUsers(ctx, req.query),
  );
  r.get("/admin/users/:id", { preHandler: guard, schema: { params: id } }, async (req) => admin.forRole(await admin.getUser(ctx, req.params.id), role(req)));
  r.post("/admin/users/:id/suspend", { preHandler: full, schema: { params: id, body: z.object({ reason, sites: z.boolean().default(false) }) } }, async (req) =>
    admin.suspend(ctx, actor(req), req.params.id, req.body.reason, req.body.sites),
  );
  r.post("/admin/users/:id/unsuspend", { preHandler: full, schema: { params: id } }, async (req) => {
    await admin.unsuspend(ctx, actor(req), req.params.id);
    return { ok: true };
  });
  r.post("/admin/users/:id/sign-out", { preHandler: guard, schema: { params: id } }, async (req) => admin.signOutEverywhere(ctx, actor(req), req.params.id));
  r.post("/admin/users/:id/verify-email", { preHandler: guard, schema: { params: id } }, async (req) => {
    await admin.verifyEmail(ctx, actor(req), req.params.id);
    return { ok: true };
  });
  r.post("/admin/users/:id/reset-two-factor", { preHandler: full, schema: { params: id, body: z.object({ reason }) } }, async (req) => {
    await admin.resetTwoFactor(ctx, actor(req), req.params.id, req.body.reason);
    return { ok: true };
  });

  // Workspaces and plans
  r.get("/admin/workspaces", { preHandler: guard, schema: { querystring: z.object({ ...pageQuery, plan: z.enum(PLAN_IDS).optional(), type }) } }, async (req) =>
    admin.listWorkspaces(ctx, req.query),
  );
  r.get("/admin/workspaces/:id", { preHandler: guard, schema: { params: id } }, async (req) => admin.forRole(await admin.getWorkspace(ctx, req.params.id), role(req)));
  r.post(
    "/admin/workspaces/:id/grant",
    { preHandler: full, schema: { params: id, body: z.object({ credits: z.number().int().min(0).max(100_000).default(0), aiFixes: z.number().int().min(0).max(1000).default(0), reason }) } },
    async (req) => {
      await admin.grant(ctx, actor(req), req.params.id, req.body);
      return { ok: true };
    },
  );
  r.post(
    "/admin/workspaces/:id/complimentary",
    { preHandler: full, schema: { params: id, body: z.object({ plan: z.enum(["starter", "pro", "agency"]), until: z.coerce.date(), reason }) } },
    async (req) => {
      await admin.setComplimentaryPlan(ctx, actor(req), req.params.id, req.body);
      return { ok: true };
    },
  );
  r.post("/admin/workspaces/:id/complimentary/end", { preHandler: full, schema: { params: id } }, async (req) => {
    await admin.endComplimentaryPlan(ctx, actor(req), req.params.id);
    return { ok: true };
  });

  // Payments
  r.get(
    "/admin/orders",
    { preHandler: full, schema: { querystring: z.object({ ...pageQuery, status: z.enum(["created", "paid", "failed", "expired"]).optional() }) } },
    async (req) => admin.listOrders(ctx, req.query),
  );
  r.get("/admin/invoices/:id/pdf", { preHandler: full, schema: { params: id } }, async (req, reply) => {
    const workspaceId = await admin.invoiceWorkspace(ctx, req.params.id);
    const { pdf, fileName } = await loadInvoicePdf(ctx.db, ctx.env, workspaceId, req.params.id);
    return reply.header("content-type", "application/pdf").header("content-disposition", `attachment; filename="${fileName}"`).send(pdf);
  });

  // Published sites
  r.get("/admin/sites", { preHandler: guard, schema: { querystring: z.object({ ...pageQuery, filter: z.enum(["taken_down"]).optional() }) } }, async (req) =>
    admin.listSites(ctx, req.query),
  );
  r.post("/admin/sites/:id/take-down", { preHandler: full, schema: { params: id, body: z.object({ reason, notify: z.boolean().default(true) }) } }, async (req) => {
    await admin.takeDown(ctx, actor(req), req.params.id, req.body.reason, req.body.notify);
    return { ok: true };
  });
  r.post("/admin/sites/:id/restore", { preHandler: full, schema: { params: id } }, async (req) => {
    await admin.restore(ctx, actor(req), req.params.id);
    return { ok: true };
  });

  // Support, system, audit
  r.get("/admin/support", { preHandler: guard, schema: { querystring: z.object(pageQuery) } }, async (req) => admin.listTickets(ctx, req.query));
  r.get("/admin/system", { preHandler: guard }, async () => admin.system(ctx));
  r.post("/admin/emails/:id/retry", { preHandler: guard, schema: { params: id } }, async (req) => {
    await admin.retryEmail(ctx, actor(req), req.params.id);
    return { ok: true };
  });
  r.get("/admin/audit", { preHandler: full, schema: { querystring: z.object({ page: pageQuery.page, pageSize: pageQuery.pageSize }) } }, async (req) => admin.listAudit(ctx, req.query));

  // AI usage and cost
  r.get("/admin/ai", { preHandler: full, schema: { querystring: z.object({ days: z.coerce.number().int().min(7).max(90).optional() }) } }, async (req) => extra.aiUsage(ctx, req.query));
  r.post("/admin/workspaces/:id/ai/pause", { preHandler: full, schema: { params: id, body: z.object({ reason }) } }, async (req) => {
    await extra.pauseAi(ctx, actor(req), req.params.id, req.body.reason);
    return { ok: true };
  });
  r.post("/admin/workspaces/:id/ai/resume", { preHandler: full, schema: { params: id } }, async (req) => {
    await extra.resumeAi(ctx, actor(req), req.params.id);
    return { ok: true };
  });

  // Paid plans
  r.post("/admin/workspaces/:id/plan/cancel", { preHandler: full, schema: { params: id, body: z.object({ reason }) } }, async (req) => extra.cancelRenewal(ctx, actor(req), req.params.id, req.body.reason));
  r.post("/admin/workspaces/:id/plan/undo-cancel", { preHandler: full, schema: { params: id } }, async (req) => extra.undoCancel(ctx, actor(req), req.params.id));
  r.post(
    "/admin/workspaces/:id/plan/downgrade",
    { preHandler: full, schema: { params: id, body: z.object({ plan: z.enum(["starter", "pro", "agency"]), cycle: z.enum(["monthly", "annual"]), reason }) } },
    async (req) => extra.scheduleDowngrade(ctx, actor(req), req.params.id, req.body.plan, req.body.cycle, req.body.reason),
  );

  // Data requests
  r.get("/admin/users/:id/export", { preHandler: full, schema: { params: id } }, async (req, reply) => {
    const { zip, fileName } = await extra.exportUser(ctx, actor(req), req.params.id);
    return reply.header("content-type", "application/zip").header("content-disposition", `attachment; filename="${fileName}"`).send(zip);
  });
  r.post("/admin/users/:id/delete", { preHandler: full, schema: { params: id, body: z.object({ confirmEmail: z.string().max(320), reason }) } }, async (req) => {
    await extra.deleteUser(ctx, actor(req), req.params.id, req.body.confirmEmail, req.body.reason);
    return { ok: true };
  });

  // GST and accounts
  const range = z.object({ from: z.coerce.date(), to: z.coerce.date() }).refine((v) => v.to > v.from, "The end date must be after the start date.");
  r.get("/admin/invoices/summary", { preHandler: full, schema: { querystring: range } }, async (req) => {
    const { count, totals } = await extra.invoicesCsv(ctx, req.query.from, req.query.to);
    return { count, totals };
  });
  r.get("/admin/invoices/export", { preHandler: full, schema: { querystring: range } }, async (req, reply) => {
    const { csv } = await extra.invoicesCsv(ctx, req.query.from, req.query.to);
    await admin.audit(ctx, actor(req), "invoices.export", "invoice", "csv", { from: req.query.from.toISOString(), to: req.query.to.toISOString() });
    // Named by India dates, with the end date inclusive (the range ends at midnight after the last day).
    const ist = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(d);
    const name = `pebblo-invoices-${ist(req.query.from)}-to-${ist(new Date(req.query.to.getTime() - 1))}.csv`;
    return reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", `attachment; filename="${name}"`).send(csv);
  });

  // Growth
  r.get("/admin/growth", { preHandler: full, schema: { querystring: z.object({ months: z.coerce.number().int().min(3).max(24).optional() }) } }, async (req) => extra.growth(ctx, req.query));

  // Projects
  r.get(
    "/admin/projects",
    { preHandler: guard, schema: { querystring: z.object({ ...pageQuery, status: z.enum(["draft", "live", "needs_attention"]).optional() }) } },
    async (req) => extra.listProjects(ctx, req.query),
  );
  r.get("/admin/projects/:id", { preHandler: guard, schema: { params: id } }, async (req) => extra.getProject(ctx, req.params.id));

  // Waitlist
  r.get("/admin/waitlist", { preHandler: guard, schema: { querystring: z.object({ ...pageQuery, source: z.string().max(100).optional() }) } }, async (req) => extra.listWaitlist(ctx, req.query));
  r.get(
    "/admin/waitlist/export",
    { preHandler: full, schema: { querystring: z.object({ source: z.string().max(100).optional(), notSignedUp: z.enum(["true", "false"]).optional() }) } },
    async (req, reply) => {
      const csv = await extra.waitlistCsv(ctx, { source: req.query.source, notSignedUp: req.query.notSignedUp === "true" });
      return reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", 'attachment; filename="pebblo-waitlist.csv"').send(csv);
    },
  );

  // Announcements
  const announcement = z.object({
    kind: z.enum(["news", "service"]),
    audience: z.enum(ANNOUNCEMENT_AUDIENCES),
    subject: z.string().trim().min(3, "Write a subject.").max(150),
    body: z.string().trim().min(10, "Write the message.").max(10_000),
    buttonLabel: z.string().trim().max(40).optional(),
    buttonUrl: z.string().trim().url("Give a full link starting with https://").startsWith("https://", "Links must start with https://").max(500).optional(),
  });
  r.get("/admin/announcements", { preHandler: full }, async () => extra.listAnnouncements(ctx));
  r.get(
    "/admin/announcements/audience",
    { preHandler: full, schema: { querystring: z.object({ audience: z.enum(ANNOUNCEMENT_AUDIENCES), kind: z.enum(["news", "service"]) }) } },
    async (req) => ({ recipients: await extra.audienceSize(ctx, req.query.audience, req.query.kind) }),
  );
  r.post("/admin/announcements/test", { preHandler: full, schema: { body: announcement } }, async (req) => {
    await extra.sendTest(ctx, { ...actor(req), name: authOf(req).user.name }, req.body);
    return { ok: true };
  });
  r.post("/admin/announcements", { preHandler: full, schema: { body: announcement.extend({ confirmRecipients: z.number().int().min(1) }) } }, async (req) => {
    const { confirmRecipients, ...a } = req.body;
    const size = await extra.audienceSize(ctx, a.audience, a.kind);
    // The admin confirmed a number; if the audience changed a lot since, ask again rather than surprise them.
    if (Math.abs(size - confirmRecipients) > Math.max(2, confirmRecipients * 0.05)) throw new AppError(409, "audience_changed", `The audience is now ${size} people. Check and send again.`);
    return extra.createAnnouncement(ctx, actor(req), a);
  });
}
