import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { API_PREFIX } from "../src/app.ts";
import { fixes } from "../src/db/schema/index.ts";
import { whenIdle } from "../src/modules/scans/service.ts";
import { ORIGIN, setup, signUp } from "./helpers.ts";

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup()));
afterAll(() => t.close());

/** A page with no viewport, CSP or title: three findings, two of which the mock AI can fix. */
const page = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
</head><body><h1>Glow Salon</h1></body></html>`;

function events(body: string) {
  return body
    .split("\n\n")
    .filter(Boolean)
    .map((block) => [/^event: (.+)$/m.exec(block)?.[1], JSON.parse(/^data: (.+)$/m.exec(block)?.[1] ?? "null")] as const);
}

async function setupScan(plan = "pro") {
  const s = await signUp(t.app);
  if (plan !== "free") await s.c.post("/billing/subscription/change", { plan, cycle: "monthly", currency: "INR" });
  const p = (await s.c.post("/projects", { name: "Glow Salon" })).body;
  await s.c.put(`/projects/${p.id}/builder`, { messages: [], files: [{ path: "index.html", content: page, language: "html" }], html: page, versions: [] });
  const started = (await s.c.post(`/projects/${p.id}/scans`)).body;
  await whenIdle();
  const report = (await s.c.get(`/scans/${started.id}`)).body;
  const byRule = (k: string) => report.findings.find((f: { id: string }) => f.id.includes(`:${k}-`));
  return { ...s, projectId: p.id as string, report, byRule };
}

const fix = (cookie: string, findingId: string) =>
  t.app.inject({ method: "POST", url: `${API_PREFIX}/findings/${encodeURIComponent(findingId)}/fix`, headers: { origin: ORIGIN, cookie }, payload: {} });

describe("AI fixes", () => {
  it("writes a tested fix, then applies it as a builder version and marks the finding fixed", async () => {
    const { c, projectId, byRule } = await setupScan();
    const finding = byRule("no-viewport");
    const res = await fix(c.cookie(), finding.id);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    const ev = events(res.body);
    expect(ev.filter(([e]) => e === "step").map(([, d]) => d.index)).toEqual([0, 1, 2, 3]);
    const generated = ev.find(([e]) => e === "done")![1].fix;
    expect(generated).toMatchObject({ findingIds: [finding.id], risk: "low", files: ["index.html"], status: "ready", isImported: false, plan: { file: "index.html", before: page } });
    expect(generated.diff).toContain('+<meta name="viewport"');
    expect((await c.get("/billing/usage")).body.aiFixes).toEqual({ used: 1, total: 5 });

    const applied = await c.post(`/fixes/${generated.id}/apply`);
    expect(applied.status).toBe(200);
    const state = (await c.get(`/projects/${projectId}/builder`)).body;
    expect(state.files[0].content).toContain('name="viewport"');
    expect(state.html).toContain('name="viewport"');
    expect(state.versions[0]).toMatchObject({ id: applied.body.versionId, summary: "AI fix: Page is not set up for phones" });
    expect(state.currentVersionId).toBe(applied.body.versionId);

    const report = (await c.get(`/scans/${finding.id.split(":")[0]}`)).body;
    expect(report.findings.find((f: { id: string }) => f.id === finding.id).status).toBe("fixed");
    // Applying twice is harmless.
    expect((await c.post(`/fixes/${generated.id}/apply`)).body).toEqual(applied.body);
    // A fixed finding cannot be fixed again.
    expect((await fix(c.cookie(), finding.id)).statusCode).toBe(400);
  });

  it("refuses to apply over code that changed since the fix was written", async () => {
    const { c, projectId, byRule } = await setupScan();
    const generated = events((await fix(c.cookie(), byRule("no-csp").id)).body).find(([e]) => e === "done")![1].fix;
    await c.put(`/projects/${projectId}/builder`, { messages: [], files: [{ path: "index.html", content: `${page}\n<!-- edited -->`, language: "html" }], html: page, versions: [] });
    const res = await c.post(`/fixes/${generated.id}/apply`);
    expect(res.status).toBe(409);
  });

  it("stops when our checks reject the fix, and gives the AI fix back", async () => {
    const { c, user, byRule } = await setupScan();
    const ev = events((await fix(c.cookie(), byRule("no-title").id)).body);
    const err = ev.find(([e]) => e === "error")![1];
    expect(err.message).toMatch(/Our checks did not pass.*not used/);
    expect((await c.get("/billing/usage")).body.aiFixes.used).toBe(0);
    const [row] = await t.db.select().from(fixes).where(eq(fixes.workspaceId, user.workspaceId));
    expect(row!.status).toBe("failed");
  });

  it("follows the plan's AI fix allowance and keeps fixes private", async () => {
    const free = await setupScan("free");
    const res = await fix(free.c.cookie(), free.byRule("no-viewport").id);
    expect(res.statusCode).toBe(402);
    expect(JSON.parse(res.body).error.message).toContain("not included in the Free plan");

    const starter = await setupScan("starter");
    events((await fix(starter.c.cookie(), starter.byRule("no-viewport").id)).body);
    expect((await fix(starter.c.cookie(), starter.byRule("no-csp").id)).statusCode).toBe(402);

    const other = await signUp(t.app);
    expect((await fix(other.c.cookie(), starter.byRule("no-csp").id)).statusCode).toBe(404);
  });
});
