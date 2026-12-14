import { and, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { helpFeedback, subscriptions, supportAttachments, supportTickets } from "../../db/schema/index.ts";
import type { AppContext, UserRow } from "../../plugins/context.ts";
import { newId } from "../../lib/ids.ts";
import { badRequest, notFound } from "../../lib/errors.ts";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_TICKET_BYTES = 20 * 1024 * 1024;
const MAX_ATTEMPTS = 5;
const KINDS: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  txt: "text/plain",
  log: "text/plain",
  csv: "text/csv",
  json: "application/json",
  zip: "application/zip",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
};

/** Screenshots, PDFs, logs, zips and short screen recordings, up to 10 MB each. */
export async function uploadAttachment(ctx: AppContext, userId: string, rawName: string, body: Buffer) {
  const name = rawName.replace(/[\\/\u0000-\u001f]/g, "_").trim().slice(0, 120) || "file";
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const contentType = KINDS[ext];
  if (!contentType) throw badRequest(`Attach images, PDFs, text, logs, zips or short videos (.${Object.keys(KINDS).join(", .")}).`);
  if (!body.length) throw badRequest("That file is empty.");
  if (body.length > MAX_ATTACHMENT_BYTES) throw badRequest("Files can be up to 10 MB.");
  const [waiting] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(supportAttachments)
    .where(and(eq(supportAttachments.userId, userId), isNull(supportAttachments.ticketId)));
  if ((waiting?.n ?? 0) >= 10) throw badRequest("Send your message first, or remove some files.");
  const id = newId("att");
  const key = `support/${id}`;
  await ctx.storage.put(key, body, contentType);
  await ctx.db.insert(supportAttachments).values({ id, userId, name, contentType, bytes: body.length, key });
  return { id, name, bytes: body.length };
}

export const reference = () => `SR-${newId("x", 6).slice(2).toUpperCase()}`;

export async function createTicket(
  ctx: AppContext,
  who: { user: UserRow; workspaceId: string },
  input: { subject: string; message: string; attachmentIds: string[]; page?: string },
) {
  const ids = [...new Set(input.attachmentIds)];
  const files = ids.length
    ? await ctx.db.select().from(supportAttachments).where(and(inArray(supportAttachments.id, ids), eq(supportAttachments.userId, who.user.id), isNull(supportAttachments.ticketId)))
    : [];
  if (files.length !== ids.length) throw notFound("An attached file");
  if (files.reduce((n, f) => n + f.bytes, 0) > MAX_TICKET_BYTES) throw badRequest("Attachments can add up to 20 MB. Remove a file or two.");

  const id = newId("tkt");
  const ref = reference();
  await ctx.db.transaction(async (tx) => {
    await tx.insert(supportTickets).values({
      id,
      reference: ref,
      userId: who.user.id,
      workspaceId: who.workspaceId,
      email: who.user.email,
      name: who.user.name,
      subject: input.subject,
      message: input.page ? `${input.message}\n\n(Sent from ${input.page})` : input.message,
    });
    if (ids.length) await tx.update(supportAttachments).set({ ticketId: id }).where(inArray(supportAttachments.id, ids));
  });
  await deliverTicket(ctx, id);
  // Let the customer know it arrived, with the reference to quote.
  await ctx.mailer.send({
    to: who.user.email,
    subject: `We got your message: ${input.subject.slice(0, 80)} [${ref}]`,
    text: `Hi ${who.user.name},\n\nThanks for writing to Pebblo support. We have your message and will reply to this email address.\n\nYour reference: ${ref}\nSubject: ${input.subject}\n\nTo add anything, reply to this email.\n\nPebblo`,
    tag: "support_receipt",
    idempotencyKey: `support-receipt-${id}`,
    ...(supportAddress(ctx) ? { replyTo: supportAddress(ctx) } : {}),
  });
  return { ticketId: ref };
}

const supportAddress = (ctx: AppContext) => ctx.env.SUPPORT_EMAIL ?? ctx.env.MAIL_REPLY_TO?.replace(/^.*<([^>]+)>.*$/, "$1");

/** Emails one ticket to the support inbox; reply-to is the customer, so answering is just "Reply". */
export async function deliverTicket(ctx: AppContext, id: string) {
  const [t] = await ctx.db.select().from(supportTickets).where(eq(supportTickets.id, id)).limit(1);
  if (!t || t.sentAt) return true;
  const to = supportAddress(ctx);
  if (!to) {
    ctx.log.warn({ ticket: t.reference }, "Support message saved but not emailed: set SUPPORT_EMAIL");
    await ctx.db.update(supportTickets).set({ lastError: "SUPPORT_EMAIL is not set" }).where(eq(supportTickets.id, id));
    return false;
  }
  const files = await ctx.db.select().from(supportAttachments).where(eq(supportAttachments.ticketId, id));
  const attachments = [];
  for (const f of files) {
    const content = await ctx.storage.get(f.key);
    if (content) attachments.push({ filename: f.name, content, contentType: f.contentType });
  }
  const [sub] = t.workspaceId ? await ctx.db.select({ plan: subscriptions.plan }).from(subscriptions).where(eq(subscriptions.workspaceId, t.workspaceId)).limit(1) : [];
  const ok = await ctx.mailer.send({
    to,
    subject: `[${t.reference}] ${t.subject}`,
    text: [
      `From: ${t.name} <${t.email}>`,
      t.userId || t.workspaceId ? `Workspace: ${t.workspaceId ?? "(deleted)"} · plan: ${sub?.plan ?? "unknown"}` : "No account: sent from the website's contact form",
      `Sent: ${t.createdAt.toISOString()}`,
      files.length ? `Attachments: ${files.map((f) => f.name).join(", ")}${attachments.length < files.length ? " (some could not be read)" : ""}` : "",
      "",
      t.message,
      "",
      "Reply to this email to answer the customer.",
    ]
      .filter((l, i) => l || i > 3)
      .join("\n"),
    replyTo: t.email,
    tag: "support_ticket",
    idempotencyKey: `support-${t.id}`,
    attachments,
  });
  await ctx.db
    .update(supportTickets)
    .set(ok ? { sentAt: new Date(), lastError: null } : { attempts: sql`${supportTickets.attempts} + 1`, lastError: "The mail provider did not accept it" })
    .where(eq(supportTickets.id, id));
  return ok;
}

/** Background job: retries messages that did not go out, and removes files uploaded but never sent. */
export async function supportJobs(ctx: AppContext, now = new Date()) {
  const due = await ctx.db
    .select({ id: supportTickets.id })
    .from(supportTickets)
    .where(and(isNull(supportTickets.sentAt), lt(supportTickets.attempts, MAX_ATTEMPTS), gte(supportTickets.createdAt, new Date(now.getTime() - 7 * 86_400_000))))
    .limit(50);
  for (const t of due) await deliverTicket(ctx, t.id);

  const stale = await ctx.db
    .select()
    .from(supportAttachments)
    .where(and(isNull(supportAttachments.ticketId), lt(supportAttachments.createdAt, new Date(now.getTime() - 86_400_000))))
    .limit(200);
  for (const f of stale) {
    await ctx.storage.delete(f.key).catch(() => undefined);
    await ctx.db.delete(supportAttachments).where(eq(supportAttachments.id, f.id));
  }
}

export async function removeAttachment(ctx: AppContext, userId: string, id: string) {
  const [f] = await ctx.db.select().from(supportAttachments).where(and(eq(supportAttachments.id, id), eq(supportAttachments.userId, userId), isNull(supportAttachments.ticketId))).limit(1);
  if (!f) throw notFound("That file");
  await ctx.storage.delete(f.key).catch(() => undefined);
  await ctx.db.delete(supportAttachments).where(eq(supportAttachments.id, id));
}

export async function articleFeedback(ctx: AppContext, userId: string, articleId: string, helpful: boolean) {
  await ctx.db
    .insert(helpFeedback)
    .values({ articleId, userId, helpful })
    .onConflictDoUpdate({ target: [helpFeedback.articleId, helpFeedback.userId], set: { helpful, updatedAt: new Date() } });
}
