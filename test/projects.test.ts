import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setup, signUp } from "./helpers.ts";

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup()));
afterAll(() => t.close());

describe("projects", () => {
  it("creates, lists, renames, duplicates and deletes within plan limits", async () => {
    const { c } = await signUp(t.app);
    await c.post("/billing/subscription/change", { plan: "starter", cycle: "monthly", currency: "INR" });

    const created = await c.post("/projects", { name: "Glow Salon", prompt: "A booking app for my salon" });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "Glow Salon", status: "draft", source: "built" });

    expect((await c.get("/projects")).body).toHaveLength(1);
    expect((await c.patch(`/projects/${created.body.id}`, { name: "Glow Salon Booking" })).body.name).toBe("Glow Salon Booking");
    expect((await c.post(`/projects/${created.body.id}/duplicate`)).body.name).toBe("Glow Salon Booking (copy)");
    expect((await c.get("/prompts/recent")).body[0].text).toBe("A booking app for my salon");
    expect((await c.get("/activity")).body[0].kind).toBe("project_created");

    expect((await c.del(`/projects/${created.body.id}`)).status).toBe(204);
    expect((await c.get(`/projects/${created.body.id}`)).status).toBe(404);
  });

  it("stops at the plan's project limit", async () => {
    const { c } = await signUp(t.app);
    expect((await c.post("/projects", {})).status).toBe(201);
    const second = await c.post("/projects", {});
    expect(second.status).toBe(402);
    expect(second.body.error.code).toBe("limit_reached");
  });

  it("never shows another workspace's projects", async () => {
    const a = await signUp(t.app);
    const b = await signUp(t.app);
    const p = await a.c.post("/projects", { name: "Private" });
    expect((await b.c.get(`/projects/${p.body.id}`)).status).toBe(404);
    expect((await b.c.patch(`/projects/${p.body.id}`, { name: "Mine now" })).status).toBe(404);
    expect((await b.c.get("/projects")).body).toHaveLength(0);
  });

  it("needs a session", async () => {
    const { client } = await import("./helpers.ts");
    expect((await client(t.app).get("/projects")).status).toBe(401);
  });
});
