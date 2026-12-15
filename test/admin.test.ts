import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminAudit, emailOutbox, memberships, projects, sessions, subscriptions, usage, users } from "../src/db/schema/index.ts";
import { API_PREFIX } from "../src/app.ts";
import { client, setup, signUp } from "./helpers.ts";

const ADMIN = "boss@pebblo.test";
const ADMIN_APP = "http://localhost:5175";

describe("admin console API", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  let boss: ReturnType<typeof client>;
  let bossId: string;

  beforeAll(async () => {
    t = await setup({ env: { ADMIN_EMAILS: ADMIN, ADMIN_ORIGIN: ADMIN_APP } });
    boss = client(t.app);
    const res = await boss.post("/auth/signup", { name: "Boss", email: ADMIN, password: "correct-horse-1" });
    bossId = res.body.user.id;
    await t.db.update(users).set({ emailVerified: true }).where(eq(users.id, bossId));
  });
  afterAll(() => t.close());

  it("is closed to anyone who is not an admin", async () => {
    expect((await client(t.app).get("/admin/overview")).status).toBe(401);
    const { c } = await signUp(t.app, "Someone");
    const res = await c.get("/admin/overview");
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("admin_only");
  });

  it("shows admins the overview and marks them as staff", async () => {
    const res = await boss.get("/admin/overview");
    expect(res.status).toBe(200);
    expect(res.body.users.total).toBeGreaterThanOrEqual(2);
    expect(res.body.signups).toHaveLength(30);
    expect((await boss.get("/auth/me")).body.user.staff).toBe(true);
    expect((await boss.get("/admin/me")).body.email).toBe(ADMIN);
  });

  it("asks admins to sign in again after 12 hours", async () => {
    // Make the boss's session look 13 hours old, then put it back.
    const [s] = await t.db.select().from(sessions).where(eq(sessions.userId, bossId));
    await t.db.update(sessions).set({ createdAt: new Date(Date.now() - 13 * 3_600_000) }).where(eq(sessions.id, s!.id));
    const res = await boss.get("/admin/overview");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("admin_reauth");
    await t.db.update(sessions).set({ createdAt: new Date() }).where(eq(sessions.id, s!.id));
    expect((await boss.get("/admin/overview")).status).toBe(200);
  });

  it("accepts changes sent from the admin console's own address", async () => {
    const { user } = await signUp(t.app, "Origin check");
    const res = await t.app.inject({
      method: "POST",
      url: `${API_PREFIX}/admin/users/${user.id}/sign-out`,
      headers: { origin: ADMIN_APP, cookie: boss.cookie() },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    const evil = await t.app.inject({ method: "POST", url: `${API_PREFIX}/admin/users/${user.id}/sign-out`, headers: { origin: "https://evil.example", cookie: boss.cookie() }, payload: {} });
    expect(evil.statusCode).toBe(403);
  });

  it("finds users, suspends and restores them, and records it", async () => {
    const { c, user, email } = await signUp(t.app, "Spammer Sam");
    const found = await boss.get(`/admin/users?q=${encodeURIComponent("spammer")}`);
    expect(found.body.items.map((u: { id: string }) => u.id)).toContain(user.id);

    expect((await boss.post(`/admin/users/${user.id}/suspend`, { reason: "Phishing pages", sites: false })).status).toBe(200);
    expect((await c.get("/auth/me")).status).toBe(401);
    expect((await boss.get(`/admin/users?filter=suspended`)).body.items.some((u: { email: string }) => u.email === email)).toBe(true);
    expect((await boss.post(`/admin/users/${user.id}/unsuspend`)).status).toBe(200);

    const detail = await boss.get(`/admin/users/${user.id}`);
    expect(detail.body.suspended).toBeNull();
    expect(detail.body.audit.map((a: { action: string }) => a.action)).toEqual(["user.unsuspend", "user.suspend"]);
    expect(detail.body.audit[1].actorEmail).toBe(ADMIN);
  });

  it("will not let an admin suspend themselves", async () => {
    const res = await boss.post(`/admin/users/${bossId}/suspend`, { reason: "oops", sites: false });
    expect(res.status).toBe(400);
  });

  it("confirms an email and resets two-factor sign-in", async () => {
    const { user } = await signUp(t.app, "Unverified", { verified: false });
    expect((await boss.post(`/admin/users/${user.id}/verify-email`)).status).toBe(200);
    expect((await boss.post(`/admin/users/${user.id}/verify-email`)).status).toBe(409);
    expect((await boss.post(`/admin/users/${user.id}/reset-two-factor`, { reason: "Lost phone, checked ID" })).status).toBe(409);
    await t.db.update(users).set({ totpSecret: "sealed", totpEnabledAt: new Date() }).where(eq(users.id, user.id));
    expect((await boss.post(`/admin/users/${user.id}/reset-two-factor`, { reason: "Lost phone, checked ID" })).status).toBe(200);
    const [u] = await t.db.select().from(users).where(eq(users.id, user.id));
    expect(u!.totpEnabledAt).toBeNull();
    expect(u!.totpSecret).toBeNull();
  });

  it("gives credits and AI fixes", async () => {
    const { user } = await signUp(t.app, "Friend");
    const ws = (await boss.get(`/admin/users/${user.id}`)).body.workspaces[0].id;
    expect((await boss.post(`/admin/workspaces/${ws}/grant`, { credits: 0, aiFixes: 0, reason: "nothing" })).status).toBe(400);
    expect((await boss.post(`/admin/workspaces/${ws}/grant`, { credits: 200, aiFixes: 2, reason: "Beta tester thanks" })).status).toBe(200);
    const [u] = await t.db.select().from(usage).where(eq(usage.workspaceId, ws));
    expect(u).toMatchObject({ bonusCredits: 200, bonusAiFixes: 2 });
    const detail = await boss.get(`/admin/workspaces/${ws}`);
    expect(detail.body.bonus).toEqual({ credits: 200, aiFixes: 2 });
    expect(detail.body.usage.credits.total).toBeGreaterThanOrEqual(200);
  });

  it("gives a complimentary plan until a date, ends it, and leaves paid plans alone", async () => {
    const { user } = await signUp(t.app, "Partner");
    const ws = (await boss.get(`/admin/users/${user.id}`)).body.workspaces[0].id;
    const until = new Date(Date.now() + 60 * 86_400_000).toISOString();
    expect((await boss.post(`/admin/workspaces/${ws}/complimentary`, { plan: "pro", until, reason: "Launch partner" })).status).toBe(200);
    let [s] = await t.db.select().from(subscriptions).where(eq(subscriptions.workspaceId, ws));
    expect(s).toMatchObject({ plan: "pro", status: "cancelling", paidVia: null });
    expect(s!.renewsAt.toISOString()).toBe(until);
    const listed = await boss.get(`/admin/workspaces?plan=pro`);
    expect((await boss.get(`/admin/workspaces?q=${encodeURIComponent(user.email ?? "")}`)).status).toBe(200);
    expect(listed.body.items.find((w: { id: string }) => w.id === ws).complimentary).toBe(true);

    expect((await boss.post(`/admin/workspaces/${ws}/complimentary/end`)).status).toBe(200);
    [s] = await t.db.select().from(subscriptions).where(eq(subscriptions.workspaceId, ws));
    expect(s!.plan).toBe("free");

    await t.db.update(subscriptions).set({ plan: "starter", paidVia: "gateway" }).where(eq(subscriptions.workspaceId, ws));
    expect((await boss.post(`/admin/workspaces/${ws}/complimentary`, { plan: "pro", until, reason: "x-x-x" })).status).toBe(409);
    expect((await boss.post(`/admin/workspaces/${ws}/complimentary/end`)).status).toBe(409);
  });

  it("takes down and restores a published site", async () => {
    const { user } = await signUp(t.app, "Site owner");
    const ws = (await boss.get(`/admin/users/${user.id}`)).body.workspaces[0].id;
    await t.db.insert(projects).values({ id: "prj_admintest1", workspaceId: ws, name: "Fake bank", liveUrl: "https://fake-bank.localhost:4000", status: "live" });
    expect((await boss.get(`/admin/sites?q=fake`)).body.items[0].id).toBe("prj_admintest1");
    expect((await boss.post(`/admin/sites/prj_admintest1/take-down`, { reason: "Phishing", notify: true })).status).toBe(200);
    expect((await boss.get(`/admin/sites?filter=taken_down`)).body.items.map((s: { id: string }) => s.id)).toContain("prj_admintest1");
    expect(t.mailer.sent.some((m) => m.to === user.email)).toBe(true);
    expect((await boss.post(`/admin/sites/prj_admintest1/restore`)).status).toBe(200);
    const [p] = await t.db.select().from(projects).where(eq(projects.id, "prj_admintest1"));
    expect(p!.takenDownAt).toBeNull();
  });

  it("retries a stuck email and shows the system page", async () => {
    const { user } = await signUp(t.app, "Mail");
    const ws = (await boss.get(`/admin/users/${user.id}`)).body.workspaces[0].id;
    await t.db.insert(emailOutbox).values({ id: "eml_stuck1", workspaceId: ws, kind: "receipt", key: "k1", payload: { kind: "plan_ended", plan: "Pro", reason: "unpaid" } as never, attempts: 5, lastError: "boom" });
    const sys = await boss.get("/admin/system");
    expect(sys.body.emails.find((e: { id: string }) => e.id === "eml_stuck1").givenUp).toBe(true);
    expect(sys.body.providers.payments).toBeDefined();
    expect((await boss.post("/admin/emails/eml_stuck1/retry")).status).toBe(200);
    const [e] = await t.db.select().from(emailOutbox).where(eq(emailOutbox.id, "eml_stuck1"));
    expect(e).toMatchObject({ attempts: 0, lastError: null });
  });

  it("lists payments, support tickets and the audit log", async () => {
    expect((await boss.get("/admin/orders?status=paid")).status).toBe(200);
    expect((await boss.get("/admin/support")).status).toBe(200);
    const log = await boss.get("/admin/audit");
    expect(log.body.items.length).toBeGreaterThan(5);
    const rows = await t.db.select().from(adminAudit);
    expect(rows.every((r) => r.actorEmail === ADMIN)).toBe(true);
  });

  it("tells individuals from teams, counts everything and pages through it", async () => {
    const { user: lead } = await signUp(t.app, "Team Lead");
    const { user: mate, email: mateEmail } = await signUp(t.app, "Team Mate");
    const [own] = await t.db.select().from(memberships).where(eq(memberships.userId, lead.id));
    await t.db.insert(memberships).values({ id: `mem_team_${lead.id}`, workspaceId: own!.workspaceId, userId: mate.id, email: mateEmail, role: "editor", status: "active" });

    const teams = await boss.get("/admin/workspaces?type=team");
    expect(teams.status).toBe(200);
    const team = teams.body.items.find((w: { id: string }) => w.id === own!.workspaceId);
    expect(team).toMatchObject({ type: "team", members: 2 });
    expect(teams.body.total).toBe(teams.body.items.length);
    const solo = await boss.get("/admin/workspaces?type=individual");
    expect(solo.body.items.every((w: { type: string }) => w.type === "individual")).toBe(true);
    expect(solo.body.items.some((w: { id: string }) => w.id === own!.workspaceId)).toBe(false);

    const inTeams = await boss.get("/admin/users?type=team");
    const ids = inTeams.body.items.map((u: { id: string }) => u.id);
    expect(ids).toEqual(expect.arrayContaining([lead.id, mate.id]));
    expect(inTeams.body.items.every((u: { type: string }) => u.type === "team")).toBe(true);
    expect((await boss.get("/admin/users?type=individual")).body.items.map((u: { id: string }) => u.id)).not.toContain(mate.id);

    const all = await boss.get("/admin/users");
    const pageTwo = await boss.get("/admin/users?pageSize=10&page=2");
    expect(pageTwo.body).toMatchObject({ page: 2, pageSize: 10, total: all.body.total, pages: Math.ceil(all.body.total / 10) });
    expect(pageTwo.body.items.length).toBe(Math.min(10, Math.max(0, all.body.total - 10)));
    expect((await boss.get("/admin/users?pageSize=500")).status).toBe(400);

    const o = (await boss.get("/admin/overview")).body;
    expect(o.accounts.teamWorkspaces).toBeGreaterThanOrEqual(1);
    expect(o.accounts.peopleInTeams).toBeGreaterThanOrEqual(2);
    expect(o.accounts.individualWorkspaces + o.accounts.teamWorkspaces).toBe(o.workspaces);
  });

  it("refuses everyone when the admin IP allowlist does not match", async () => {
    const t3 = await setup({ env: { ADMIN_EMAILS: "ip@pebblo.test", ADMIN_IPS: "10.9.9.9" } });
    try {
      const c = client(t3.app);
      const res = await c.post("/auth/signup", { name: "IP", email: "ip@pebblo.test", password: "correct-horse-1" });
      await t3.db.update(users).set({ emailVerified: true }).where(eq(users.id, res.body.user.id));
      const out = await c.get("/admin/overview");
      expect(out.status).toBe(403);
      expect(out.body.error.message).toMatch(/network/);
    } finally {
      await t3.close();
    }
  });
});
