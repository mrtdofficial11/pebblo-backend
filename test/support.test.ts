import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { helpFeedback, supportAttachments, supportTickets } from "../src/db/schema/index.ts";
import { supportJobs } from "../src/modules/support/service.ts";
import { checkAndAlert } from "../src/ops/alerts.ts";
import { API_PREFIX } from "../src/app.ts";
import type { Mailer } from "../src/lib/mailer.ts";
import { ORIGIN, setup, signUp } from "./helpers.ts";

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => {
  t = await setup({ env: { SUPPORT_EMAIL: "support@example.com" } });
});
afterAll(() => t.close());

type Session = Awaited<ReturnType<typeof signUp>>;
const upload = (s: Session, name: string, body: Buffer) =>
  t.app.inject({
    method: "PUT",
    url: `${API_PREFIX}/support/attachments?name=${encodeURIComponent(name)}`,
    headers: { "content-type": "application/octet-stream", origin: ORIGIN, cookie: s.c.cookie() },
    payload: body,
  });

describe("support messages", () => {
  it("emails the support inbox with attachments and reply-to the customer, and confirms to the customer", async () => {
    const s = await signUp(t.app, "Meera Shah");
    const shot = await upload(s, "screen shot.png", Buffer.from("fake png bytes"));
    expect(shot.statusCode).toBe(201);
    const res = await s.c.post("/support/tickets", { subject: "Publish fails", message: "The publish button spins forever on my app.", attachmentIds: [shot.json().id], page: "/app/help" });
    expect(res.status).toBe(201);
    expect(res.body.ticketId).toMatch(/^SR-[0-9A-Z]{6}$/);

    const inbox = t.mailer.last("support@example.com")!;
    expect(inbox.subject).toBe(`[${res.body.ticketId}] Publish fails`);
    expect(inbox.replyTo).toBe(s.email);
    expect(inbox.text).toContain("The publish button spins forever on my app.");
    expect(inbox.text).toContain("Meera Shah");
    expect(inbox.attachments).toEqual([{ filename: "screen shot.png", content: Buffer.from("fake png bytes"), contentType: "image/png" }]);
    const receipt = t.mailer.last(s.email)!;
    expect(receipt.subject).toContain(res.body.ticketId);
    expect(receipt.replyTo).toBe("support@example.com");

    const [row] = await t.db.select().from(supportTickets).where(eq(supportTickets.reference, res.body.ticketId));
    expect(row!.sentAt).toBeTruthy();
    // A file can only go with one message.
    expect((await s.c.post("/support/tickets", { subject: "Again", message: "Sending the same file twice.", attachmentIds: [shot.json().id] })).status).toBe(404);
  });

  it("checks files, other people's files and the form", async () => {
    const s = await signUp(t.app);
    const other = await signUp(t.app);
    expect((await upload(s, "virus.exe", Buffer.from("MZ"))).statusCode).toBe(400);
    expect((await upload(s, "big.pdf", Buffer.alloc(10 * 1024 * 1024 + 1))).statusCode).toBeGreaterThanOrEqual(400);
    expect((await upload(s, "../../etc/passwd.txt", Buffer.from("x"))).json().name).toBe(".._.._etc_passwd.txt");
    const mine = (await upload(s, "log.txt", Buffer.from("error at line 3"))).json();
    expect((await other.c.post("/support/tickets", { subject: "Hi there", message: "Using someone else's file.", attachmentIds: [mine.id] })).status).toBe(404);
    expect((await other.c.del(`/support/attachments/${mine.id}`)).status).toBe(404);
    expect((await s.c.del(`/support/attachments/${mine.id}`)).status).toBe(204);
    expect((await s.c.post("/support/tickets", { subject: "x", message: "short" })).status).toBe(400);
    expect((await t.app.inject({ method: "POST", url: `${API_PREFIX}/support/tickets`, headers: { origin: ORIGIN }, payload: { subject: "Hello", message: "Not signed in at all." } })).statusCode).toBe(401);
  });

  it("keeps a message the mail provider refused, retries it, and alerts if it never goes", async () => {
    const s = await signUp(t.app);
    const real = t.app.ctx.mailer;
    let down = true;
    (t.app.ctx as { mailer: Mailer }).mailer = { send: async (m) => (down && m.to === "support@example.com" ? false : real.send(m)) };
    try {
      const res = await s.c.post("/support/tickets", { subject: "Billing question", message: "Was I charged twice this month?" });
      expect(res.status).toBe(201); // the customer is not shown an error
      let [row] = await t.db.select().from(supportTickets).where(eq(supportTickets.reference, res.body.ticketId));
      expect(row).toMatchObject({ sentAt: null, attempts: 1 });

      const later = new Date(Date.now() + 40 * 60_000);
      expect((await checkAndAlert(t.app.ctx, later)).opened).toContain("support_undelivered");
      down = false;
      await supportJobs(t.app.ctx);
      [row] = await t.db.select().from(supportTickets).where(eq(supportTickets.reference, res.body.ticketId));
      expect(row!.sentAt).toBeTruthy();
      expect((await checkAndAlert(t.app.ctx, later)).resolved).toContain("support_undelivered");
    } finally {
      (t.app.ctx as { mailer: Mailer }).mailer = real;
    }
  });

  it("removes files uploaded but never sent after a day", async () => {
    const s = await signUp(t.app);
    const f = (await upload(s, "draft.png", Buffer.from("png"))).json();
    await supportJobs(t.app.ctx, new Date(Date.now() + 2 * 86_400_000));
    expect(await t.db.select().from(supportAttachments).where(eq(supportAttachments.id, f.id))).toHaveLength(0);
    expect(await t.app.ctx.storage.get(`support/${f.id}`)).toBeNull();
  });
});

describe("help article feedback", () => {
  it("keeps one answer per person, the latest", async () => {
    const s = await signUp(t.app);
    expect((await s.c.post("/help/articles/publish-your-app/feedback", { helpful: false })).status).toBe(204);
    expect((await s.c.post("/help/articles/publish-your-app/feedback", { helpful: true })).status).toBe(204);
    const rows = await t.db.select().from(helpFeedback).where(eq(helpFeedback.userId, s.user.id));
    expect(rows).toEqual([expect.objectContaining({ articleId: "publish-your-app", helpful: true })]);
    expect((await s.c.post("/help/articles/bad id!/feedback", { helpful: true })).status).toBe(400);
  });
});
