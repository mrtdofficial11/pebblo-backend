import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { subscriptions } from "../src/db/schema/index.ts";
import { dispatchNotices } from "../src/modules/email/dispatch.ts";
import { setup, signUp } from "./helpers.ts";

type T = Awaited<ReturnType<typeof setup>>;
const DAY = 86_400_000;
const setSub = (t: T, ws: string, values: Partial<typeof subscriptions.$inferInsert>) => t.db.update(subscriptions).set(values).where(eq(subscriptions.workspaceId, ws));
const subscription = async (c: Awaited<ReturnType<typeof signUp>>["c"]) => (await c.get("/billing/subscription")).body;

describe("pausing a plan (mock payments)", () => {
  let t: T;
  beforeAll(async () => (t = await setup()));
  afterAll(() => t.close());

  async function onPro() {
    const s = await signUp(t.app);
    expect((await s.c.post("/billing/subscription/change", { plan: "pro", cycle: "monthly", currency: "INR" })).status).toBe(200);
    return s;
  }

  it("keeps the paid plan until the period ends, then runs on Free and remembers the plan", async () => {
    const { c, user } = await onPro();
    const paused = (await c.post("/billing/subscription/pause")).body;
    expect(paused).toMatchObject({ plan: "pro", status: "paused", pause: { plan: "pro", until: null } });
    expect(paused.pause.startsAt).toBe(paused.renewsAt);

    // Resuming before it starts simply keeps the plan.
    expect((await c.post("/billing/subscription/resume")).body).toMatchObject({ plan: "pro", status: "active" });
    expect((await c.post("/billing/subscription/pause")).status).toBe(200);

    // The paid period ends: the pause starts.
    const ended = new Date(Date.now() - 60_000);
    await setSub(t, user.workspaceId, { renewsAt: ended });
    const s = await subscription(c);
    expect(s).toMatchObject({ plan: "free", status: "paused", pause: { plan: "pro", cycle: "monthly", startsAt: null } });
    expect(new Date(s.pause.until).getTime()).toBeGreaterThan(Date.now() + 80 * DAY);
    expect((await c.get("/billing/usage")).body.credits.total).toBe(10);
    // It cannot be cancelled (it already ends by itself), and a month later it is still paused.
    expect((await c.post("/billing/subscription/cancel", { reason: "too_expensive" })).status).toBe(409);
    await setSub(t, user.workspaceId, { renewsAt: new Date(Date.now() - 60_000) });
    expect(await subscription(c)).toMatchObject({ plan: "free", status: "paused", pause: { plan: "pro" } });

    // Resuming buys the plan again.
    expect((await c.post("/billing/subscription/resume")).body).toMatchObject({ plan: "pro", status: "active" });
    expect((await subscription(c)).pause).toBeUndefined();
  });

  it("stays on Free when 3 months pass without resuming, and says so", async () => {
    const { c, user, email } = await onPro();
    await c.post("/billing/subscription/pause");
    await setSub(t, user.workspaceId, { renewsAt: new Date(Date.now() - 60_000) });
    await subscription(c);
    await setSub(t, user.workspaceId, { pausedUntil: new Date(Date.now() - 60_000), renewsAt: new Date(Date.now() - 30_000) });
    const s = await subscription(c);
    expect(s).toMatchObject({ plan: "free", status: "active" });
    expect(s.pause).toBeUndefined();
    await dispatchNotices(t.app.ctx);
    expect(t.mailer.sent.some((m) => m.to === email && m.text.includes("3-month pause of Pro has ended"))).toBe(true);
  });

  it("only pauses an active paid plan", async () => {
    const free = await signUp(t.app);
    expect((await free.c.post("/billing/subscription/pause")).status).toBe(409);
    const { c } = await onPro();
    await c.post("/billing/subscription/cancel", { reason: "too_expensive" });
    expect((await c.post("/billing/subscription/pause")).body.error.message).toBe("Only an active plan can be paused.");
  });
});

describe("pausing a plan (real payments)", () => {
  const keys = { PAYMENTS_PROVIDER: "gateways", RAZORPAY_KEY_ID: "rzp_test_key", RAZORPAY_KEY_SECRET: "rzp_secret", RAZORPAY_WEBHOOK_SECRET: "rzp_whsec", STRIPE_SECRET_KEY: "sk_test_123", STRIPE_WEBHOOK_SECRET: "whsec_123" };
  let t: T;
  beforeAll(async () => (t = await setup({ env: keys })));
  afterAll(() => t.close());

  it("sends resuming a started pause to checkout, and never charges a paused plan", async () => {
    const { c, user } = await signUp(t.app);
    await setSub(t, user.workspaceId, { plan: "pro", cycle: "monthly", paidVia: "gateway", renewsAt: new Date(Date.now() + 5 * DAY) });
    expect((await c.post("/billing/subscription/pause")).status).toBe(200);
    // No "renewal due" grace period: the pause starts instead.
    await setSub(t, user.workspaceId, { renewsAt: new Date(Date.now() - 60_000) });
    expect(await subscription(c)).toMatchObject({ plan: "free", status: "paused", pause: { plan: "pro" } });
    const resume = await c.post("/billing/subscription/resume");
    expect(resume.status).toBe(402);
    expect(resume.body.error.code).toBe("payment_required");
  });
});
