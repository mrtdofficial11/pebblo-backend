import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { API_PREFIX } from "../src/app.ts";
import type { DnsResolver } from "../src/modules/sites/dns.ts";
import { forgetHost } from "../src/modules/sites/serve.ts";
import { normalizeDomain, recordName, subdomainProblem } from "../src/modules/sites/names.ts";
import { setup, signUp } from "./helpers.ts";
import { eq } from "drizzle-orm";
import { subscriptions } from "../src/db/schema/index.ts";

/** A DNS zone we control: name → records. */
function fakeDns() {
  const txt = new Map<string, string[][]>();
  const cname = new Map<string, string[]>();
  const a = new Map<string, string[]>();
  const get = <T>(m: Map<string, T[]>, n: string) => {
    const v = m.get(n);
    if (!v) throw Object.assign(new Error("no data"), { code: "ENODATA" });
    return v;
  };
  const resolver: DnsResolver = { resolveTxt: async (n) => get(txt, n), resolveCname: async (n) => get(cname, n), resolve4: async (n) => get(a, n) };
  return { resolver, txt, cname, a };
}

const page = (title: string) => `<!DOCTYPE html><html><head><title>${title}</title></head><body><h1>${title}</h1><script>console.log(1)</script></body></html>`;
const builder = (html: string, summary = "First version") => ({ messages: [], files: [], html, versions: [{ id: `v-${summary}`, summary, at: new Date().toISOString(), author: "Asha", snapshot: {} }] });

describe("names", () => {
  it("checks subdomains and domains", () => {
    expect(subdomainProblem("glow-salon")).toBeNull();
    expect(subdomainProblem("ab")).toMatch(/3 characters/);
    expect(subdomainProblem("admin")).toMatch(/reserved/);
    expect(subdomainProblem("-glow")).toMatch(/hyphen/);
    expect(normalizeDomain("https://WWW.Yoursalon.in/book?x=1")).toBe("www.yoursalon.in");
    expect(normalizeDomain("café.in")).toBe("xn--caf-dma.in");
    expect(normalizeDomain("localhost")).toBeNull();
    expect(normalizeDomain("1.2.3.4")).toBeNull();
    expect(normalizeDomain("user@evil.com")).toBeNull();
    expect(recordName("www.yoursalon.in")).toBe("www");
    expect(recordName("yoursalon.in")).toBe("@");
    expect(recordName("yoursalon.co.in")).toBe("@");
    expect(recordName("book.yoursalon.co.in")).toBe("book");
  });
});

describe("publishing", () => {
  const dns = fakeDns();
  let t: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => (t = await setup({ dns: dns.resolver, env: { SITES_DOMAIN: "sites.test", SITES_IP: "203.0.113.10" } })));
  afterAll(() => t.close());

  const visit = (host: string, url = "/", headers: Record<string, string> = {}) => t.app.inject({ method: "GET", url, headers: { host, ...headers } });

  async function project(plan?: string, html = page("Glow Salon")) {
    const s = await signUp(t.app);
    if (plan) await s.c.post("/billing/subscription/change", { plan, cycle: "monthly", currency: "INR" });
    const p = (await s.c.post("/projects", { name: "Glow Salon" })).body;
    await s.c.put(`/projects/${p.id}/builder`, builder(html));
    return { ...s, id: p.id as string };
  }

  it("publishes to a subdomain, serves it on every path, and marks the project live", async () => {
    const s = await project();
    expect((await s.c.get("/sites/subdomains/glow")).body).toEqual({ available: true });
    const site = (await s.c.post(`/projects/${s.id}/publish`, { target: "subdomain", subdomain: "glow" })).body;
    expect(site).toMatchObject({ live: true, url: "http://glow.sites.test", subdomain: "glow" });
    expect(site.deploys).toHaveLength(1);

    const home = await visit("glow.sites.test");
    expect(home.statusCode).toBe(200);
    expect(home.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(home.body).toContain("<h1>Glow Salon</h1>");
    expect(home.headers["set-cookie"]).toBeUndefined();
    expect(home.headers["cross-origin-resource-policy"]).toBeUndefined();
    expect((await visit("glow.sites.test", "/book?service=hair")).body).toContain("Glow Salon");
    expect((await visit("glow.sites.test", "/logo.png")).statusCode).toBe(404);
    expect((await visit("glow.sites.test", "/robots.txt")).body).toContain("Allow: /");
    expect((await visit("glow.sites.test", "/", { "if-none-match": home.headers.etag as string })).statusCode).toBe(304);
    // The API is not reachable through a site's address.
    expect((await visit("glow.sites.test", `${API_PREFIX}/auth/me`)).body).toContain("Glow Salon");
    expect((await t.app.inject({ method: "POST", url: "/", headers: { host: "glow.sites.test" } })).statusCode).toBe(405);

    const proj = (await s.c.get(`/projects/${s.id}`)).body;
    expect(proj).toMatchObject({ status: "live", liveUrl: "http://glow.sites.test" });
    const other = await project();
    expect((await other.c.get(`/sites/subdomains/glow`)).body).toEqual({ available: false, reason: "That name is taken." });
    expect((await other.c.post(`/projects/${other.id}/publish`, { target: "subdomain", subdomain: "glow" })).status).toBe(409);
    expect((await visit("nobody.sites.test")).statusCode).toBe(404);
  });

  it("refuses empty pages and keeps every deploy for rollback", async () => {
    const empty = await project(undefined, "");
    expect((await empty.c.post(`/projects/${empty.id}/publish`, { target: "subdomain", subdomain: "empty-one" })).body.error.message).toMatch(/nothing to publish/i);

    const s = await project();
    await s.c.post(`/projects/${s.id}/publish`, { target: "subdomain", subdomain: "roll-back" });
    await s.c.put(`/projects/${s.id}/builder`, builder(page("Version two"), "Second version"));
    const second = (await s.c.post(`/projects/${s.id}/publish`, { target: "subdomain", subdomain: "roll-back" })).body;
    expect((await visit("roll-back.sites.test")).body).toContain("Version two");
    expect(second.deploys.map((d: { summary: string; live: boolean }) => [d.summary, d.live])).toEqual([["Second version", true], ["First version", false]]);

    await s.c.post(`/projects/${s.id}/deploys/${second.deploys[1].id}/rollback`);
    expect((await visit("roll-back.sites.test")).body).toContain("<h1>Glow Salon</h1>");

    const off = (await s.c.post(`/projects/${s.id}/unpublish`)).body;
    expect(off).toMatchObject({ live: false, url: null, subdomain: "roll-back" });
    expect((await visit("roll-back.sites.test")).statusCode).toBe(404);
    expect((await s.c.get(`/projects/${s.id}`)).body.status).toBe("draft");
    // The name stays with the project.
    expect((await (await project()).c.get("/sites/subdomains/roll-back")).body.available).toBe(false);
  });

  it("keeps sites private to their workspace's members", async () => {
    const s = await project();
    const stranger = await signUp(t.app);
    expect((await stranger.c.get(`/projects/${s.id}/site`)).status).toBe(404);
    expect((await stranger.c.post(`/projects/${s.id}/publish`, { target: "subdomain", subdomain: "stolen" })).status).toBe(404);
  });

  it("custom domains: Pro only, verified by DNS, then served and preferred", async () => {
    const free = await project();
    expect((await free.c.put(`/projects/${free.id}/domain`, { domain: "www.free.in" })).status).toBe(402);

    const s = await project("pro");
    await s.c.post(`/projects/${s.id}/publish`, { target: "subdomain", subdomain: "glow-pro" });
    expect((await s.c.put(`/projects/${s.id}/domain`, { domain: "glow.sites.test" })).status).toBe(400);
    const d = (await s.c.put(`/projects/${s.id}/domain`, { domain: "https://www.GlowSalon.in/" })).body;
    expect(d).toMatchObject({ domain: "www.glowsalon.in", status: "pending" });
    const [cname, txt] = d.records;
    expect(cname).toEqual({ type: "CNAME", name: "www", host: "www.glowsalon.in", value: "cname.sites.test" });
    expect(txt).toMatchObject({ type: "TXT", name: "_pebblo.www", host: "_pebblo.www.glowsalon.in" });

    // Not served, and no certificate, before verification.
    expect((await visit("www.glowsalon.in")).statusCode).toBe(404);
    expect((await t.app.inject({ url: "/internal/tls-allowed?domain=www.glowsalon.in" })).statusCode).toBe(404);
    expect((await s.c.post(`/projects/${s.id}/publish`, { target: "custom" })).status).toBe(409);

    let check = (await s.c.post(`/projects/${s.id}/domain/verify`)).body;
    expect(check).toMatchObject({ status: "pending", lastCheck: { ownership: "missing", routing: "missing" } });
    dns.cname.set("www.glowsalon.in", ["somewhere-else.net."]);
    dns.txt.set("_pebblo.www.glowsalon.in", [["pebblo-verify=wrong"]]);
    check = (await s.c.post(`/projects/${s.id}/domain/verify`)).body;
    expect(check.lastCheck).toMatchObject({ ownership: "missing", routing: "wrong", found: "somewhere-else.net" });

    dns.cname.set("www.glowsalon.in", ["cname.sites.test."]);
    dns.txt.set("_pebblo.www.glowsalon.in", [["v=spf1 -all"], [txt.value.slice(0, 10), txt.value.slice(10)]]);
    check = (await s.c.post(`/projects/${s.id}/domain/verify`)).body;
    expect(check.status).toBe("verified");
    expect((await t.app.inject({ url: "/internal/tls-allowed?domain=www.glowsalon.in" })).statusCode).toBe(200);
    expect((await t.app.inject({ url: "/internal/tls-allowed?domain=glow-pro.sites.test" })).statusCode).toBe(200);
    expect((await t.app.inject({ url: "/internal/tls-allowed?domain=random.example.com" })).statusCode).toBe(404);

    const site = (await s.c.post(`/projects/${s.id}/publish`, { target: "custom" })).body;
    expect(site.url).toBe("http://www.glowsalon.in");
    expect((await visit("www.glowsalon.in", "/menu")).body).toContain("Glow Salon");
    const redirect = await visit("glow-pro.sites.test", "/menu");
    expect(redirect.statusCode).toBe(301);
    expect(redirect.headers.location).toBe("http://www.glowsalon.in/menu");

    // Another workspace cannot take a verified domain.
    const rival = await project("pro");
    expect((await rival.c.put(`/projects/${rival.id}/domain`, { domain: "www.glowsalon.in" })).status).toBe(409);

    // A downgrade waits for the renewal: the paid-for period keeps the custom domain.
    const change = await s.c.post("/billing/subscription/change", { plan: "free", cycle: "monthly", currency: "INR" });
    expect(change.body).toMatchObject({ plan: "pro", scheduledChange: { plan: "free" } });
    forgetHost(); // served pages are cached for up to 30 seconds
    expect((await visit("www.glowsalon.in")).statusCode).toBe(200);
    // Once the period has ended, the custom domain stops; the subdomain keeps working.
    await t.db.update(subscriptions).set({ renewsAt: new Date(Date.now() - 1000) }).where(eq(subscriptions.workspaceId, s.user.workspaceId));
    expect((await s.c.get("/billing/subscription")).body.plan).toBe("free");
    forgetHost();
    expect((await visit("www.glowsalon.in")).statusCode).toBe(404);
  });

  it("apex domains get an A record", async () => {
    const s = await project("pro");
    const d = (await s.c.put(`/projects/${s.id}/domain`, { domain: "glowsalon.co.in" })).body;
    expect(d.records[0]).toEqual({ type: "A", name: "@", host: "glowsalon.co.in", value: "203.0.113.10" });
    expect(d.records[1]).toMatchObject({ type: "TXT", name: "_pebblo", host: "_pebblo.glowsalon.co.in" });
    dns.a.set("glowsalon.co.in", ["203.0.113.10"]);
    dns.txt.set("_pebblo.glowsalon.co.in", [[d.records[1].value]]);
    expect((await s.c.post(`/projects/${s.id}/domain/verify`)).body.status).toBe("verified");
  });
});
