import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { API_PREFIX } from "../src/app.ts";
import { connections } from "../src/db/schema/index.ts";
import { whenIdle } from "../src/modules/scans/service.ts";
import { readZip } from "../src/modules/imports/unzip.ts";
import { fakeGitHub, zipOf, type FakeRepo } from "./fixtures/fake-github.ts";
import { ORIGIN, setup, signUp } from "./helpers.ts";

const page = `<!doctype html>
<html lang="en"><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'self'">
<title>Glow Salon</title><meta name="description" content="Book a haircut">
</head><body><div id="root"></div></body></html>`;

const salon: FakeRepo = {
  fullName: "asha-dev/glow-salon",
  private: true,
  branch: "main",
  sha: "a1b2c3d4e5f6",
  files: {
    "index.html": page,
    "package.json": JSON.stringify({ dependencies: { react: "^18.3.1", "@supabase/supabase-js": "^2.45.0", razorpay: "^2.9.4" }, devDependencies: { vite: "^5.4.0", typescript: "^5.6.0" } }),
    "package-lock.json": "{}",
    "tsconfig.json": "{}",
    "src/lib/supabase.ts": 'import { createClient } from "@supabase/supabase-js";\nexport const supabase = createClient(url, anon);\nsupabase.auth.getUser();\n',
    "src/lib/payments.ts": 'import Razorpay from "razorpay";\nexport const rp = new Razorpay({ key_id: "rzp_live_abcdefgh", key_secret: "Xy9TqLmN3pQr8sVw" });\n',
    "supabase/schema.sql": "create table public.bookings (id uuid primary key);\nalter table bookings enable row level security;\n",
    ".env": "RAZORPAY_KEY_SECRET=Xy9TqLmN3pQr8sVw\n",
    "node_modules/razorpay/index.js": "module.exports = {}",
  },
};
const blog: FakeRepo = { fullName: "asha-dev/blog", private: false, branch: "main", sha: "ffff0000", files: { "index.html": page } };

const gh = fakeGitHub([salon, blog]);
let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup({ fetch: gh.fetch, env: { GITHUB_CLIENT_ID: "Iv1.test", GITHUB_CLIENT_SECRET: "secret" } })));
afterAll(() => t.close());

function events(body: string) {
  return body
    .split("\n\n")
    .filter(Boolean)
    .map((block) => [/^event: (.+)$/m.exec(block)?.[1], JSON.parse(/^data: (.+)$/m.exec(block)?.[1] ?? "null")] as const);
}
const post = (cookie: string, url: string, payload: unknown, headers: Record<string, string> = {}) =>
  t.app.inject({ method: "POST", url: `${API_PREFIX}${url}`, headers: { origin: ORIGIN, cookie, ...headers }, payload: payload as never });

async function connected(plan = "pro") {
  const s = await signUp(t.app);
  if (plan !== "free") await s.c.post("/billing/subscription/change", { plan, cycle: "monthly", currency: "INR" });
  const { url } = (await s.c.post("/integrations/github/connect", { returnTo: "/app/import" })).body;
  const state = new URL(url).searchParams.get("state")!;
  const back = await t.app.inject({ method: "GET", url: `${API_PREFIX}/integrations/github/callback?code=good&state=${state}` });
  return { ...s, back, state };
}

async function importSalon(cookie: string) {
  const res = await post(cookie, "/imports", { source: "github", repoUrl: "https://github.com/asha-dev/glow-salon" });
  return { res, ev: events(res.body) };
}

describe("GitHub connection", () => {
  it("signs in with GitHub, stores the token encrypted, and lists repositories", async () => {
    const s = await signUp(t.app);
    expect((await s.c.get("/github/repos")).body.error.code).toBe("github_not_connected");
    const { url } = (await s.c.post("/integrations/github/connect", { returnTo: "/app/import" })).body;
    expect(url).toMatch(/^https:\/\/github\.com\/login\/oauth\/authorize\?client_id=Iv1\.test/);
    const state = new URL(url).searchParams.get("state")!;
    const back = await t.app.inject({ method: "GET", url: `${API_PREFIX}/integrations/github/callback?code=good&state=${state}` });
    expect(back.statusCode).toBe(302);
    expect(back.headers.location).toBe(`${ORIGIN}/app/import?github=connected`);

    expect((await s.c.get("/integrations")).body[0]).toMatchObject({ id: "github", connected: true, account: "asha-dev", scopes: ["repo", "read:user"] });
    const [row] = await t.db.select().from(connections).where(eq(connections.workspaceId, s.user.workspaceId));
    expect(row!.tokenEnc).not.toContain("gho_test");
    expect((await s.c.get("/github/repos")).body.map((r: { fullName: string }) => r.fullName)).toEqual(["asha-dev/glow-salon", "asha-dev/blog"]);

    // A state works once.
    const again = await t.app.inject({ method: "GET", url: `${API_PREFIX}/integrations/github/callback?code=good&state=${state}` });
    expect(again.headers.location).toContain("github=failed");
  });

  it("handles a cancelled sign-in, never redirects off the app, and disconnects", async () => {
    const s = await signUp(t.app);
    const { url } = (await s.c.post("/integrations/github/connect", { returnTo: "//evil.example.com" })).body;
    const state = new URL(url).searchParams.get("state")!;
    const back = await t.app.inject({ method: "GET", url: `${API_PREFIX}/integrations/github/callback?error=access_denied&state=${state}` });
    expect(back.headers.location).toBe(`${ORIGIN}/app/settings/integrations?github=cancelled`);

    const c = await connected();
    expect((await c.c.del("/integrations/github")).status).toBe(204);
    expect(gh.calls.some((x) => x.method === "DELETE" && x.path.startsWith("api.github.com/applications/Iv1.test/grant"))).toBe(true);
    expect((await c.c.get("/integrations")).body[0].connected).toBe(false);
  });

  it("says so when GitHub sign-in is not set up on the server", async () => {
    const bare = await setup({ fetch: gh.fetch });
    const s = await signUp(bare.app);
    const res = await s.c.post("/integrations/github/connect", {});
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("github_not_configured");
    await bare.close();
  });
});

describe("importing code", () => {
  it("imports a private GitHub repo: reads the code, reports what it found, and saves it for Launch Check", async () => {
    const { c } = await connected();
    const { res, ev } = await importSalon(c.cookie());
    expect(res.headers["content-type"]).toContain("text/event-stream");
    const steps = ev.filter(([e]) => e === "step").map(([, d]) => d);
    expect(steps.map((d) => d.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(steps[0].detail).toMatch(/^Read 8 files .* Skipped node_modules\.$/);
    const done = ev.find(([e]) => e === "done")![1];
    expect(done.project).toMatchObject({ name: "Glow Salon", source: "github", github: { repo: "asha-dev/glow-salon", sync: "synced" } });
    expect(done.result).toMatchObject({ framework: "React 18 + Vite, TypeScript", database: "Supabase (Postgres)", auth: "Supabase Auth", payments: "Razorpay", files: 8 });
    expect(done.result.found).toEqual(expect.arrayContaining(["Supabase client in src/lib/supabase.ts", "Environment file in the code: .env", "1 table: bookings"]));

    const state = (await c.get(`/projects/${done.project.id}/builder`)).body;
    expect(state.files.map((f: { path: string }) => f.path)).not.toContain("node_modules/razorpay/index.js");
    expect(state.html).toBe(page);

    const scan = (await c.post(`/projects/${done.project.id}/scans`)).body;
    await whenIdle();
    const report = (await c.get(`/scans/${scan.id}`)).body;
    expect(report.findings.map((f: { title: string }) => f.title)).toEqual(expect.arrayContaining([expect.stringMatching(/Razorpay/)]));
  });

  it("imports public repos without GitHub, but not private ones", async () => {
    const s = await signUp(t.app);
    await s.c.post("/billing/subscription/change", { plan: "pro", cycle: "monthly", currency: "INR" });
    const ok = events((await post(s.c.cookie(), "/imports", { source: "lovable", repoUrl: "github.com/asha-dev/blog" })).body);
    expect(ok.find(([e]) => e === "done")![1].project).toMatchObject({ name: "Blog", source: "lovable" });
    const res = await post(s.c.cookie(), "/imports", { source: "github", repoUrl: "github.com/asha-dev/glow-salon" });
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).error.message).toContain("connect GitHub first");
    expect((await post(s.c.cookie(), "/imports", { source: "github", repoUrl: "github.com/only-owner" })).statusCode).toBe(400);
  });

  it("imports public GitLab projects", async () => {
    const s = await signUp(t.app);
    const ev = events((await post(s.c.cookie(), "/imports", { source: "gitlab", repoUrl: "gitlab.com/team/shop" })).body);
    expect(ev.find(([e]) => e === "done")![1].project).toMatchObject({ name: "Shop", source: "gitlab" });
  });

  it("imports an uploaded zip and rejects files that are not zips", async () => {
    const s = await signUp(t.app);
    await s.c.post("/billing/subscription/change", { plan: "pro", cycle: "monthly", currency: "INR" });
    const zip = zipOf({ "index.html": page, "logo.png": new Uint8Array([137, 80, 78, 71, 0, 1]) }, "my-shop/");
    const ev = events((await post(s.c.cookie(), "/imports/zip?fileName=my-shop.zip", Buffer.from(zip), { "content-type": "application/zip" })).body);
    const done = ev.find(([e]) => e === "done")![1];
    expect(done.project).toMatchObject({ name: "My Shop", source: "zip" });
    expect(ev[0]![1].detail).toContain("1 images or other non-text files left out");
    const bad = await post(s.c.cookie(), "/imports/zip?fileName=x.zip", Buffer.from("not a zip"), { "content-type": "application/zip" });
    expect(bad.statusCode).toBe(400);
  });

  it("follows the plan's project limit before downloading anything", async () => {
    const s = await signUp(t.app);
    await s.c.post("/projects", {});
    const before = gh.calls.length;
    const res = await post(s.c.cookie(), "/imports", { source: "github", repoUrl: "github.com/asha-dev/blog" });
    expect(res.statusCode).toBe(402);
    expect(gh.calls.length).toBe(before);
  });

  it("joins a waitlist", async () => {
    const s = await signUp(t.app);
    expect((await s.c.post("/imports/waitlist", { source: "base44", email: "asha@example.com" })).status).toBe(204);
  });

  it("never reads paths outside the project or oversized files from a zip", () => {
    const z = readZip(zipOf({ "app/../../etc/passwd": "x", "app/big.js": "a".repeat(600 * 1024), "app/ok.js": "ok" }));
    expect(z.files.map((f) => f.path)).toEqual(["ok.js"]); // the shared "app/" folder is dropped
    expect(z.skipped.large).toBe(1);
  });
});

describe("fixes on imported GitHub projects", () => {
  async function scanned() {
    const s = await connected();
    const done = events((await importSalon(s.c.cookie())).res.body).find(([e]) => e === "done")![1];
    const scan = (await s.c.post(`/projects/${done.project.id}/scans`)).body;
    await whenIdle();
    const report = (await s.c.get(`/scans/${scan.id}`)).body;
    return { ...s, projectId: done.project.id as string, report };
  }

  it("opens a fix as a pull request on a new branch", async () => {
    salon.files["index.html"] = page.replace("<title>", '<meta name="x">\n<title>');
    const { c, report, projectId } = await scanned();
    // No viewport tag in the page: the mock AI knows how to fix that one.
    const finding = report.findings.find((f: { id: string }) => f.id.includes(":no-viewport-"));
    const ev = events((await post(c.cookie(), `/findings/${encodeURIComponent(finding.id)}/fix`, {})).body);
    const fix = ev.find(([e]) => e === "done")![1].fix;
    expect(fix.isImported).toBe(true);

    const start = gh.calls.length;
    const pr = await c.post(`/fixes/${fix.id}/pull-request`);
    expect(pr.status).toBe(200);
    expect(pr.body).toMatchObject({ status: "open", url: expect.stringMatching(/^https:\/\/github\.com\/asha-dev\/glow-salon\/pull\/\d+$/) });
    const made = gh.calls.slice(start);
    const branch = made.find((x) => x.path.endsWith("/git/refs"))!.body;
    expect(branch).toEqual({ ref: expect.stringMatching(/^refs\/heads\/pebblo\/fix-/), sha: salon.sha });
    const put = made.find((x) => x.method === "PUT")!;
    expect(put.path).toBe("api.github.com/repos/asha-dev/glow-salon/contents/index.html");
    expect(Buffer.from(put.body.content, "base64").toString()).toContain('name="viewport"');
    expect(put.body.sha).toBeTruthy();
    expect(made.find((x) => x.path.endsWith("/pulls"))!.body).toMatchObject({ base: "main", title: "Fix: Page is not set up for phones" });

    const after = (await c.get(`/scans/${report.scan.id}`)).body;
    expect(after.findings.find((f: { id: string }) => f.id === finding.id).status).toBe("fixed");
    expect((await c.get("/activity")).body[0].text).toMatch(/^Pull request #\d+ opened on Glow Salon/);
    expect((await c.post(`/fixes/${fix.id}/pull-request`)).body).toEqual(pr.body);
    expect((await c.get(`/projects/${projectId}/builder`)).body.files.find((f: { path: string }) => f.path === "index.html").content).not.toContain("viewport");
  });

  it("refuses when the file changed on GitHub, and re-scans pull the latest code", async () => {
    salon.files["index.html"] = page.replace("<title>", '<meta name="y">\n<title>');
    const { c, report, projectId } = await scanned();
    const finding = report.findings.find((f: { id: string }) => f.id.includes(":no-viewport-"));
    const fix = events((await post(c.cookie(), `/findings/${encodeURIComponent(finding.id)}/fix`, {})).body).find(([e]) => e === "done")![1].fix;

    salon.files["index.html"] = page.replace("<head>", '<head>\n<meta name="viewport" content="width=device-width">');
    salon.sha = "0123456789ab";
    const res = await c.post(`/fixes/${fix.id}/pull-request`);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain("index.html changed on GitHub");

    const rescan = (await c.post(`/projects/${projectId}/scans`)).body;
    await whenIdle();
    const latest = (await c.get(`/scans/${rescan.id}`)).body;
    expect(latest.findings.some((f: { id: string }) => f.id.includes(":no-viewport-"))).toBe(false);
    expect((await c.get(`/projects/${projectId}/builder`)).body.files.find((f: { path: string }) => f.path === "index.html").content).toContain("viewport");
  });
});
