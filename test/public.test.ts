import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, like } from "drizzle-orm";
import { supportTickets, waitlist } from "../src/db/schema/index.ts";
import { isBlockedAddress, publicFetch } from "../src/lib/public-fetch.ts";
import { clearQuickCheckCache, normalizeSiteUrl } from "../src/modules/public/quick-check.ts";
import { client, setup } from "./helpers.ts";

const html = (head: string, body = "") => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
const goodHead = `<title>Good Shop</title><meta name="description" content="Handmade things from Pune."><meta property="og:title" content="Good Shop"><meta name="viewport" content="width=device-width">`;
const secure = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "content-type": "text/html",
};

/** A few made-up sites the Quick Check can visit. */
function fakeWeb() {
  const hits: string[] = [];
  const res = (body: string, status = 200, headers: Record<string, string> = { "content-type": "text/html" }) => new Response(body, { status, headers });
  const fetch = async (input: string | URL | Request) => {
    const url = new URL(String(input));
    hits.push(url.href);
    const site = url.hostname;
    if (site === "down-shop.in") throw new Error("ECONNREFUSED");
    if (site === "good-shop.in") {
      if (url.protocol === "http:") return res("", 301, { location: "https://good-shop.in/" });
      if (url.pathname === "/") return res(html(goodHead, `<script src="/assets/app.js"></script>`), 200, secure);
      if (url.pathname === "/assets/app.js") return res("console.log('hi')", 200, { "content-type": "text/javascript" });
      // A single-page app answers every path with its page: that is not an exposed file.
      return res(html(goodHead), 200, secure);
    }
    if (site === "leaky-shop.in") {
      if (url.protocol === "http:") return res(html(""));
      if (url.pathname === "/") return res(html("<title>Leaky</title>", `<script src="/assets/app.js"></script><script src="https://cdn.other.com/x.js"></script>`), 200, { "content-type": "text/html", server: "nginx/1.18.0", "set-cookie": "session=abc; Path=/" });
      if (url.pathname === "/assets/app.js") return res(`const stripe = "sk_live_${"a1B2c3D4e5F6g7H8i9J0"}";`, 200, { "content-type": "text/javascript" });
      if (url.pathname === "/.env") return res("DATABASE_URL=postgres://u:p@db/x\nRAZORPAY_KEY_SECRET=abc\n", 200, { "content-type": "text/plain" });
      return res("not found", 404);
    }
    return res("not found", 404);
  };
  return { fetch: fetch as typeof globalThis.fetch, hits };
}

const dns = {
  resolve4: async (name: string) => (name === "intranet-shop.in" ? ["10.0.0.5"] : ["203.0.113.10"]),
  resolveTxt: async () => [],
  resolveCname: async () => [],
};

describe("contact form and waitlist", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => (t = await setup({ env: { SUPPORT_EMAIL: "support@pebblo.test" } })));
  afterAll(() => t.close());

  it("emails the message to support with the visitor as reply-to, and nothing to the visitor", async () => {
    const c = client(t.app);
    const res = await c.post("/public/contact", { name: "Meera", email: "Meera@Example.com", message: "Do you support Shopify stores?", page: "/contact" });
    expect(res.status).toBe(201);
    expect(res.body.ticketId).toMatch(/^SR-[A-Z0-9]{6}$/);
    const sent = t.mailer.sent.filter((m) => m.to === "support@pebblo.test");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ replyTo: "meera@example.com" });
    expect(sent[0]!.subject).toBe(`[${res.body.ticketId}] Contact form: Do you support Shopify stores?`);
    expect(sent[0]!.text).toContain("No account: sent from the website's contact form");
    expect(sent[0]!.text).toContain("not verified");
    expect(t.mailer.sent.some((m) => m.to === "meera@example.com")).toBe(false);

    expect((await c.post("/public/contact", { name: "M", email: "nope", message: "short" })).status).toBe(400);
  });

  it("quietly drops bots that fill the hidden field", async () => {
    const before = (await t.db.select().from(supportTickets)).length;
    const res = await client(t.app).post("/public/contact", { name: "Bot", email: "bot@spam.test", message: "Cheap followers here!!!", website: "http://spam.test" });
    expect(res.status).toBe(201);
    expect((await t.db.select().from(supportTickets)).length).toBe(before);
  });

  it("adds an address to the waitlist once", async () => {
    const c = client(t.app);
    expect((await c.post("/public/waitlist", { email: "Ravi@Example.com", source: "footer" })).body).toEqual({ ok: true });
    expect((await c.post("/public/waitlist", { email: "ravi@example.com", source: "footer" })).body).toEqual({ ok: true });
    const rows = await t.db.select().from(waitlist).where(eq(waitlist.email, "ravi@example.com"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.source).toBe("site:footer");
    await c.post("/public/waitlist", { email: "bot@spam.test", website: "x" });
    expect(await t.db.select().from(waitlist).where(like(waitlist.email, "bot@%"))).toHaveLength(0);
  });
});

describe("quick check", () => {
  const web = fakeWeb();
  let t: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => (t = await setup({ fetch: web.fetch, dns: dns as never })));
  afterAll(() => t.close());
  beforeEach(() => clearQuickCheckCache());
  const check = (url: string) => client(t.app).post("/public/quick-check", { url });

  it("cleans up addresses and refuses ones it must not visit", () => {
    expect(normalizeSiteUrl("MyShop.in/about?x=1")).toBe("https://myshop.in");
    expect(normalizeSiteUrl("http://shop.co.in")).toBe("https://shop.co.in");
    for (const bad of ["localhost", "127.0.0.1", "http://10.0.0.1", "intranet", "shop.in:8080", "user:pw@shop.in", "printer.local", "api.internal"]) expect(normalizeSiteUrl(bad)).toBeNull();
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) expect(isBlockedAddress(ip)).toBe(true);
    for (const ip of ["203.0.113.10", "8.8.8.8", "2606:4700::1111"]) expect(isBlockedAddress(ip)).toBe(false);
  });

  it("the real fetch refuses private addresses when it connects", async () => {
    await expect(publicFetch()("http://localhost:9/")).rejects.toThrow(/private address/);
  });

  it("a well set-up site scores 100", async () => {
    const res = await check("good-shop.in");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ url: "https://good-shop.in", score: 100, findings: [] });
    expect(res.body.skipped).toContain("Database rules");
  });

  it("finds a key in the scripts, a public .env, weak headers and a plain cookie, without repeating the key", async () => {
    const res = await check("https://leaky-shop.in/pricing");
    const ids = res.body.findings.map((f: { id: string }) => f.id);
    expect(ids.slice(0, 2).sort()).toEqual(["bundle-key", "dotenv"]);
    expect(ids).toEqual(expect.arrayContaining(["http-open", "hsts", "csp", "frame", "nosniff", "version", "cookie", "meta", "viewport"]));
    expect(ids).not.toContain("git");
    expect(res.body.score).toBeLessThanOrEqual(69);
    expect(JSON.stringify(res.body)).not.toContain("a1B2c3D4");
    expect(res.body.findings[0].teaser + res.body.findings[1].teaser).toContain("Stripe live secret key");
    // Scripts from other sites are not fetched.
    expect(web.hits.some((h) => h.includes("cdn.other.com"))).toBe(false);
  });

  it("answers repeat checks from a short cache", async () => {
    await check("good-shop.in");
    const before = web.hits.length;
    await check("https://good-shop.in/");
    expect(web.hits.length).toBe(before);
  });

  it("explains sites it cannot or must not reach", async () => {
    expect((await check("down-shop.in")).status).toBe(422);
    const internal = await check("intranet-shop.in");
    expect(internal.status).toBe(400);
    expect(internal.body.error.message).toContain("private network");
    expect((await check("localhost")).status).toBe(400);
  });
});
