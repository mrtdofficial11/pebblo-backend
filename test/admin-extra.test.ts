import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { API_PREFIX } from "../src/app.ts";
import { aiCostUsd } from "../src/config/ai-prices.ts";
import { aiRuns, invoices, memberships, projects, subscriptions, users, waitlist, workspaces } from "../src/db/schema/index.ts";
import { csvCell, sendAnnouncements } from "../src/modules/admin/extra.ts";
import { client, ORIGIN, setup, signUp } from "./helpers.ts";

const ADMIN = "boss@pebblo.test";
const SUPPORT = "helper@pebblo.test";

describe("admin console: costs, plans, data, exports, growth, announcements, roles", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  let boss: ReturnType<typeof client>;
  let helper: ReturnType<typeof client>;

  const signUpAs = async (email: string, name: string) => {
    const c = client(t.app);
    const res = await c.post("/auth/signup", { name, email, password: "correct-horse-1" });
    await t.db.update(users).set({ emailVerified: true }).where(eq(users.id, res.body.user.id));
    return { c, id: res.body.user.id as string, workspaceId: res.body.workspace?.id as string | undefined };
  };
  const wsOf = async (userId: string) => (await t.db.select().from(memberships).where(eq(memberships.userId, userId)))[0]!.workspaceId;
  const raw = (c: ReturnType<typeof client>, url: string) => t.app.inject({ method: "GET", url: `${API_PREFIX}${url}`, headers: { origin: ORIGIN, cookie: c.cookie() } });

  beforeAll(async () => {
    t = await setup({ env: { ADMIN_EMAILS: ADMIN, SUPPORT_EMAILS: SUPPORT } });
    boss = (await signUpAs(ADMIN, "Boss")).c;
    helper = (await signUpAs(SUPPORT, "Helper")).c;
  });
  afterAll(() => t.close());

  it("prices AI calls per model", () => {
    expect(aiCostUsd("claude-opus-5-5", 1_000_000, 1_000_000)).toBe(24);
    expect(aiCostUsd("claude-haiku-5-5", 1_000_000, 0)).toBeCloseTo(0.1);
    expect(aiCostUsd("something-new", 1_000_000, 0)).toBe(4);
  });

  it("shows AI cost per workspace, flags spikes, and pauses AI", async () => {
    const { user, c } = await signUp(t.app, "Heavy User");
    const ws = await wsOf(user.id);
    const [p] = await t.db.insert(projects).values({ id: `prj_${Date.now()}`, workspaceId: ws, name: "Big app" }).returning();
    // $24 today, nothing the week before: a spike.
    await t.db.insert(aiRuns).values({ id: `run_${Date.now()}`, workspaceId: ws, projectId: p!.id, userId: user.id, mode: "build", status: "done", credits: 10, model: "claude-opus-5-5", inputTokens: 1_000_000, outputTokens: 1_000_000 });

    const ai = await boss.get("/admin/ai?days=30");
    expect(ai.status).toBe(200);
    expect(ai.body.totals.usd).toBe(24);
    expect(ai.body.series).toHaveLength(30);
    expect(ai.body.top[0]).toMatchObject({ id: ws, usd: 24, runs: 1 });
    expect(ai.body.spikes[0]).toMatchObject({ id: ws, last24Usd: 24 });
    expect(ai.body.models[0].model).toBe("claude-opus-5-5");

    expect((await boss.post(`/admin/workspaces/${ws}/ai/pause`, { reason: "Runaway cost" })).status).toBe(200);
    expect((await boss.post(`/admin/workspaces/${ws}/ai/pause`, { reason: "Again" })).status).toBe(409);
    c.useWorkspace(ws);
    const blocked = await c.post(`/projects/${p!.id}/messages`, { text: "Add a page", mode: "build", files: [], currency: "INR" });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("ai_paused");
    expect((await boss.get("/admin/ai")).body.top[0].paused.reason).toBe("Runaway cost");
    expect((await boss.post(`/admin/workspaces/${ws}/ai/resume`)).status).toBe(200);
    const [w] = await t.db.select().from(workspaces).where(eq(workspaces.id, ws));
    expect(w!.aiPausedAt).toBeNull();
  });

  it("cancels, restores and moves down a paid plan, but never charges or upgrades", async () => {
    const { user } = await signUp(t.app, "Paying Priya");
    const ws = await wsOf(user.id);
    await t.db.update(subscriptions).set({ plan: "pro", cycle: "monthly", paidVia: "gateway", renewsAt: new Date(Date.now() + 20 * 86_400_000) }).where(eq(subscriptions.workspaceId, ws));

    const cancel = await boss.post(`/admin/workspaces/${ws}/plan/cancel`, { reason: "Customer asked by email" });
    expect(cancel.status).toBe(200);
    expect(cancel.body.status).toBe("cancelling");
    expect((await boss.post(`/admin/workspaces/${ws}/plan/undo-cancel`)).body.status).toBe("active");
    expect((await boss.post(`/admin/workspaces/${ws}/plan/undo-cancel`)).status).toBe(409);

    const up = await boss.post(`/admin/workspaces/${ws}/plan/downgrade`, { plan: "agency", cycle: "monthly", reason: "Wants more" });
    expect(up.status).toBe(400);
    const down = await boss.post(`/admin/workspaces/${ws}/plan/downgrade`, { plan: "starter", cycle: "monthly", reason: "Asked to save money" });
    expect(down.status).toBe(200);
    const [s] = await t.db.select().from(subscriptions).where(eq(subscriptions.workspaceId, ws));
    expect(s).toMatchObject({ plan: "pro", pendingPlan: "starter" });
    const audit = (await boss.get(`/admin/workspaces/${ws}`)).body.audit.map((a: { action: string }) => a.action);
    expect(audit).toEqual(expect.arrayContaining(["workspace.cancel_renewal", "workspace.undo_cancel", "workspace.change_plan"]));
  });

  it("exports and deletes a person's data on request", async () => {
    const { user, email } = await signUp(t.app, "Leaving Lena");
    const zip = await raw(boss, `/admin/users/${user.id}/export`);
    expect(zip.statusCode).toBe(200);
    expect(zip.headers["content-type"]).toBe("application/zip");
    expect(zip.rawPayload.subarray(0, 2).toString()).toBe("PK");

    expect((await boss.post(`/admin/users/${user.id}/delete`, { confirmEmail: "wrong@example.com", reason: "DPDP request" })).status).toBe(400);
    expect((await boss.post(`/admin/users/${user.id}/delete`, { confirmEmail: email.toUpperCase(), reason: "DPDP request" })).status).toBe(200);
    expect(await t.db.select().from(users).where(eq(users.id, user.id))).toHaveLength(0);
    const log = await boss.get("/admin/audit");
    expect(log.body.items[0]).toMatchObject({ action: "user.delete", targetId: user.id });
    const [bossRow] = await t.db.select().from(users).where(eq(users.email, ADMIN));
    expect((await boss.post(`/admin/users/${bossRow!.id}/delete`, { confirmEmail: ADMIN, reason: "Oops" })).status).toBe(400);
  });

  it("exports invoices for GST as safe CSV", async () => {
    expect(csvCell("=HYPERLINK(1)")).toBe(`"'=HYPERLINK(1)"`);
    const { user } = await signUp(t.app, "Gst Customer");
    const ws = await wsOf(user.id);
    await t.db.insert(invoices).values({ id: "inv_gst1", workspaceId: ws, number: "SR/2026-27/0999", item: "Pro plan (monthly)", amount: 1499, tax: 270, total: 1769, currency: "INR", status: "paid", billedTo: { name: "Gst Customer", gstin: "29ABCDE1234F1Z5", state: "Karnataka" } });
    const from = new Date(Date.now() - 86_400_000).toISOString();
    const to = new Date(Date.now() + 86_400_000).toISOString();
    const sum = await boss.get(`/admin/invoices/summary?from=${from}&to=${to}`);
    expect(sum.body.count).toBeGreaterThanOrEqual(1);
    expect(sum.body.totals.INR[1]).toBeGreaterThanOrEqual(270);
    const csv = await raw(boss, `/admin/invoices/export?from=${from}&to=${to}`);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.body).toContain(`"SR/2026-27/0999"`);
    expect(csv.body).toContain(`"29ABCDE1234F1Z5"`);
    expect((await boss.get(`/admin/invoices/summary?from=${to}&to=${from}`)).status).toBe(400);
  });

  it("charts growth month by month", async () => {
    const g = await boss.get("/admin/growth?months=6");
    expect(g.status).toBe(200);
    expect(g.body.months).toHaveLength(6);
    const now = g.body.months.at(-1);
    expect(now.month).toBe(new Date().toISOString().slice(0, 7));
    expect(now.signups).toBeGreaterThanOrEqual(5);
  });

  it("lists every project and its Launch Check history", async () => {
    const list = await boss.get("/admin/projects?q=Big");
    expect(list.body.total).toBe(1);
    const one = await boss.get(`/admin/projects/${list.body.items[0].id}`);
    expect(one.body).toMatchObject({ name: "Big app", ai: { runs: 1, credits: 10 }, scans: [], issues: [] });
  });

  it("lists the waitlist and exports it", async () => {
    await t.db.insert(waitlist).values([
      { id: "wl_1", email: "early@example.com", source: "landing" },
      { id: "wl_2", email: ADMIN, source: "pricing" },
    ]);
    const list = await boss.get("/admin/waitlist");
    expect(list.body.total).toBe(2);
    expect(list.body.items.find((w: { email: string }) => w.email === ADMIN).signedUp).toBe(true);
    const csv = await raw(boss, "/admin/waitlist/export?notSignedUp=true");
    expect(csv.body).toContain("early@example.com");
    expect(csv.body).not.toContain(ADMIN);
  });

  it("sends announcements only to people who opted in, unless it is a service notice", async () => {
    const { user: fan, email: fanEmail } = await signUp(t.app, "News Fan");
    await t.db
      .update(users)
      .set({ notificationPrefs: { product_news: { inApp: false, email: true, whatsapp: false, slack: false } } as never })
      .where(eq(users.id, fan.id));
    const news = { kind: "news", audience: "all", subject: "New: templates", body: "We added templates.\n\nTry them today." };
    const size = (await boss.get("/admin/announcements/audience?audience=all&kind=news")).body.recipients;
    expect(size).toBe(1);
    expect((await boss.post("/admin/announcements/test", news)).status).toBe(200);
    expect(t.mailer.last(ADMIN)!.subject).toBe("[Test] New: templates");

    const sent = await boss.post("/admin/announcements", { ...news, confirmRecipients: 1 });
    expect(sent.body.recipients).toBe(1);
    expect(await sendAnnouncements(t.app.ctx)).toEqual({ sent: 1, tried: 1 });
    expect(await sendAnnouncements(t.app.ctx)).toEqual({ sent: 0, tried: 0 });
    const mail = t.mailer.last(fanEmail)!;
    expect(mail.text).toContain("Try them today.");
    expect(mail.headers?.["List-Unsubscribe"]).toBeDefined();

    const service = await boss.get("/admin/announcements/audience?audience=all&kind=service");
    expect(service.body.recipients).toBeGreaterThan(5);
    const changed = await boss.post("/admin/announcements", { ...news, kind: "service", confirmRecipients: 1 });
    expect(changed.status).toBe(409);
    expect((await boss.post("/admin/announcements", { ...news, buttonLabel: "Open", buttonUrl: "javascript:alert(1)", confirmRecipients: 1 })).status).toBe(400);
    const list = await boss.get("/admin/announcements");
    expect(list.body[0]).toMatchObject({ subject: "New: templates", recipients: 1, sent: 1 });
  });

  it("gives support teammates a limited console without money", async () => {
    const me = await helper.get("/admin/me");
    expect(me.body.role).toBe("support");
    expect((await boss.get("/admin/me")).body.role).toBe("admin");
    const o = await helper.get("/admin/overview");
    expect(o.status).toBe(200);
    expect(o.body.mrr).toBeNull();
    expect((await helper.get("/admin/users")).status).toBe(200);
    expect((await helper.get("/admin/projects")).status).toBe(200);
    for (const path of ["/admin/orders", "/admin/ai", "/admin/growth", "/admin/audit", "/admin/announcements"]) {
      const res = await helper.get(path);
      expect(res.status, path).toBe(403);
      expect(res.body.error.code).toBe("admin_full_only");
    }
    const { user } = await signUp(t.app, "Support case");
    expect((await helper.post(`/admin/users/${user.id}/suspend`, { reason: "Spam pages", sites: false })).status).toBe(403);
    expect((await helper.post(`/admin/users/${user.id}/sign-out`)).status).toBe(200);
  });
});
