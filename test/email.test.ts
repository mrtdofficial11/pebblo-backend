import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { emailOutbox, subscriptions } from "../src/db/schema/index.ts";
import { reliableMailer, resendDriver, type Mail } from "../src/lib/mailer.ts";
import { emails } from "../src/modules/email/templates.ts";
import { runBillingJobs } from "../src/modules/billing/notices.ts";
import { setup, signUp } from "./helpers.ts";

const silent = { info() {}, warn() {}, error() {} } as never;
const DAY = 86_400_000;

describe("email templates", () => {
  it("escapes names in HTML and keeps a plain-text version", () => {
    const m = emails.verifyCode({ name: `<img src=x onerror="alert(1)">`, code: "482913", minutes: 15 });
    expect(m.subject).toBe("482913 is your Pebblo code");
    expect(m.html).not.toContain("<img src=x");
    expect(m.html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(m.html).toContain("482913");
    expect(m.text).toContain("482913");
  });

  it("shows GST on INR receipts only", () => {
    const base = { item: "Pro plan (monthly)", number: "SR/2026-27/00007", date: new Date("2026-12-09T10:00:00Z"), provider: "Razorpay", link: "http://x/app/billing" };
    const inr = emails.receipt({ ...base, amount: 1499, tax: 270, currency: "INR" });
    expect(inr.text).toContain("GST: ₹270");
    expect(inr.text).toContain("Total paid: ₹1,769");
    const usd = emails.receipt({ ...base, amount: 19, tax: 0, currency: "USD" });
    expect(usd.text).not.toContain("GST");
    expect(usd.text).toContain("Total paid: $19");
  });
});

describe("Resend driver", () => {
  const mail: Mail = { to: "asha@example.com", subject: "Hi", text: "Hello", html: "<p>Hello</p>", tag: "receipt", idempotencyKey: "mail_1-asha@example.com" };
  const fakeResend = (statuses: number[]) => {
    const calls: { headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const fetch = async (_url: string | URL | Request, init: RequestInit = {}) => {
      calls.push({ headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      const status = statuses.shift() ?? 200;
      return new Response(JSON.stringify(status === 200 ? { id: "em_1" } : { name: "error", message: `status ${status}` }), { status });
    };
    return { calls, driver: resendDriver({ fetch: fetch as typeof globalThis.fetch, apiUrl: "https://api.resend.com", apiKey: "re_test", from: "Pebblo <hello@mail.test>", replyTo: "support@mail.test" }) };
  };

  it("sends the email with the key, sender and idempotency key", async () => {
    const { calls, driver } = fakeResend([200]);
    expect(await reliableMailer(driver, silent, []).send(mail)).toBe(true);
    expect(calls[0]!.headers).toMatchObject({ authorization: "Bearer re_test", "idempotency-key": "mail_1-asha@example.com" });
    expect(calls[0]!.body).toEqual({ from: "Pebblo <hello@mail.test>", to: ["asha@example.com"], subject: "Hi", text: "Hello", html: "<p>Hello</p>", reply_to: "support@mail.test", tags: [{ name: "category", value: "receipt" }] });
  });

  it("sends attachments as base64, and a per-email reply-to wins", async () => {
    const { calls, driver } = fakeResend([200]);
    await reliableMailer(driver, silent, []).send({ ...mail, replyTo: "customer@example.com", attachments: [{ filename: "a.png", content: Buffer.from("png"), contentType: "image/png" }] });
    expect(calls[0]!.body).toMatchObject({ reply_to: "customer@example.com", attachments: [{ filename: "a.png", content: Buffer.from("png").toString("base64"), content_type: "image/png" }] });
  });

  it("retries rate limits and server errors, but not rejected emails, and never throws", async () => {
    const flaky = fakeResend([429, 503, 200]);
    expect(await reliableMailer(flaky.driver, silent, [1, 1]).send(mail)).toBe(true);
    expect(flaky.calls).toHaveLength(3);

    const rejected = fakeResend([422]);
    expect(await reliableMailer(rejected.driver, silent, [1, 1]).send(mail)).toBe(false);
    expect(rejected.calls).toHaveLength(1);

    const down = resendDriver({ fetch: (async () => { throw new Error("ECONNREFUSED"); }) as never, apiUrl: "https://api.resend.com", apiKey: "k", from: "a@b.c" });
    expect(await reliableMailer(down, silent, [1]).send(mail)).toBe(false);
  });
});

describe("billing emails", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => (t = await setup()));
  afterAll(() => t.close());

  const setSub = (workspaceId: string, values: Partial<typeof subscriptions.$inferInsert>) => t.db.update(subscriptions).set(values).where(eq(subscriptions.workspaceId, workspaceId));
  const mailsTo = (email: string, word: string) => t.mailer.sent.filter((m) => m.to === email && m.subject.includes(word));

  it("emails the owner a receipt after a payment", async () => {
    const s = await signUp(t.app);
    const order = (await s.c.post("/billing/orders", { kind: "credits", packId: "pack-m", currency: "INR" })).body;
    await s.c.post(`/billing/orders/${order.id}/confirm`, { method: "upi", upiId: "asha@okhdfc" });
    const [receipt] = mailsTo(s.email, "Receipt");
    expect(receipt?.subject).toMatch(/^Receipt SR\/\d{4}-\d{2}\/\d{5}: 300 builder credits$/);
    expect(receipt?.text).toContain("Total paid: ₹2,831");
    expect(receipt?.html).toContain("View invoices");
    await runBillingJobs(t.app.ctx);
    expect(mailsTo(s.email, "Receipt")).toHaveLength(1);
  });

  it("reminds 3 days before a renewal, once", async () => {
    const s = await signUp(t.app);
    await setSub(s.user.workspaceId, { plan: "pro", paidVia: "gateway", renewsAt: new Date(Date.now() + 2 * DAY) });
    await runBillingJobs(t.app.ctx);
    await runBillingJobs(t.app.ctx);
    const reminders = mailsTo(s.email, "renews on");
    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.text).toContain("₹1,499 + GST");
  });

  it("an unpaid renewal: 'renewal due' when the period ends, 'plan ended' after the grace period", async () => {
    const s = await signUp(t.app);
    const ws = s.user.workspaceId;
    await setSub(ws, { plan: "pro", paidVia: "gateway", renewsAt: new Date(Date.now() - DAY) });
    await runBillingJobs(t.app.ctx);
    expect((await t.db.select().from(subscriptions).where(eq(subscriptions.workspaceId, ws)))[0]!.status).toBe("past_due");
    expect(mailsTo(s.email, "Action needed")).toHaveLength(1);

    await runBillingJobs(t.app.ctx, new Date(Date.now() + 7 * DAY));
    expect((await t.db.select().from(subscriptions).where(eq(subscriptions.workspaceId, ws)))[0]!.plan).toBe("free");
    const ended = mailsTo(s.email, "Free plan");
    expect(ended).toHaveLength(1);
    expect(ended[0]!.text).toContain("was not paid within 7 days");
  });

  it("the same emails are queued when the period ends while someone uses the app", async () => {
    const s = await signUp(t.app);
    await setSub(s.user.workspaceId, { plan: "starter", paidVia: "gateway", renewsAt: new Date(Date.now() - DAY) });
    expect((await s.c.get("/billing/subscription")).body.status).toBe("past_due");
    await runBillingJobs(t.app.ctx);
    expect(mailsTo(s.email, "Action needed")).toHaveLength(1);
  });

  it("retries a failed send later instead of losing it", async () => {
    const s = await signUp(t.app);
    const send = t.mailer.send;
    t.mailer.send = async () => false;
    await setSub(s.user.workspaceId, { plan: "pro", paidVia: "gateway", renewsAt: new Date(Date.now() + DAY) });
    await runBillingJobs(t.app.ctx);
    t.mailer.send = send;
    const [row] = await t.db.select().from(emailOutbox).where(eq(emailOutbox.workspaceId, s.user.workspaceId));
    expect(row).toMatchObject({ attempts: 1, sentAt: null, lastError: "Not delivered to 1 of 1 recipient(s)" });

    await runBillingJobs(t.app.ctx); // too soon to retry
    expect(mailsTo(s.email, "renews on")).toHaveLength(0);
    await runBillingJobs(t.app.ctx, new Date(Date.now() + 11 * 60_000));
    expect(mailsTo(s.email, "renews on")).toHaveLength(1);
  });
});
