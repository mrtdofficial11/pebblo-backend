import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { API_PREFIX } from "../src/app.ts";
import { blobs, deploys, sites } from "../src/db/schema/index.ts";
import { memoryStorage } from "../src/lib/storage.ts";
import { collectGarbage } from "../src/modules/sites/files.ts";
import { forgetHost, resolvePath } from "../src/modules/sites/serve.ts";
import { ORIGIN, setup, signUp } from "./helpers.ts";

const storage = memoryStorage();
let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup({ storage, env: { SITES_DOMAIN: "sites.test" } })));
afterAll(() => t.close());

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const file = (path: string, content: string) => ({ path, content, language: "text" });
const builder = (html: string, files: { path: string; content: string; language: string }[] = [], summary = "v1") => ({
  messages: [],
  files,
  html,
  versions: [{ id: `v-${summary}`, summary, at: new Date().toISOString(), author: "Asha", snapshot: {} }],
});
const visit = (host: string, url = "/", method: "GET" | "HEAD" = "GET") => t.app.inject({ method, url, headers: { host } });

async function project() {
  const s = await signUp(t.app);
  const p = (await s.c.post("/projects", { name: "Glow Salon" })).body;
  return { ...s, id: p.id as string };
}

/** Uploads raw bytes the way the app does. */
const upload = (s: Awaited<ReturnType<typeof project>>, path: string, body: Buffer, cookieFrom = s) =>
  t.app.inject({
    method: "PUT",
    url: `${API_PREFIX}/projects/${s.id}/assets?path=${encodeURIComponent(path)}`,
    headers: { "content-type": "application/octet-stream", origin: ORIGIN, cookie: cookieFrom.c.cookie() },
    payload: body,
  });

describe("paths", () => {
  it("resolves pages, folders and browser routes", () => {
    const files = new Map(["/index.html", "/about.html", "/blog/index.html", "/styles.css"].map((p) => [p, 1]));
    expect(resolvePath(files, "/")).toBe("/index.html");
    expect(resolvePath(files, "/about")).toBe("/about.html");
    expect(resolvePath(files, "/about.html")).toBe("/about.html");
    expect(resolvePath(files, "/blog")).toBe("/blog/index.html");
    expect(resolvePath(files, "/blog/")).toBe("/blog/index.html");
    expect(resolvePath(files, "/book/123")).toBe("/index.html");
    expect(resolvePath(files, "/missing.png")).toBeNull();
    expect(resolvePath(files, "/../etc/passwd")).toBeNull();
  });
});

describe("uploads", () => {
  it("accepts real files in public/ and refuses the rest", async () => {
    const s = await project();
    const ok = await upload(s, "public/images/logo.png", png);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ path: "public/images/logo.png", sitePath: "/images/logo.png", bytes: png.length, contentType: "image/png" });

    expect((await upload(s, "public/evil.png", Buffer.from("<script>alert(1)</script>"))).json().error.message).toMatch(/not a real \.png/);
    expect((await upload(s, "public/tool.exe", Buffer.from("MZ"))).json().error.message).toMatch(/cannot be published/);
    expect((await upload(s, "src/logo.png", png)).json().error.message).toMatch(/public\//);
    expect((await upload(s, "public/../logo.png", png)).statusCode).toBe(400);
    expect((await upload(s, "public/.env.png", png)).statusCode).toBe(400);

    const list = (await s.c.get(`/projects/${s.id}/assets`)).body;
    expect(list.map((a: { path: string }) => a.path)).toEqual(["public/images/logo.png"]);
  });

  it("shows uploads in the builder's preview, locked down, to members only", async () => {
    const s = await project();
    await upload(s, "public/logo.png", png);
    const raw = await t.app.inject({ url: `${API_PREFIX}/projects/${s.id}/assets/raw/logo.png`, headers: { cookie: s.c.cookie() } });
    expect(raw.statusCode).toBe(200);
    expect(raw.rawPayload.equals(png)).toBe(true);
    expect(raw.headers["content-security-policy"]).toContain("sandbox");
    expect(raw.headers["x-content-type-options"]).toBe("nosniff");

    const stranger = await project();
    expect((await t.app.inject({ url: `${API_PREFIX}/projects/${s.id}/assets/raw/logo.png`, headers: { cookie: stranger.c.cookie() } })).statusCode).toBe(404);
    expect((await upload(s, "public/x.png", png, stranger)).statusCode).toBe(404);
  });
});

describe("multi-file sites", () => {
  it("publishes the page, public/ files and uploads, each served with its own type", async () => {
    const s = await project();
    await upload(s, "public/images/logo.png", png);
    await s.c.put(
      `/projects/${s.id}/builder`,
      builder(`<!doctype html><html><head><link rel="stylesheet" href="/styles.css"></head><body><img src="/images/logo.png"><a href="/about">About</a></body></html>`, [
        file("public/about.html", "<!doctype html><h1>About us</h1>"),
        file("public/styles.css", "body { color: #333 }"),
        file("public/404.html", "<h1>Lost? Go home</h1>"),
        file("src/App.tsx", "export {}"),
      ]),
    );
    const site = (await s.c.post(`/projects/${s.id}/publish`, { target: "subdomain", subdomain: "glow-files" })).body;
    expect(site.deploys[0]).toMatchObject({ files: 5, live: true });

    const host = "glow-files.sites.test";
    expect((await visit(host)).body).toContain('<img src="/images/logo.png">');
    const about = await visit(host, "/about");
    expect(about.body).toBe("<!doctype html><h1>About us</h1>");
    expect(about.headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
    const css = await visit(host, "/styles.css");
    expect(css.headers["content-type"]).toBe("text/css; charset=utf-8");
    expect(css.headers["cache-control"]).toBe("public, max-age=300");
    const logo = await visit(host, "/images/logo.png");
    expect(logo.headers["content-type"]).toBe("image/png");
    expect(logo.rawPayload.equals(png)).toBe(true);
    expect((await visit(host, "/book/today")).body).toContain("/styles.css");
    const missing = await visit(host, "/nope.jpg");
    expect(missing.statusCode).toBe(404);
    expect(missing.body).toBe("<h1>Lost? Go home</h1>");
    expect((await visit(host, "/src/App.tsx")).statusCode).toBe(404);
    const head = await visit(host, "/images/logo.png", "HEAD");
    expect(head.statusCode).toBe(200);
    expect(head.headers["content-length"]).toBe(String(png.length));
    expect(head.body).toBe("");
  });

  it("stores each file once, rolls back to the old files, and cleans up what nothing uses", async () => {
    const s = await project();
    await upload(s, "public/logo.png", png);
    await s.c.put(`/projects/${s.id}/builder`, builder("<h1>One</h1>", [file("public/a.css", "a{}")], "one"));
    await s.c.post(`/projects/${s.id}/publish`, { target: "subdomain", subdomain: "glow-dedupe" });
    const before = storage.objects.size;
    await s.c.post(`/projects/${s.id}/publish`, { target: "subdomain", subdomain: "glow-dedupe" });
    expect(storage.objects.size).toBe(before);

    await s.c.put(`/projects/${s.id}/builder`, builder("<h1>Two</h1>", [file("public/a.css", "a{color:red}")], "two"));
    const third = (await s.c.post(`/projects/${s.id}/publish`, { target: "subdomain", subdomain: "glow-dedupe" })).body;
    expect((await visit("glow-dedupe.sites.test", "/a.css")).body).toBe("a{color:red}");
    await s.c.post(`/projects/${s.id}/deploys/${third.deploys.at(-1).id}/rollback`);
    expect((await visit("glow-dedupe.sites.test", "/a.css")).body).toBe("a{}");

    // An upload nobody publishes is cleaned up a day later; files in deploys stay.
    const lonely = Buffer.concat([png, Buffer.from("x")]);
    await upload(s, "public/unused.png", lonely);
    await t.app.inject({ method: "DELETE", url: `${API_PREFIX}/projects/${s.id}/assets?path=public/unused.png`, headers: { cookie: s.c.cookie(), origin: ORIGIN } });
    const countBlobs = async () => (await t.db.select().from(blobs)).length;
    const n = await countBlobs();
    expect(await collectGarbage(t.app.ctx)).toBe(0); // too new
    expect(await collectGarbage(t.app.ctx, new Date(Date.now() + 2 * 86_400_000))).toBe(1);
    expect(await countBlobs()).toBe(n - 1);
    forgetHost();
    expect((await visit("glow-dedupe.sites.test", "/logo.png")).statusCode).toBe(200);
  });

  it("still serves sites published before multi-file deploys", async () => {
    const s = await project();
    await s.c.put(`/projects/${s.id}/builder`, builder("<h1>Old</h1>"));
    const site = (await s.c.post(`/projects/${s.id}/publish`, { target: "subdomain", subdomain: "glow-legacy" })).body;
    await t.db.update(deploys).set({ html: "<h1>Legacy page</h1>" }).where(eq(deploys.id, site.deploys[0].id));
    await t.db.update(sites).set({ updatedAt: new Date() }).where(eq(sites.projectId, s.id));
    forgetHost();
    expect((await visit("glow-legacy.sites.test", "/anything")).body).toBe("<h1>Legacy page</h1>");
  });
});
