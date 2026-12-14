import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runDue, nextRunAt } from "../src/modules/scans/schedule.ts";
import { whenIdle, recoverInterrupted } from "../src/modules/scans/service.ts";
import { scans } from "../src/db/schema/index.ts";
import { cleanApp, leakyApp } from "./fixtures/projects.ts";
import { setup, signUp } from "./helpers.ts";

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup()));
afterAll(() => t.close());

const workspaceOf = (files: { path: string; content: string }[]) => ({
  messages: [],
  files: files.map((f) => ({ ...f, language: "text" })),
  html: "",
  versions: [],
});

async function projectWith(files: { path: string; content: string }[], plan = "pro") {
  const s = await signUp(t.app);
  if (plan !== "free") await s.c.post("/billing/subscription/change", { plan, cycle: "monthly", currency: "INR" });
  const p = (await s.c.post("/projects", { name: "Glow Salon" })).body;
  await s.c.put(`/projects/${p.id}/builder`, workspaceOf(files));
  return { ...s, projectId: p.id as string };
}

async function scanNow(c: Awaited<ReturnType<typeof signUp>>["c"], projectId: string) {
  const started = await c.post(`/projects/${projectId}/scans`);
  expect(started.status).toBe(201);
  expect(started.body.status).toBe("running");
  await whenIdle();
  return (await c.get(`/scans/${started.body.id}`)).body;
}

describe("Launch Check API", () => {
  it("scans the project's saved code and reports findings, score and history", async () => {
    const { c, projectId } = await projectWith(leakyApp);
    const report = await scanNow(c, projectId);
    expect(report.scan).toMatchObject({ projectId, projectName: "Glow Salon", status: "completed" });
    expect(report.scan.score).toBeLessThanOrEqual(84);
    expect(report.scan.counts.critical).toBeGreaterThan(0);
    expect(report.findings[0].severity).toBe("critical");
    expect(report.findings.every((f: { id: string }) => f.id.startsWith(`${report.scan.id}:`))).toBe(true);
    expect(report.history).toHaveLength(1);

    const progress = (await c.get(`/scans/${report.scan.id}/progress`)).body;
    expect(progress.progress).toEqual({ done: 8, found: report.findings.length });

    const project = (await c.get(`/projects/${projectId}`)).body;
    expect(project).toMatchObject({ latestScore: report.scan.score, status: "needs_attention" });
    expect((await c.get("/activity")).body[0].text).toBe(`Launch Check finished on Glow Salon: ${report.scan.score}/100`);
    expect((await c.get("/scans")).body).toHaveLength(1);
  });

  it("rescoring: ignoring and fixing raise the score; ignores carry over to the next scan", async () => {
    const { c, projectId } = await projectWith(leakyApp);
    const first = await scanNow(c, projectId);
    const rls = first.findings.find((f: { title: string }) => f.title.includes("'orders'"));
    const ignored = await c.post(`/findings/${encodeURIComponent(rls.id)}/ignore`, { reason: "Test table only" });
    expect(ignored.body).toMatchObject({ status: "ignored", ignoreReason: "Test table only" });

    const fixedAll = first.findings.filter((f: { id: string }) => f.id !== rls.id);
    let last;
    for (const f of fixedAll) last = (await c.patch(`/findings/${encodeURIComponent(f.id)}`, { status: "fixed" })).body;
    expect(last.scan.score).toBe(100);
    expect((await c.get(`/projects/${projectId}`)).body.latestScore).toBe(100);

    const second = await scanNow(c, projectId);
    const again = second.findings.find((f: { title: string }) => f.title.includes("'orders'"));
    expect(again).toMatchObject({ status: "ignored", ignoreReason: "Test table only" });
    expect(second.history).toHaveLength(2);
  });

  it("counts scans against the plan and refuses projects with no code", async () => {
    const free = await projectWith(cleanApp, "free");
    await scanNow(free.c, free.projectId);
    const again = await free.c.post(`/projects/${free.projectId}/scans`);
    expect(again.status).toBe(402);
    expect((await free.c.get("/billing/usage")).body.scans).toEqual({ used: 1, total: 1 });

    const empty = await signUp(t.app);
    const p = (await empty.c.post("/projects", {})).body;
    const res = await empty.c.post(`/projects/${p.id}/scans`);
    expect(res.status).toBe(400);
    expect((await empty.c.get("/billing/usage")).body.scans.used).toBe(0);
  });

  it("keeps scans private to their workspace, and shares only a summary", async () => {
    const a = await projectWith(leakyApp);
    const b = await signUp(t.app);
    const report = await scanNow(a.c, a.projectId);
    expect((await b.c.get(`/scans/${report.scan.id}`)).status).toBe(404);
    expect((await b.c.patch(`/findings/${encodeURIComponent(report.findings[0].id)}`, { status: "fixed" })).status).toBe(404);
    expect((await b.c.post(`/projects/${a.projectId}/scans`)).status).toBe(404);

    expect((await b.c.get(`/public/scans/${report.scan.id}`)).status).toBe(404);
    expect((await a.c.patch(`/scans/${report.scan.id}`, { publicLink: true })).status).toBe(204);
    const shared = (await b.c.get(`/public/scans/${report.scan.id}`)).body;
    expect(shared).toMatchObject({ projectName: "Glow Salon", score: report.scan.score });
    expect(JSON.stringify(shared)).not.toMatch(/snippet|supabase\/schema\.sql|"file"/);
  });

  it("marks scans cut off by a restart as failed and gives the scan back, but leaves ones still running", async () => {
    const { c, projectId, user } = await projectWith(cleanApp, "starter");
    await t.db.insert(scans).values({ id: "scan_stuck", workspaceId: user.workspaceId, projectId, projectName: "x", source: "built" });
    await t.db.execute(`update usage set scans_used = 1 where workspace_id = '${user.workspaceId}'` as never);
    // Another server is still updating its heartbeat: not touched.
    expect(await recoverInterrupted(t.db)).toBe(0);
    expect((await c.get("/scans")).body[0].status).toBe("running");
    // No heartbeat for over 2 minutes: cut off.
    expect(await recoverInterrupted(t.db, new Date(Date.now() + 3 * 60_000))).toBeGreaterThanOrEqual(1);
    expect((await c.get("/scans")).body[0].status).toBe("failed");
    expect((await c.get("/billing/usage")).body.scans.used).toBe(0);
  });
});

describe("weekly re-scans", () => {
  it("are Pro and Agency only", async () => {
    const { c, projectId } = await projectWith(cleanApp, "starter");
    expect((await c.put(`/projects/${projectId}/rescan-schedule`, { enabled: true, weekday: 1, alertOnDrop: true })).status).toBe(402);
    expect((await c.get(`/projects/${projectId}/rescan-schedule`)).body).toEqual({ projectId, enabled: false, weekday: 1, alertOnDrop: true });
  });

  it("run when due and move to the next week", async () => {
    const { c, projectId } = await projectWith(cleanApp);
    expect((await c.put(`/projects/${projectId}/rescan-schedule`, { enabled: true, weekday: 3, alertOnDrop: true })).body.enabled).toBe(true);
    expect((await c.get("/rescan-schedules")).body).toHaveLength(1);
    const later = new Date(Date.now() + 8 * 86_400_000);
    const started = await runDue(t.app.ctx, later);
    expect(started).toBeGreaterThanOrEqual(1);
    await whenIdle();
    const list = (await c.get("/scans")).body;
    expect(list[0]).toMatchObject({ projectId, status: "completed", score: 100 });
    expect(await runDue(t.app.ctx, later)).toBe(0);
  });

  it("compute 9:00 in the owner's time zone", () => {
    // Tuesday 1 Dec 2026, 10:00 IST (04:30 UTC). Next Wednesday 9:00 IST is 2 Dec 03:30 UTC.
    expect(nextRunAt(3, "Asia/Kolkata", new Date("2026-12-01T04:30:00Z")).toISOString()).toBe("2026-12-02T03:30:00.000Z");
    // Same weekday before 9:00 runs today; after 9:00 it waits a week.
    expect(nextRunAt(2, "Asia/Kolkata", new Date("2026-12-01T00:00:00Z")).toISOString()).toBe("2026-12-01T03:30:00.000Z");
    expect(nextRunAt(2, "Asia/Kolkata", new Date("2026-12-01T04:00:00Z")).toISOString()).toBe("2026-12-08T03:30:00.000Z");
    expect(nextRunAt(1, "America/New_York", new Date("2026-12-01T00:00:00Z")).toISOString()).toBe("2026-12-07T14:00:00.000Z");
  });
});
