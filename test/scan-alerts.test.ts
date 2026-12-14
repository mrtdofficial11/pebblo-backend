import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { API_PREFIX } from "../src/app.ts";
import { emailOutbox } from "../src/db/schema/index.ts";
import { DEFAULT_PREFS } from "../src/modules/account/service.ts";
import { dispatchNotices } from "../src/modules/email/dispatch.ts";
import { runDue } from "../src/modules/scans/schedule.ts";
import { whenIdle } from "../src/modules/scans/service.ts";
import { cleanApp, leakyApp } from "./fixtures/projects.ts";
import { setup, signUp } from "./helpers.ts";

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup()));
afterAll(() => t.close());

const builder = (files: { path: string; content: string }[]) => ({ messages: [], files: files.map((f) => ({ ...f, language: "text" })), html: "", versions: [] });
let week = 0;

async function proProject(files: { path: string; content: string }[]) {
  const s = await signUp(t.app);
  await s.c.post("/billing/subscription/change", { plan: "pro", cycle: "monthly", currency: "INR" });
  const p = (await s.c.post("/projects", { name: "Glow Salon" })).body;
  await s.c.put(`/projects/${p.id}/builder`, builder(files));
  return { ...s, projectId: p.id as string };
}

/** Runs the weekly re-scan (as if a week passed), then waits for its email to go out. */
async function weeklyScan(s: Awaited<ReturnType<typeof proProject>>, alertOnDrop = true) {
  await s.c.put(`/projects/${s.projectId}/rescan-schedule`, { enabled: true, weekday: 3, alertOnDrop });
  await runDue(t.app.ctx, new Date(Date.now() + (8 + 7 * week++) * 86_400_000));
  await whenIdle();
  for (let i = 0; i < 50; i++) {
    await dispatchNotices(t.app.ctx);
    const unsent = await t.db.select().from(emailOutbox).where(and(eq(emailOutbox.workspaceId, s.user.workspaceId), isNull(emailOutbox.sentAt)));
    if (!unsent.length) break;
    await new Promise((r) => setTimeout(r, 20));
  }
}

const mails = (to: string) => t.mailer.sent.filter((m) => m.to === to && (m.tag === "scan_drop" || m.tag === "scan_report"));

describe("re-scan alert emails", () => {
  it("emails the weekly result, with a one-click unsubscribe header", async () => {
    const s = await proProject(cleanApp);
    await weeklyScan(s);
    const [m] = mails(s.email);
    expect(m).toMatchObject({ tag: "scan_report", subject: "Glow Salon: weekly Launch Check 100/100" });
    expect(m!.text).toContain(`/app/projects/${s.projectId}/check/`);
    expect(m!.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(m!.headers?.["List-Unsubscribe"]).toMatch(/^<http:\/\/localhost:4000\/api\/v1\/email\/unsubscribe\?token=[\w-]+\.[\w-]+>$/);
  });

  it("does not email checks someone started by hand", async () => {
    const s = await proProject(cleanApp);
    await s.c.post(`/projects/${s.projectId}/scans`);
    await whenIdle();
    await dispatchNotices(t.app.ctx);
    expect(mails(s.email)).toHaveLength(0);
  });

  it("alerts on a drop and lists the new issues, worst first", async () => {
    const s = await proProject(cleanApp);
    await s.c.post(`/projects/${s.projectId}/scans`);
    await whenIdle();
    await s.c.put(`/projects/${s.projectId}/builder`, builder(leakyApp));
    await weeklyScan(s);
    const [m] = mails(s.email);
    expect(m?.tag).toBe("scan_drop");
    expect(m!.subject).toMatch(/^Glow Salon: Launch Check score dropped from 100 to \d+$/);
    const listed = m!.text.split("\n").filter((l) => /^- (Critical|High|Medium|Low|Info):/.test(l));
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.length).toBeLessThanOrEqual(5);
    expect(listed[0]).toMatch(/^- Critical:/);
    expect(m!.html).toContain("<li");
  });

  it("sends the plain weekly result instead when the project's drop alert is off", async () => {
    const s = await proProject(cleanApp);
    await s.c.post(`/projects/${s.projectId}/scans`);
    await whenIdle();
    await s.c.put(`/projects/${s.projectId}/builder`, builder(leakyApp));
    await weeklyScan(s, false);
    expect(mails(s.email).map((m) => m.tag)).toEqual(["scan_report"]);
  });

  it("follows each person's notification settings", async () => {
    const s = await proProject(cleanApp);
    await s.c.put("/me/notification-prefs", { ...DEFAULT_PREFS, scan_finished: { ...DEFAULT_PREFS.scan_finished, email: false } });
    await weeklyScan(s);
    expect(mails(s.email)).toHaveLength(0);
  });

  it("one-click unsubscribe turns that email off, and refuses a changed token", async () => {
    const s = await proProject(cleanApp);
    await weeklyScan(s);
    const url = new URL(/^<(.+)>$/.exec(mails(s.email)[0]!.headers!["List-Unsubscribe"]!)![1]!);
    const token = url.searchParams.get("token")!;
    const post = (tok: string) =>
      t.app.inject({ method: "POST", url: `${API_PREFIX}/email/unsubscribe?token=${encodeURIComponent(tok)}`, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "List-Unsubscribe=One-Click" });

    const forged = token.replace(/^[\w-]{2}/, "xx");
    expect((await post(forged)).statusCode).toBe(400);
    expect((await post(`${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`)).statusCode).toBe(400);
    expect((await post(token)).statusCode).toBe(200);
    const prefs = (await s.c.get("/me/notification-prefs")).body;
    expect(prefs.scan_finished.email).toBe(false);
    expect(prefs.scan_finished.inApp).toBe(true);
    expect(prefs.rescan_drop.email).toBe(true);

    await weeklyScan(s);
    expect(mails(s.email)).toHaveLength(1);
  });
});
