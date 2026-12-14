import { and, eq, inArray } from "drizzle-orm";
import { memberships, projects, sessions, sites, users, workspaces } from "../../db/schema/index.ts";
import { notFound } from "../../lib/errors.ts";
import type { AppContext } from "../../plugins/context.ts";
import { emails } from "../email/templates.ts";
import { forgetHost, siteTarget } from "../sites/serve.ts";
import { domains } from "../../db/schema/index.ts";

/**
 * Taking down abusive sites and suspending accounts. Run by the operator from the command line
 * (src/ops/admin-cli.ts); there is no web screen for it on purpose.
 */

/** A project from its id, its published address (name.<SITES_DOMAIN> or a custom domain) or a full URL. */
export async function findProject(ctx: AppContext, ref: string) {
  const raw = ref.trim().toLowerCase();
  let projectId: string | undefined;
  if (/^prj_[a-z0-9]+$/.test(raw)) projectId = raw;
  else {
    const host = raw.replace(/^https?:\/\//, "").split("/")[0]!;
    const t = siteTarget(ctx.env, host);
    if (t?.kind === "sub") projectId = (await ctx.db.select({ id: sites.projectId }).from(sites).where(eq(sites.subdomain, t.name)).limit(1))[0]?.id;
    else if (t?.kind === "custom") projectId = (await ctx.db.select({ id: domains.projectId }).from(domains).where(eq(domains.domain, t.domain)).limit(1))[0]?.id;
  }
  if (!projectId) throw notFound("Site");
  const [row] = await ctx.db
    .select({ project: projects, workspace: workspaces.name, workspaceId: workspaces.id })
    .from(projects)
    .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!row) throw notFound("Site");
  return { ...row, owners: await ownersOf(ctx, row.workspaceId) };
}

async function ownersOf(ctx: AppContext, workspaceId: string) {
  return ctx.db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.status, "active"), inArray(memberships.role, ["owner", "admin"])));
}

/** Stops serving the site at once (this server; others within 30 s), blocks republishing, and emails the owners. */
export async function takeDownSite(ctx: AppContext, ref: string, reason: string, opts: { notify?: boolean } = {}) {
  const found = await findProject(ctx, ref);
  await ctx.db.update(projects).set({ takenDownAt: new Date(), takenDownReason: reason, updatedAt: new Date() }).where(eq(projects.id, found.project.id));
  forgetHost();
  if (opts.notify !== false) {
    for (const o of found.owners) {
      await ctx.mailer.send({ to: o.email, ...emails.siteTakenDown({ name: o.name, project: found.project.name, url: found.project.liveUrl, reason, contact: ctx.env.SUPPORT_EMAIL }) });
    }
  }
  return found;
}

export async function restoreSite(ctx: AppContext, ref: string) {
  const found = await findProject(ctx, ref);
  await ctx.db.update(projects).set({ takenDownAt: null, takenDownReason: null, updatedAt: new Date() }).where(eq(projects.id, found.project.id));
  forgetHost();
  return found;
}

/**
 * Signs the person out everywhere and stops them signing in. With `sites`, also takes down every
 * published site in the workspaces they own.
 */
export async function suspendUser(ctx: AppContext, email: string, reason: string, opts: { sites?: boolean } = {}) {
  const [user] = await ctx.db.select().from(users).where(eq(users.email, email.trim().toLowerCase())).limit(1);
  if (!user) throw notFound("Account");
  await ctx.db.update(users).set({ suspendedAt: new Date(), suspendedReason: reason, updatedAt: new Date() }).where(eq(users.id, user.id));
  await ctx.db.delete(sessions).where(eq(sessions.userId, user.id));
  const takenDown: string[] = [];
  if (opts.sites) {
    const owned = await ctx.db.select({ id: memberships.workspaceId }).from(memberships).where(and(eq(memberships.userId, user.id), eq(memberships.role, "owner")));
    if (owned.length) {
      const live = await ctx.db
        .update(projects)
        .set({ takenDownAt: new Date(), takenDownReason: reason, updatedAt: new Date() })
        .where(inArray(projects.workspaceId, owned.map((w) => w.id)))
        .returning({ id: projects.id, liveUrl: projects.liveUrl });
      takenDown.push(...live.filter((p) => p.liveUrl).map((p) => p.liveUrl!));
      forgetHost();
    }
  }
  await ctx.mailer.send({ to: user.email, ...emails.accountSuspended({ name: user.name, reason, contact: ctx.env.SUPPORT_EMAIL }) });
  return { user, takenDown };
}

export async function unsuspendUser(ctx: AppContext, email: string) {
  const [user] = await ctx.db
    .update(users)
    .set({ suspendedAt: null, suspendedReason: null, updatedAt: new Date() })
    .where(eq(users.email, email.trim().toLowerCase()))
    .returning();
  if (!user) throw notFound("Account");
  return user;
}
