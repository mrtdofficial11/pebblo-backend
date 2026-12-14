import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { aiRuns, statusDays, users } from "../src/db/schema/index.ts";
import { currentHealth, publicStatus, recordHealth } from "../src/modules/status/service.ts";
import { newId } from "../src/lib/ids.ts";
import { setup, signUp } from "./helpers.ts";

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => {
  t = await setup();
});
afterAll(() => t.close());

const MIN = 60_000;
const allUp = { app: "up", builder: "up", checks: "up", sites: "up", email: "up", billing: "up" } as const;

async function staffMember() {
  const s = await signUp(t.app, "Status Staff");
  await t.db.update(users).set({ emailVerified: true }).where(eq(users.email, s.email));
  t.app.ctx.env.STAFF_EMAILS.push(s.email);
  return s;
}

describe("uptime record", () => {
  it("counts recorded minutes, and gaps while nothing was recording as downtime", async () => {
    await t.db.delete(statusDays);
    const start = new Date("2026-03-10T10:00:00Z");
    // 60 minutes recorded: 50 up, 10 with published apps down. Then 30 minutes with no recording at all.
    for (let i = 0; i < 60; i++) await recordHealth(t.app.ctx, i < 50 ? allUp : { ...allUp, sites: "down" }, new Date(start.getTime() + i * MIN));
    const now = new Date(start.getTime() + 90 * MIN);
    const s = await publicStatus(t.app.ctx, now);
    const sites = s.components.find((c) => c.id === "sites")!;
    const app = s.components.find((c) => c.id === "app")!;
    const today = sites.days.at(-1)!;
    expect(today.date).toBe("2026-03-10");
    expect(today.worst).toBe("down");
    // 30 unrecorded minutes (less 2 of slack) count against every part.
    expect(app.days.at(-1)!.minutes).toEqual({ up: 60, degraded: 0, down: 28 });
    expect(sites.days.at(-1)!.minutes).toEqual({ up: 50, degraded: 0, down: 38 });
    expect(sites.uptime).toBeCloseTo(50 / 88);
    // Before recording started there is no data, not downtime.
    expect(sites.days.at(-2)).toMatchObject({ uptime: null, worst: null });
    expect(sites.days).toHaveLength(90);
    // The last sample is over 5 minutes old, so the current state falls back to "up" unless an incident says otherwise.
    expect(sites.status).toBe("up");
    const fresh = await publicStatus(t.app.ctx, new Date(start.getTime() + 61 * MIN));
    expect(fresh.components.find((c) => c.id === "sites")!.status).toBe("down");
    expect(fresh.overall).toBe("down");
  });

  it("reads problems from the alert checks and the AI builder's recent runs", async () => {
    const s = await signUp(t.app);
    const h1 = await currentHealth(t.app.ctx, [{ key: "storage_unreachable", summary: "" }, { key: "email_backlog", summary: "" }]);
    expect(h1).toMatchObject({ sites: "down", builder: "degraded", email: "degraded", app: "up", billing: "up" });
    await t.db.insert(aiRuns).values(
      Array.from({ length: 4 }, (_, i) => ({ id: newId("run"), workspaceId: s.user.workspaceId, mode: "build" as const, status: (i < 3 ? "failed" : "done") as "failed" | "done", credits: 1 })),
    );
    expect((await currentHealth(t.app.ctx, [])).builder).toBe("down");
  });
});

describe("incidents", () => {
  it("only staff with a verified email can post", async () => {
    const someone = await signUp(t.app);
    const body = { title: "Builder is slow", impact: "minor", status: "investigating", components: ["builder"], message: "Looking into it." };
    expect((await someone.c.post("/status/incidents", body)).status).toBe(403);
    expect((await t.app.inject({ method: "POST", url: "/api/v1/status/incidents", payload: body })).statusCode).toBe(401);
    expect(someone.user.staff).toBeUndefined();
  });

  it("open, update and resolve, shown on the public page", async () => {
    const s = await staffMember();
    expect((await s.c.get("/auth/me")).body.user.staff).toBe(true);
    const open = await s.c.post("/status/incidents", {
      title: "Published apps not loading",
      impact: "critical",
      status: "investigating",
      components: ["sites"],
      message: "Some published apps show an error. We are looking into it.",
    });
    expect(open.status).toBe(201);
    const id = open.body.id as string;

    const anon = await t.app.inject({ url: "/api/v1/status" });
    expect(anon.statusCode).toBe(200);
    expect(anon.headers["cache-control"]).toBe("public, max-age=0, s-maxage=30");
    let page = anon.json();
    expect(page.overall).toBe("down");
    expect(page.components.find((c: { id: string }) => c.id === "sites").status).toBe("down");
    expect(page.active).toHaveLength(1);
    expect(page.active[0]).toMatchObject({ title: "Published apps not loading", status: "investigating" });
    expect(JSON.stringify(page)).not.toContain(s.email);

    expect((await s.c.post(`/status/incidents/${id}/updates`, { status: "monitoring", impact: "minor", message: "A fix is out; watching." })).status).toBe(201);
    page = (await s.c.get("/status")).body;
    expect(page.overall).toBe("degraded");
    expect(page.active[0].updates.map((u: { status: string }) => u.status)).toEqual(["monitoring", "investigating"]);

    await s.c.post(`/status/incidents/${id}/updates`, { status: "resolved", message: "All published apps load again." });
    page = (await s.c.get("/status")).body;
    expect(page.active).toHaveLength(0);
    expect(page.past[0]).toMatchObject({ id, status: "resolved" });
    expect(page.past[0].resolvedAt).toBeTruthy();
    // The day still shows the incident on its bar.
    expect(page.components.find((c: { id: string }) => c.id === "sites").days.at(-1).worst).toBe("degraded");

    expect((await s.c.post(`/status/incidents/inc_missing123/updates`, { status: "resolved", message: "x" })).status).toBe(404);
    expect((await s.c.post("/status/incidents", { title: "x", impact: "minor", status: "investigating", components: [], message: "" })).status).toBe(400);
    expect((await s.c.del(`/status/incidents/${id}`)).status).toBe(204);
    expect((await s.c.get("/status")).body.past).toHaveLength(0);
  });
});
