import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spendCredits } from "../src/modules/billing/service.ts";
import { eq } from "drizzle-orm";
import { subscriptions } from "../src/db/schema/index.ts";
import { setup, signUp } from "./helpers.ts";

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup()));
afterAll(() => t.close());

describe("billing", () => {
  it("starts on Free with the Free limits", async () => {
    const { c } = await signUp(t.app);
    const u = (await c.get("/billing/usage")).body;
    expect(u).toMatchObject({ credits: { used: 0, total: 10 }, projects: { used: 0, total: 1 }, seats: { used: 1, total: 1 }, creditCap: null });
  });

  it("upgrades with an invoice priced by the server, then cancels and resumes", async () => {
    const { c } = await signUp(t.app);
    const sub = await c.post("/billing/subscription/change", { plan: "pro", cycle: "annual", currency: "INR" });
    expect(sub.body).toMatchObject({ plan: "pro", cycle: "annual", status: "active" });
    const inv = (await c.get("/billing/invoices")).body;
    expect(inv[0]).toMatchObject({ amount: 14990, currency: "INR", status: "paid" });
    expect((await c.get("/billing/usage")).body.credits.total).toBe(200);

    expect((await c.post("/billing/subscription/cancel", { reason: "It costs too much" })).body).toMatchObject({ status: "cancelling", cancelReason: "It costs too much" });
    expect((await c.post("/billing/subscription/resume")).body.status).toBe("active");
  });

  it("adds credit packs and AI fixes on top of the plan", async () => {
    const { c } = await signUp(t.app);
    expect((await c.post("/billing/add-ons", { kind: "credits", packId: "pack-s", currency: "USD" })).status).toBe(204);
    expect((await c.post("/billing/add-ons", { kind: "ai_fixes", quantity: 2, currency: "USD" })).status).toBe(204);
    const u = (await c.get("/billing/usage")).body;
    expect(u.credits.total).toBe(110);
    expect(u.aiFixes.total).toBe(2);
    expect((await c.post("/billing/add-ons", { kind: "credits", packId: "free-money", currency: "USD" })).status).toBe(400);
  });

  it("charges credits, respects the cap and reports the alert once", async () => {
    const { c, user } = await signUp(t.app);
    await c.post("/billing/subscription/change", { plan: "pro", cycle: "monthly", currency: "INR" });
    expect((await c.put("/billing/spend-controls", { monthlyCap: 20, alertAt: 50, confirmFrom: 3 })).body).toEqual({ monthlyCap: 20, alertAt: 50, confirmFrom: 3 });

    expect((await spendCredits(t.db, user.workspaceId, 8)).alertCrossed).toBeNull();
    expect((await spendCredits(t.db, user.workspaceId, 4)).alertCrossed).toBe(60);
    expect((await spendCredits(t.db, user.workspaceId, 4)).alertCrossed).toBeNull();
    await expect(spendCredits(t.db, user.workspaceId, 5)).rejects.toMatchObject({ code: "limit_reached" });
    expect((await c.get("/billing/usage")).body.credits).toEqual({ used: 16, total: 200 });
  });

  it("never overspends when charges race", async () => {
    const { user } = await signUp(t.app);
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => spendCredits(t.db, user.workspaceId, 3)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
  });

  it("saves billing details and checks GSTIN", async () => {
    const { c } = await signUp(t.app);
    const base = { name: "Asha Rao", address: "12 MG Road", city: "Pune", postalCode: "411001", state: "Maharashtra", country: "India" };
    expect((await c.put("/billing/details", { ...base, gstin: "BAD" })).status).toBe(400);
    expect((await c.put("/billing/details", { ...base, gstin: "27abcde1234f1z5" })).body.gstin).toBe("27ABCDE1234F1Z5");
  });

  it("asks individuals in India only for their state; businesses and buyers abroad give an address", async () => {
    const { c } = await signUp(t.app);
    // An individual in India: name, country and state are enough.
    const person = await c.put("/billing/details", { name: "Asha Rao", state: "Maharashtra", country: "India" });
    expect(person.status).toBe(200);
    expect(person.body).toEqual({ name: "Asha Rao", state: "Maharashtra", country: "India" });
    expect((await c.put("/billing/details", { name: "Asha Rao", country: "India" })).body.error.details).toContainEqual({ field: "state", message: "Choose your state." });
    // A business (company or GSTIN) needs the full address.
    expect((await c.put("/billing/details", { name: "Asha Rao", company: "Glow Salon LLP", state: "Maharashtra", country: "India" })).body.error.details).toContainEqual({ field: "address", message: "Enter a street address." });
    expect((await c.put("/billing/details", { name: "Asha Rao", gstin: "27ABCDE1234F1Z5", state: "Maharashtra", country: "India" })).status).toBe(400);
    // Outside India too.
    expect((await c.put("/billing/details", { name: "Sam Lee", country: "Singapore" })).status).toBe(400);
    expect((await c.put("/billing/details", { name: "Sam Lee", address: "1 Raffles Place", city: "Singapore", postalCode: "048616", country: "Singapore" })).status).toBe(200);
  });
});

describe("downgrades", () => {
  const end = (workspaceId: string) => t.db.update(subscriptions).set({ renewsAt: new Date(Date.now() - 1000) }).where(eq(subscriptions.workspaceId, workspaceId));

  it("wait for the renewal, can be called off, and then apply with no charge", async () => {
    const { c, user } = await signUp(t.app);
    await c.post("/billing/subscription/change", { plan: "pro", cycle: "monthly", currency: "INR" });
    const invoices = (await c.get("/billing/invoices")).body.length;

    const down = (await c.post("/billing/subscription/change", { plan: "starter", cycle: "monthly", currency: "INR" })).body;
    expect(down).toMatchObject({ plan: "pro", status: "active", scheduledChange: { plan: "starter", cycle: "monthly", at: down.renewsAt } });
    // Pro limits stay until then.
    expect((await c.get("/billing/usage")).body.projects.total).toBeGreaterThan(3);

    // Picking Pro again keeps it.
    const kept = (await c.post("/billing/subscription/change", { plan: "pro", cycle: "monthly", currency: "INR" })).body;
    expect(kept.scheduledChange).toBeUndefined();
    expect(kept.plan).toBe("pro");

    await c.post("/billing/subscription/change", { plan: "starter", cycle: "monthly", currency: "INR" });
    await end(user.workspaceId);
    const after = (await c.get("/billing/subscription")).body;
    expect(after).toMatchObject({ plan: "starter", cycle: "monthly", status: "active" });
    expect(after.scheduledChange).toBeUndefined();
    expect(new Date(after.renewsAt).getTime()).toBeGreaterThan(Date.now());
    expect((await c.get("/billing/invoices")).body.length).toBe(invoices);
  });

  it("annual to monthly waits too; cancelling clears a scheduled change; upgrades are immediate", async () => {
    const { c, user } = await signUp(t.app);
    await c.post("/billing/subscription/change", { plan: "pro", cycle: "annual", currency: "INR" });
    expect((await c.post("/billing/subscription/change", { plan: "pro", cycle: "monthly", currency: "INR" })).body).toMatchObject({ cycle: "annual", scheduledChange: { cycle: "monthly" } });
    const cancelled = (await c.post("/billing/subscription/cancel", { reason: "too_expensive" })).body;
    expect(cancelled.status).toBe("cancelling");
    expect(cancelled.scheduledChange).toBeUndefined();
    expect((await c.post("/billing/subscription/change", { plan: "agency", cycle: "annual", currency: "INR" })).body).toMatchObject({ plan: "agency", status: "active" });

    // Down to Free at the end of the period.
    await c.post("/billing/subscription/change", { plan: "free", cycle: "monthly", currency: "INR" });
    await end(user.workspaceId);
    expect((await c.get("/billing/subscription")).body).toMatchObject({ plan: "free", status: "active" });
  });
});
