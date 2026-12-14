import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { notifications } from "../src/db/schema/index.ts";
import { spendCredits } from "../src/modules/billing/service.ts";
import { enqueue } from "../src/modules/email/outbox.ts";
import { pruneNotifications } from "../src/modules/notifications/service.ts";
import { whenIdle } from "../src/modules/scans/service.ts";
import { leakyApp } from "./fixtures/projects.ts";
import { client, setup, signUp } from "./helpers.ts";

type T = Awaited<ReturnType<typeof setup>>;
let t: T;
beforeAll(async () => (t = await setup()));
afterAll(() => t.close());

const PASSWORD = "correct-horse-1";
const prefsWith = (over: Record<string, { inApp: boolean }>) => {
  const base = { inApp: true, email: true, whatsapp: false, slack: false };
  const all = { scan_finished: base, rescan_drop: base, fix_pr: base, credits_low: base, product_news: { ...base, inApp: false, email: false } } as Record<string, typeof base>;
  for (const [k, v] of Object.entries(over)) all[k] = { ...all[k]!, ...v };
  return all;
};

/** Owner on Pro with an editor and an admin who have signed in to the workspace. */
async function team() {
  const owner = await signUp(t.app, "Asha Rao");
  const ws = owner.user.workspaceId as string;
  await owner.c.post("/billing/subscription/change", { plan: "pro", cycle: "monthly", currency: "INR" });
  const join = async (role: "editor" | "admin") => {
    const s = await signUp(t.app, role === "editor" ? "Ed Itor" : "Ad Min");
    await owner.c.post("/workspace/invites", { email: s.email, role });
    const c = client(t.app);
    await c.post("/auth/login", { email: s.email, password: PASSWORD });
    c.useWorkspace(ws);
    return { ...s, c };
  };
  return { owner, ws, editor: await join("editor"), admin: await join("admin") };
}

async function runCheck(c: ReturnType<typeof client>) {
  const p = (await c.post("/projects", { name: "Glow Salon" })).body;
  await c.put(`/projects/${p.id}/builder`, { messages: [], files: leakyApp.map((f) => ({ ...f, language: "text" })), html: "", versions: [] });
  const scan = (await c.post(`/projects/${p.id}/scans`)).body;
  await whenIdle();
  return { projectId: p.id as string, scanId: scan.id as string };
}

describe("notifications", () => {
  it("a finished check reaches members who want it, links to the report, and can be read", async () => {
    const { owner, editor, admin } = await team();
    await admin.c.put("/me/notification-prefs", prefsWith({ scan_finished: { inApp: false } }));
    const { projectId, scanId } = await runCheck(owner.c);

    const mine = (await owner.c.get("/notifications")).body;
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ kind: "scan_finished", read: false, href: `/app/projects/${projectId}/check/${scanId}` });
    expect(mine[0].text).toMatch(/^Launch Check finished on Glow Salon: \d+\/100 \(\d+ critical\)$/);
    expect((await editor.c.get("/notifications")).body).toHaveLength(1);
    expect((await admin.c.get("/notifications")).body).toHaveLength(0);

    // Someone else's ids do nothing; your own get marked; no ids marks all.
    expect((await editor.c.post("/notifications/read", { ids: [mine[0].id] })).status).toBe(204);
    expect((await owner.c.get("/notifications")).body[0].read).toBe(false);
    await owner.c.post("/notifications/read", { ids: [mine[0].id] });
    expect((await owner.c.get("/notifications")).body[0].read).toBe(true);
    await editor.c.post("/notifications/read", {});
    expect((await editor.c.get("/notifications")).body[0].read).toBe(true);
    expect((await client(t.app).get("/notifications")).status).toBe(401);
  });

  it("low credits: once per period, for members who want it", async () => {
    const { owner, ws, editor } = await team();
    await editor.c.put("/me/notification-prefs", prefsWith({ credits_low: { inApp: false } }));
    const limit = (await owner.c.get("/billing/usage")).body.credits.total as number;
    await spendCredits(t.db, ws, Math.ceil(limit * 0.85));
    await spendCredits(t.db, ws, 1);
    const n = (await owner.c.get("/notifications")).body.filter((x: { kind: string }) => x.kind === "credits_low");
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ href: "/app/billing" });
    expect(n[0].text).toContain("of this month's builder credits are used");
    expect((await editor.c.get("/notifications")).body.filter((x: { kind: string }) => x.kind === "credits_low")).toHaveLength(0);
  });

  it("billing problems go to owners and admins only, once per notice", async () => {
    const { owner, ws, editor, admin } = await team();
    const notice = { kind: "renewal_due" as const, plan: "pro", graceUntil: new Date(Date.now() + 7 * 86_400_000).toISOString(), amount: 1499, currency: "INR" as const };
    await t.db.transaction((tx) => enqueue(tx, ws, "period-1", notice));
    await t.db.transaction((tx) => enqueue(tx, ws, "period-1", notice));
    for (const who of [owner, admin]) {
      const bills = (await who.c.get("/notifications")).body.filter((x: { kind: string }) => x.kind === "billing");
      expect(bills).toHaveLength(1);
      expect(bills[0].text).toMatch(/^Your Pro plan renewal is due\. Pay by \d+ \w+ to keep it\.$/);
    }
    expect((await editor.c.get("/notifications")).body.filter((x: { kind: string }) => x.kind === "billing")).toHaveLength(0);
  });

  it("a role change tells the member; notifications stay in their workspace", async () => {
    const { owner, editor } = await team();
    const members = (await owner.c.get("/workspace/members")).body as { id: string; email: string }[];
    const m = members.find((x) => x.email === editor.email)!;
    await owner.c.patch(`/workspace/members/${m.id}`, { role: "viewer" });
    const got = (await editor.c.get("/notifications")).body;
    expect(got[0]).toMatchObject({ kind: "team", text: "Your role is now viewer: you can view projects and reports." });
    // In their own workspace the editor sees none of it.
    editor.c.useWorkspace(editor.user.workspaceId);
    expect((await editor.c.get("/notifications")).body).toHaveLength(0);
  });

  it("old notifications are removed after 90 days", async () => {
    const { owner } = await team();
    await runCheck(owner.c);
    const before = (await t.db.select().from(notifications).where(eq(notifications.userId, owner.user.id))).length;
    expect(before).toBeGreaterThan(0);
    await pruneNotifications(t.db, new Date(Date.now() + 91 * 86_400_000));
    expect(await t.db.select().from(notifications).where(eq(notifications.userId, owner.user.id))).toHaveLength(0);
  });
});
