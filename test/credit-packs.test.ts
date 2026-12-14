import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { subscriptions, usage } from "../src/db/schema/index.ts";
import { allowance, chargeUpTo, refundAiFix, refundCredits, spendCredits, useAiFix } from "../src/modules/billing/service.ts";
import { setup, signUp } from "./helpers.ts";

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup()));
afterAll(() => t.close());

/** A Free workspace (10 credits a month, no AI fixes) with one 100-credit pack bought. */
async function withPack() {
  const s = await signUp(t.app);
  const ws = s.user.workspaceId as string;
  expect((await s.c.post("/billing/add-ons", { kind: "credits", packId: "pack-s", currency: "INR" })).status).toBe(204);
  const credits = async () => (await s.c.get("/billing/usage")).body.credits as { used: number; total: number };
  const balance = async () => (await t.db.select().from(usage).where(eq(usage.workspaceId, ws)))[0]!;
  /** Moves the workspace into its next monthly period. */
  const nextMonth = async () => {
    await t.db.update(subscriptions).set({ renewsAt: new Date(Date.now() - 60_000) }).where(eq(subscriptions.workspaceId, ws));
    await s.c.get("/billing/usage");
  };
  return { ...s, ws, credits, balance, nextMonth };
}

describe("bought credits and fixes", () => {
  it("allowance: plan first, then the bought balance", () => {
    expect(allowance(10, 0, 100)).toEqual({ planLeft: 10, left: 110, total: 110 });
    expect(allowance(10, 30, 80)).toEqual({ planLeft: 0, left: 80, total: 110 });
  });

  it("a pack is used up for good: it does not refill next month", async () => {
    const w = await withPack();
    expect(await w.credits()).toEqual({ used: 0, total: 110 });
    await spendCredits(t.db, w.ws, 30); // 10 from the plan, 20 from the pack
    expect(await w.credits()).toEqual({ used: 30, total: 110 });
    expect((await w.balance()).bonusCredits).toBe(80);

    await w.nextMonth();
    // The plan's 10 come back; the pack has 80 left, not 100.
    expect(await w.credits()).toEqual({ used: 0, total: 90 });
    await expect(spendCredits(t.db, w.ws, 91)).rejects.toThrow(/Not enough builder credits/);
    await spendCredits(t.db, w.ws, 90);
    await w.nextMonth();
    expect(await w.credits()).toEqual({ used: 0, total: 10 });
  });

  it("refunds give back bought credits first, and settling never overspends", async () => {
    const w = await withPack();
    await spendCredits(t.db, w.ws, 15); // 10 plan + 5 pack
    await refundCredits(t.db, w.ws, 8); // 5 back to the pack, 3 to the plan
    expect((await w.balance()).bonusCredits).toBe(100);
    expect(await w.credits()).toEqual({ used: 7, total: 110 });

    expect((await chargeUpTo(t.db, w.ws, 500)).charged).toBe(103);
    expect((await w.balance()).bonusCredits).toBe(0);
    expect((await chargeUpTo(t.db, w.ws, 5)).charged).toBe(0);
  });

  it("the monthly cap still applies to bought credits", async () => {
    const w = await withPack();
    expect((await w.c.put("/billing/spend-controls", { monthlyCap: 40, alertAt: null, confirmFrom: null })).status).toBeLessThan(300);
    await spendCredits(t.db, w.ws, 40);
    await expect(spendCredits(t.db, w.ws, 1)).rejects.toThrow(/monthly credit cap/);
    expect((await w.balance()).bonusCredits).toBe(70);
  });

  it("extra AI fixes are used up for good too", async () => {
    const w = await withPack();
    expect((await w.c.post("/billing/add-ons", { kind: "ai_fixes", quantity: 2, currency: "INR" })).status).toBe(204);
    await useAiFix(t.db, w.ws);
    expect((await w.balance()).bonusAiFixes).toBe(1);
    await w.nextMonth();
    expect((await w.c.get("/billing/usage")).body.aiFixes).toEqual({ used: 0, total: 1 });
    await useAiFix(t.db, w.ws);
    await expect(useAiFix(t.db, w.ws)).rejects.toThrow();
    await refundAiFix(t.db, w.ws);
    expect((await w.balance()).bonusAiFixes).toBe(1);
  });
});
