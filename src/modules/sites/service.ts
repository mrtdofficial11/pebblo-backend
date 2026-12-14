import { notifyMembers } from "../notifications/service.ts";
import { randomBytes } from "node:crypto";
import { and, desc, eq, ne, notInArray } from "drizzle-orm";
import { activity, builderStates, deployFiles, deploys, domains, projectAssets, projects, sites, type DnsCheck } from "../../db/schema/index.ts";
import { AppError, badRequest, conflict, notFound, forbidden } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { AppContext } from "../../plugins/context.ts";
import { getSubscription } from "../billing/service.ts";
import * as projectsService from "../projects/service.ts";
import { lookup } from "./dns.ts";
import { normalizeDomain, recordName, subdomainProblem } from "./names.ts";
import { forgetHost } from "./serve.ts";
import { contentTypeOf, isTextFile, publicPathProblem, sha256, sitePathOf, storeBlob } from "./files.ts";

const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const MAX_DEPLOY_BYTES = 150 * 1024 * 1024;
const MAX_DEPLOY_FILES = 600;
const KEEP_DEPLOYS = 20;

type SiteRow = typeof sites.$inferSelect;
type DomainRow = typeof domains.$inferSelect;

const protocol = (ctx: AppContext) => (ctx.env.NODE_ENV === "production" ? "https" : "http");
export const subdomainUrl = (ctx: AppContext, sub: string) => `${protocol(ctx)}://${sub}.${ctx.env.SITES_DOMAIN}`;
const domainUrl = (ctx: AppContext, domain: string) => `${protocol(ctx)}://${domain}`;
export const cnameTarget = (ctx: AppContext) => ctx.env.SITES_CNAME_TARGET ?? `cname.${ctx.env.SITES_DOMAIN.replace(/:\d+$/, "")}`;
const customDomainsAllowed = (plan: string) => plan === "pro" || plan === "agency";

function records(ctx: AppContext, d: DomainRow) {
  const name = recordName(d.domain);
  return [
    ...(name === "@" && ctx.env.SITES_IP
      ? [{ type: "A", name, host: d.domain, value: ctx.env.SITES_IP }]
      : [{ type: "CNAME", name, host: d.domain, value: cnameTarget(ctx) }]),
    { type: "TXT", name: name === "@" ? "_pebblo" : `_pebblo.${name}`, host: `_pebblo.${d.domain}`, value: `pebblo-verify=${d.token}` },
  ];
}

function domainDto(ctx: AppContext, d: DomainRow) {
  return {
    domain: d.domain,
    status: d.status,
    url: domainUrl(ctx, d.domain),
    records: records(ctx, d),
    ...(d.lastCheck ? { lastCheck: d.lastCheck } : {}),
  };
}

/** The address the site is shown at: the custom domain when that is the main one and verified. */
function liveUrl(ctx: AppContext, site: SiteRow, domain: DomainRow | undefined) {
  if (site.primary === "custom" && domain?.status === "verified") return domainUrl(ctx, domain.domain);
  return site.subdomain ? subdomainUrl(ctx, site.subdomain) : null;
}

export async function getSite(ctx: AppContext, workspaceId: string, projectId: string) {
  const p = await projectsService.get(ctx.db, workspaceId, projectId);
  const [site] = await ctx.db.select().from(sites).where(eq(sites.projectId, p.id)).limit(1);
  const [domain] = await ctx.db.select().from(domains).where(eq(domains.projectId, p.id)).limit(1);
  const history = await ctx.db
    .select({ id: deploys.id, createdAt: deploys.createdAt, summary: deploys.summary, bytes: deploys.bytes, fileCount: deploys.fileCount })
    .from(deploys)
    .where(eq(deploys.projectId, p.id))
    .orderBy(desc(deploys.createdAt));
  const live = site?.liveDeployId ?? null;
  return {
    projectId: p.id,
    live: !!live,
    url: site && live ? liveUrl(ctx, site, domain) : null,
    subdomain: site?.subdomain ?? null,
    subdomainUrl: site?.subdomain ? subdomainUrl(ctx, site.subdomain) : null,
    primary: site?.primary ?? "subdomain",
    sitesDomain: ctx.env.SITES_DOMAIN,
    domain: domain ? domainDto(ctx, domain) : null,
    deploys: history.map((d) => ({ id: d.id, createdAt: d.createdAt.toISOString(), summary: d.summary, bytes: d.bytes, files: d.fileCount, live: d.id === live })),
  };
}

export async function checkSubdomain(ctx: AppContext, name: string, projectId?: string) {
  const problem = subdomainProblem(name);
  if (problem) return { available: false, reason: problem };
  const [taken] = await ctx.db
    .select({ projectId: sites.projectId })
    .from(sites)
    .where(and(eq(sites.subdomain, name), ...(projectId ? [ne(sites.projectId, projectId)] : [])))
    .limit(1);
  return taken ? { available: false, reason: "That name is taken." } : { available: true };
}

const isUniqueViolation = (e: unknown) => (e as { code?: string; cause?: { code?: string } }).code === "23505" || (e as { cause?: { code?: string } }).cause?.code === "23505";

/** Publishes the project's current preview as a new deploy and makes it live. */
export async function publish(ctx: AppContext, workspaceId: string, userId: string, projectId: string, input: { target: "subdomain"; subdomain: string } | { target: "custom" }) {
  const p = await projectsService.get(ctx.db, workspaceId, projectId);
  if (p.takenDownAt) throw forbidden(`Pebblo took this site down for breaking the terms of service, so it cannot be published again. Reason: ${p.takenDownReason ?? "not given"}. Write to support if you think this is a mistake.`);
  const [b] = await ctx.db.select({ state: builderStates.state }).from(builderStates).where(eq(builderStates.projectId, p.id)).limit(1);
  const state = (b?.state ?? {}) as { html?: unknown; files?: { path?: unknown; content?: unknown }[]; versions?: { id?: string; summary?: string }[] };
  const html = typeof state.html === "string" ? state.html : "";
  if (!html.trim()) {
    throw badRequest(p.source === "built" ? "There is nothing to publish yet. Build the app first." : "Imported apps are published from your own hosting. Publishing here works for apps built in Pebblo.");
  }
  if (Buffer.byteLength(html) > MAX_PAGE_BYTES) throw badRequest("The page is larger than 5 MB. Upload big images as files in public/ and link to them instead of embedding them.");

  if (input.target === "subdomain") {
    const problem = subdomainProblem(input.subdomain);
    if (problem) throw badRequest(problem);
  } else {
    const [d] = await ctx.db.select().from(domains).where(eq(domains.projectId, p.id)).limit(1);
    if (d?.status !== "verified") throw conflict("Verify the custom domain first.");
    if (!customDomainsAllowed((await getSubscription(ctx.db, workspaceId)).plan)) throw new AppError(402, "limit_reached", "Custom domains are part of the Pro and Agency plans.");
  }

  const files = await collectFiles(ctx, p.id, html, state.files);
  const totalBytes = files.reduce((n, f) => n + f.bytes, 0);
  if (files.length > MAX_DEPLOY_FILES) throw badRequest(`A site can have up to ${MAX_DEPLOY_FILES} files.`);
  if (totalBytes > MAX_DEPLOY_BYTES) throw badRequest("The site's files add up to more than 150 MB.");

  const latest = state.versions?.[0];
  try {
    const deployId = await ctx.db.transaction(async (tx) => {
      const [deploy] = await tx
        .insert(deploys)
        .values({
          id: newId("dep"),
          projectId: p.id,
          workspaceId,
          html: null,
          // Fingerprint of the whole site: the same files give the same hash.
          sha256: sha256(files.map((f) => `${f.path}:${f.sha}`).sort().join("\n")),
          bytes: totalBytes,
          fileCount: files.length,
          versionId: typeof latest?.id === "string" ? latest.id : null,
          summary: typeof latest?.summary === "string" ? latest.summary.slice(0, 200) : null,
          createdBy: userId,
        })
        .returning();
      await tx.insert(deployFiles).values(files.map((f) => ({ deployId: deploy!.id, path: f.path, sha256: f.sha, bytes: f.bytes, contentType: f.contentType })));
      const set = { liveDeployId: deploy!.id, primary: input.target, ...(input.target === "subdomain" ? { subdomain: input.subdomain } : {}), updatedAt: new Date() };
      await tx.insert(sites).values({ projectId: p.id, workspaceId, ...set }).onConflictDoUpdate({ target: sites.projectId, set });
      // Old deploys beyond the last 20 go, except the live one.
      const keep = await tx.select({ id: deploys.id }).from(deploys).where(eq(deploys.projectId, p.id)).orderBy(desc(deploys.createdAt)).limit(KEEP_DEPLOYS);
      await tx.delete(deploys).where(and(eq(deploys.projectId, p.id), notInArray(deploys.id, [...keep.map((k) => k.id), deploy!.id])));
      return deploy!.id;
    });
    void deployId;
  } catch (e) {
    if (isUniqueViolation(e)) throw conflict("That name is taken.");
    throw e;
  }
  return markLive(ctx, workspaceId, p.id, "published", userId);
}

/**
 * Everything that goes live: the builder's page as /index.html, text files in the builder's public/
 * folder (public/about.html → /about), and uploaded files. Uploads win over builder files at the same path.
 */
async function collectFiles(ctx: AppContext, projectId: string, html: string, builderFiles: { path?: unknown; content?: unknown }[] | undefined) {
  const out = new Map<string, { path: string; sha: string; bytes: number; contentType: string }>();
  const page = await storeBlob(ctx, Buffer.from(html), "text/html; charset=utf-8");
  out.set("/index.html", { path: "/index.html", ...page, contentType: "text/html; charset=utf-8" });

  for (const f of builderFiles ?? []) {
    if (typeof f.path !== "string" || typeof f.content !== "string" || !f.path.startsWith("public/")) continue;
    const at = sitePathOf(f.path);
    if (at === "/index.html" || publicPathProblem(f.path) || !isTextFile(f.path)) continue;
    const body = Buffer.from(f.content);
    if (body.length > MAX_PAGE_BYTES) throw badRequest(`${f.path} is larger than 5 MB.`);
    const blob = await storeBlob(ctx, body, contentTypeOf(f.path)!);
    out.set(at, { path: at, ...blob, contentType: contentTypeOf(f.path)! });
  }
  const uploads = await ctx.db.select().from(projectAssets).where(eq(projectAssets.projectId, projectId));
  for (const a of uploads) {
    const at = sitePathOf(a.path);
    if (at === "/index.html") continue;
    out.set(at, { path: at, sha: a.sha256, bytes: a.bytes, contentType: a.contentType });
  }
  return [...out.values()];
}

/** Sets the project's status and address after the site changed, and clears cached pages. */
async function markLive(ctx: AppContext, workspaceId: string, projectId: string, event?: "published", actorId?: string) {
  const site = await getSite(ctx, workspaceId, projectId);
  const [p] = await ctx.db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
  await ctx.db
    .update(projects)
    .set({ liveUrl: site.url, status: site.live ? (p!.status === "needs_attention" ? "needs_attention" : "live") : p!.status === "live" ? "draft" : p!.status, updatedAt: new Date() })
    .where(eq(projects.id, projectId));
  if (event && site.url) {
    const where = site.url.replace(/^https?:\/\//, "");
    await ctx.db.insert(activity).values({ id: newId("act"), workspaceId, kind: "published", projectId, text: `${p!.name} is live at ${where}` });
    // Teammates hear about it in the bell; the person who published sees it on screen.
    await notifyMembers(ctx.db, workspaceId, { kind: "published", key: `published:${projectId}:${Date.now()}`, href: `/app/projects/${encodeURIComponent(projectId)}`, text: `${p!.name} is live at ${where}`, ...(actorId ? { except: actorId } : {}) });
  }
  forgetHost();
  return site;
}

export async function rollback(ctx: AppContext, workspaceId: string, projectId: string, deployId: string) {
  const p = await projectsService.get(ctx.db, workspaceId, projectId);
  if (p.takenDownAt) throw forbidden("Pebblo took this site down, so earlier versions cannot be restored.");
  const [d] = await ctx.db.select({ id: deploys.id }).from(deploys).where(and(eq(deploys.id, deployId), eq(deploys.projectId, p.id))).limit(1);
  if (!d) throw notFound("Deploy");
  const [site] = await ctx.db.update(sites).set({ liveDeployId: d.id, updatedAt: new Date() }).where(eq(sites.projectId, p.id)).returning();
  if (!site) throw conflict("Publish the project first.");
  return markLive(ctx, workspaceId, p.id);
}

export async function unpublish(ctx: AppContext, workspaceId: string, projectId: string) {
  const p = await projectsService.get(ctx.db, workspaceId, projectId);
  await ctx.db.update(sites).set({ liveDeployId: null, updatedAt: new Date() }).where(eq(sites.projectId, p.id));
  return markLive(ctx, workspaceId, p.id);
}

/* ---------- Custom domains ---------- */

export async function setDomain(ctx: AppContext, workspaceId: string, projectId: string, input: string) {
  const p = await projectsService.get(ctx.db, workspaceId, projectId);
  if (!customDomainsAllowed((await getSubscription(ctx.db, workspaceId)).plan)) throw new AppError(402, "limit_reached", "Custom domains are part of the Pro and Agency plans.");
  const domain = normalizeDomain(input);
  if (!domain) throw badRequest("Enter a domain like www.yoursalon.in.");
  const sitesHost = ctx.env.SITES_DOMAIN.replace(/:\d+$/, "");
  const ours = [sitesHost, ...ctx.env.APP_ORIGIN.map((o) => new URL(o).hostname), new URL(ctx.env.API_PUBLIC_URL).hostname];
  if (ours.some((h) => domain === h || domain.endsWith(`.${h}`))) throw badRequest("Use a domain you own. For a free address, use a subdomain instead.");
  const [taken] = await ctx.db.select({ projectId: domains.projectId }).from(domains).where(and(eq(domains.domain, domain), eq(domains.status, "verified"), ne(domains.projectId, p.id))).limit(1);
  if (taken) throw conflict("That domain is already connected to another Pebblo project.");

  const [existing] = await ctx.db.select().from(domains).where(eq(domains.projectId, p.id)).limit(1);
  if (existing?.domain === domain) return domainDto(ctx, existing);
  const values = { domain, token: randomBytes(12).toString("hex"), status: "pending" as const, lastCheck: null, verifiedAt: null };
  const [row] = await ctx.db
    .insert(domains)
    .values({ id: newId("dom"), projectId: p.id, workspaceId, ...values })
    .onConflictDoUpdate({ target: domains.projectId, set: values })
    .returning();
  // A changed domain stops serving the old one right away.
  await ctx.db.update(sites).set({ primary: "subdomain" }).where(eq(sites.projectId, p.id));
  await markLive(ctx, workspaceId, p.id);
  return domainDto(ctx, row!);
}

/** Looks up the DNS records. Ownership (TXT) and routing (CNAME or A) must both be right. */
export async function verifyDomain(ctx: AppContext, workspaceId: string, projectId: string) {
  const p = await projectsService.get(ctx.db, workspaceId, projectId);
  const [d] = await ctx.db.select().from(domains).where(eq(domains.projectId, p.id)).limit(1);
  if (!d) throw notFound("Domain");
  if (d.status === "verified") return domainDto(ctx, d);

  const txt = (await lookup(() => ctx.dns.resolveTxt(`_pebblo.${d.domain}`))).map((parts) => parts.join(""));
  const cnames = (await lookup(() => ctx.dns.resolveCname(d.domain))).map((c) => c.toLowerCase().replace(/\.$/, ""));
  const ips = ctx.env.SITES_IP ? await lookup(() => ctx.dns.resolve4(d.domain)) : [];
  const check: DnsCheck = {
    ownership: txt.includes(`pebblo-verify=${d.token}`) ? "ok" : "missing",
    routing: cnames.includes(cnameTarget(ctx)) || (ctx.env.SITES_IP && ips.includes(ctx.env.SITES_IP)) ? "ok" : cnames.length || ips.length ? "wrong" : "missing",
    ...(cnames[0] ? { found: cnames[0] } : ips[0] ? { found: ips[0] } : {}),
    checkedAt: new Date().toISOString(),
  };
  const ok = check.ownership === "ok" && check.routing === "ok";
  try {
    const [row] = await ctx.db
      .update(domains)
      .set({ lastCheck: check, ...(ok ? { status: "verified" as const, verifiedAt: new Date() } : {}) })
      .where(eq(domains.id, d.id))
      .returning();
    return domainDto(ctx, row!);
  } catch (e) {
    if (isUniqueViolation(e)) throw conflict("That domain is already connected to another Pebblo project.");
    throw e;
  }
}

export async function removeDomain(ctx: AppContext, workspaceId: string, projectId: string) {
  const p = await projectsService.get(ctx.db, workspaceId, projectId);
  await ctx.db.delete(domains).where(eq(domains.projectId, p.id));
  await ctx.db.update(sites).set({ primary: "subdomain" }).where(eq(sites.projectId, p.id));
  return markLive(ctx, workspaceId, p.id);
}

/** Makes the verified custom domain the main address (or switches back to the subdomain). */
export async function setPrimary(ctx: AppContext, workspaceId: string, projectId: string, primary: "subdomain" | "custom") {
  const p = await projectsService.get(ctx.db, workspaceId, projectId);
  const [site] = await ctx.db.select().from(sites).where(eq(sites.projectId, p.id)).limit(1);
  if (!site) throw conflict("Publish the project first.");
  if (primary === "custom") {
    const [d] = await ctx.db.select().from(domains).where(eq(domains.projectId, p.id)).limit(1);
    if (d?.status !== "verified") throw conflict("Verify the custom domain first.");
  } else if (!site.subdomain) {
    throw conflict("Choose a subdomain first.");
  }
  await ctx.db.update(sites).set({ primary, updatedAt: new Date() }).where(eq(sites.projectId, p.id));
  return markLive(ctx, workspaceId, p.id);
}
