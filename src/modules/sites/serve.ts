import type { FastifyReply, FastifyRequest } from "fastify";
import { and, eq, inArray } from "drizzle-orm";
import { deployFiles, deploys, domains, imageInfo, projects, sites, subscriptions } from "../../db/schema/index.ts";
import type { Env } from "../../config/env.ts";
import type { AppContext } from "../../plugins/context.ts";
import { readBlob } from "./files.ts";
import { pickVersion, RESIZABLE, variantsFor, type Variant } from "./images.ts";

type Target = { kind: "sub"; name: string } | { kind: "custom"; domain: string };
/** `width` and `variants` are set for images that have WebP versions. */
type SiteFile = { sha: string; contentType: string; bytes: number; width?: number; variants?: Variant[] };
/** A live site: its files by path, or (deploys made before multi-file sites) one page. */
type Page = { files?: Map<string, SiteFile>; legacy?: { html: string; etag: string }; redirect?: string; takenDown?: boolean };

const TTL_MS = 30_000;
const cache = new Map<string, { page: Page | null; at: number }>();

/** Clears cached pages after a publish, rollback or domain change (on this server; others catch up within 30 s). */
export function forgetHost() {
  cache.clear();
}

/** Which published site a Host header asks for, or null for Pebblo's own hosts. */
export function siteTarget(env: Env, rawHost: string | undefined): Target | null {
  const host = (rawHost ?? "").toLowerCase();
  if (!host) return null;
  const suffix = `.${env.SITES_DOMAIN}`;
  if (host.endsWith(suffix)) {
    const name = host.slice(0, -suffix.length);
    return name && !name.includes(".") ? { kind: "sub", name } : null;
  }
  const hostname = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  const ours = new Set(["localhost", "127.0.0.1", "::1", env.SITES_DOMAIN.replace(/:\d+$/, ""), new URL(env.API_PUBLIC_URL).hostname, ...env.APP_ORIGIN.map((o) => new URL(o).hostname)]);
  if (ours.has(hostname) || !hostname.includes(".") || /^[\d.]+$/.test(hostname)) return null;
  return { kind: "custom", domain: hostname };
}

async function load(ctx: AppContext, t: Target): Promise<Page | null> {
  const base = ctx.db
    .select({ deployId: deploys.id, html: deploys.html, sha: deploys.sha256, primary: sites.primary, projectId: sites.projectId, workspaceId: sites.workspaceId, takenDownAt: projects.takenDownAt })
    .from(sites)
    .innerJoin(deploys, eq(deploys.id, sites.liveDeployId))
    .innerJoin(projects, eq(projects.id, sites.projectId));
  const pageOf = async (row: { deployId: string; html: string | null; sha: string; takenDownAt: Date | null }): Promise<Page> => {
    if (row.takenDownAt) return { takenDown: true };
    if (row.html != null) return { legacy: { html: row.html, etag: `"${row.sha.slice(0, 32)}"` } };
    const rows = await ctx.db.select().from(deployFiles).where(eq(deployFiles.deployId, row.deployId));
    const images = rows.filter((f) => RESIZABLE.includes(f.contentType)).map((f) => f.sha256);
    const variants = await variantsFor(ctx, images);
    const sizes = new Map(images.length ? (await ctx.db.select().from(imageInfo).where(inArray(imageInfo.sha256, images))).map((i) => [i.sha256, i.width]) : []);
    return {
      files: new Map(
        rows.map((f) => [f.path, { sha: f.sha256, contentType: f.contentType, bytes: f.bytes, width: sizes.get(f.sha256) ?? undefined, variants: variants.get(f.sha256) }]),
      ),
    };
  };
  if (t.kind === "sub") {
    const [row] = await base.where(eq(sites.subdomain, t.name)).limit(1);
    if (!row) return null;
    if (row.takenDownAt) return { takenDown: true };
    // The custom domain is the main address: send visitors there.
    if (row.primary === "custom") {
      const [d] = await ctx.db.select({ domain: domains.domain }).from(domains).where(and(eq(domains.projectId, row.projectId), eq(domains.status, "verified"))).limit(1);
      if (d) return { redirect: `${ctx.env.NODE_ENV === "production" ? "https" : "http"}://${d.domain}` };
    }
    return pageOf(row);
  }
  const [d] = await ctx.db.select({ projectId: domains.projectId }).from(domains).where(and(eq(domains.domain, t.domain), eq(domains.status, "verified"))).limit(1);
  if (!d) return null;
  const [row] = await base.where(eq(sites.projectId, d.projectId)).limit(1);
  if (!row) return null;
  // Custom domains are a Pro and Agency feature; after a downgrade the subdomain keeps working.
  const [sub] = await ctx.db.select({ plan: subscriptions.plan }).from(subscriptions).where(eq(subscriptions.workspaceId, row.workspaceId)).limit(1);
  if (sub?.plan !== "pro" && sub?.plan !== "agency") return null;
  return pageOf(row);
}

async function pageFor(ctx: AppContext, t: Target) {
  const key = t.kind === "sub" ? `s:${t.name}` : `d:${t.domain}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.page;
  const page = await load(ctx, t);
  if (cache.size > 5000) cache.clear();
  cache.set(key, { page, at: Date.now() });
  return page;
}

const ROBOTS = "User-agent: *\nAllow: /\n";

/**
 * Which file a path shows. /about tries /about, /about.html and /about/index.html; a path ending in /
 * tries its index.html. Paths without an extension that match nothing show /index.html, so apps that
 * route in the browser (/book, /menu) work. Missing files (/logo.png) are 404.
 */
export function resolvePath(files: Map<string, unknown>, path: string): string | null {
  if (!path.startsWith("/") || path.includes("\0") || path.split("/").includes("..")) return null;
  const candidates = path.endsWith("/") ? [`${path}index.html`] : [path, `${path}.html`, `${path}/index.html`];
  for (const c of candidates) if (files.has(c)) return c;
  return /\.[a-z0-9]{1,12}$/i.test(path) || !files.has("/index.html") ? null : "/index.html";
}

async function sendFile(ctx: AppContext, reply: FastifyReply, file: SiteFile | null, status: number, head: boolean) {
  if (!file) return reply.status(status).header("cache-control", "no-store").type("text/html; charset=utf-8").send(notFoundPage("This page does not exist"));
  const body = await readBlob(ctx, file.sha);
  if (!body) {
    ctx.log.error({ sha: file.sha }, "a published file is missing from storage");
    ctx.errors.capture(new Error(`A published file is missing from storage: ${file.sha}`), { route: "published site file" });
    return reply.status(502).type("text/plain; charset=utf-8").send("This file is temporarily unavailable.");
  }
  reply.status(status).type(file.contentType).header("content-length", body.length);
  return reply.send(head ? undefined : body);
}

const notFoundPage = (message: string, title = "Not found") =>
  `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body style="font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;color:#333"><div style="text-align:center"><h1 style="font-size:22px">${message}</h1><p style="color:#777">Published with Pebblo</p></div></body></html>`;

/**
 * Serves published apps. Runs before routing: a request for <name>.<SITES_DOMAIN> or a connected custom
 * domain never reaches the API. Published pages are other people's code, so they get no Pebblo
 * cookies (separate domain) and none of the API's isolation headers that would stop their scripts.
 */
export function serveSites(ctx: AppContext) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const target = siteTarget(ctx.env, req.headers.host);
    if (!target) return;
    req.servedSite = true;
    for (const h of ["cross-origin-opener-policy", "cross-origin-resource-policy", "cross-origin-embedder-policy", "origin-agent-cluster", "x-frame-options", "access-control-allow-origin", "access-control-allow-credentials"]) reply.removeHeader(h);
    reply.header("x-content-type-options", "nosniff").header("referrer-policy", "strict-origin-when-cross-origin");

    if (req.method !== "GET" && req.method !== "HEAD") {
      return reply.status(405).header("allow", "GET, HEAD").type("text/plain; charset=utf-8").send("Method not allowed");
    }
    const page = await pageFor(ctx, target);
    if (!page) {
      return reply.status(404).header("cache-control", "no-store").type("text/html; charset=utf-8").send(notFoundPage(target.kind === "sub" ? "Nothing is published here yet" : "This domain is not connected to a published app"));
    }
    if (page.takenDown) {
      return reply.status(451).header("cache-control", "no-store").header("x-robots-tag", "noindex").type("text/html; charset=utf-8").send(notFoundPage("This site has been taken down for breaking Pebblo's terms of service", "Taken down"));
    }
    if (page.redirect) return reply.redirect(`${page.redirect}${req.url}`, 301);
    let path: string;
    try {
      path = decodeURIComponent(req.url.split("?")[0]!);
    } catch {
      return reply.status(400).type("text/plain; charset=utf-8").send("Bad address");
    }
    const head = req.method === "HEAD";
    const hasExt = /\.[a-z0-9]{1,12}$/i.test(path);

    if (page.legacy) {
      if (path === "/robots.txt") return reply.type("text/plain; charset=utf-8").header("cache-control", "public, max-age=300").send(ROBOTS);
      if (hasExt && !/\.html?$/i.test(path)) return reply.status(404).type("text/plain; charset=utf-8").send("Not found");
      reply.header("etag", page.legacy.etag).header("cache-control", "public, max-age=0, must-revalidate");
      if (req.headers["if-none-match"] === page.legacy.etag) return reply.status(304).send();
      return reply.type("text/html; charset=utf-8").send(head ? undefined : page.legacy.html);
    }

    const at = resolvePath(page.files!, path);
    if (!at) {
      if (path === "/robots.txt") return reply.type("text/plain; charset=utf-8").header("cache-control", "public, max-age=300").send(ROBOTS);
      return sendFile(ctx, reply, page.files!.get("/404.html") ?? null, 404, head);
    }
    let file = page.files!.get(at)!;
    if (file.variants?.length) {
      // Same address, best format: WebP for browsers that take it, resized with ?w=640.
      reply.header("vary", "Accept");
      const w = Number(new URLSearchParams(req.url.split("?")[1] ?? "").get("w")) || null;
      const v = pickVersion(file, /image\/webp/.test(String(req.headers.accept ?? "")), w && w > 0 && w <= 4000 ? w : null);
      if (v) file = { sha: v.sha, bytes: v.bytes, contentType: "image/webp" };
    }
    const etag = `"${file.sha.slice(0, 32)}"`;
    reply.header("etag", etag).header("cache-control", file.contentType.startsWith("text/html") ? "public, max-age=0, must-revalidate" : "public, max-age=300");
    if (req.headers["if-none-match"] === etag) return reply.status(304).send();
    return sendFile(ctx, reply, file, 200, head);
  };
}

/**
 * For the TLS proxy (Caddy's on-demand TLS "ask"): may a certificate be issued for this host?
 * Yes only for a live subdomain or a verified custom domain, so nobody can make us request certificates
 * for random names.
 */
export async function tlsAllowed(ctx: AppContext, host: string) {
  const t = siteTarget(ctx.env, host);
  if (!t) return false;
  if (t.kind === "custom") {
    const [d] = await ctx.db.select({ id: domains.id }).from(domains).where(and(eq(domains.domain, t.domain), eq(domains.status, "verified"))).limit(1);
    return !!d;
  }
  const [s] = await ctx.db.select({ live: sites.liveDeployId }).from(sites).where(eq(sites.subdomain, t.name)).limit(1);
  return !!s?.live;
}
