import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { emailOutbox, memberships, users, type NotifyEvent } from "../../db/schema/index.ts";
import { signer } from "../../lib/crypto.ts";
import type { AppContext } from "../../plugins/context.ts";
import { DEFAULT_PREFS } from "../account/service.ts";
import { emails, type Rendered } from "./templates.ts";
import { loadInvoicePdf } from "../billing/invoice-pdf.ts";

const MAX_ATTEMPTS = 5;
const RETRY_AFTER_MS = 10 * 60_000;

type Row = typeof emailOutbox.$inferSelect;
type Recipient = { userId: string; email: string };

/** Scan alerts follow each member's notification settings; billing emails always go to the owners. */
const preference: Partial<Record<Row["kind"], NotifyEvent>> = { scan_drop: "rescan_drop", scan_report: "scan_finished" };

export const unsubscribeSigner = (ctx: AppContext) => signer(ctx.env.ENCRYPTION_KEY, "unsubscribe");

async function recipients(ctx: AppContext, row: Row): Promise<Recipient[]> {
  const event = preference[row.kind];
  const rows = await ctx.db
    .select({ userId: users.id, email: users.email, role: memberships.role, prefs: users.notificationPrefs })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.workspaceId, row.workspaceId), eq(memberships.status, "active")));
  return rows.filter((r) => (event ? (r.prefs ?? DEFAULT_PREFS)[event]?.email ?? DEFAULT_PREFS[event].email : r.role === "owner"));
}

function render(ctx: AppContext, row: Row, to: Recipient): { mail: Rendered; headers?: Record<string, string> } {
  const app = ctx.env.APP_ORIGIN[0];
  const p = row.payload;
  switch (p.kind) {
    case "receipt":
      return { mail: emails.receipt({ ...p, date: new Date(p.date), link: `${app}/app/billing` }) };
    case "renewal_soon":
      return { mail: emails.renewalSoon({ ...p, renewsAt: new Date(p.renewsAt), link: `${app}/app/billing`, gst: ctx.env.GST_PERCENT > 0 }) };
    case "renewal_due":
      return { mail: emails.renewalDue({ ...p, graceUntil: new Date(p.graceUntil), link: `${app}/app/billing`, gst: ctx.env.GST_PERCENT > 0 }) };
    case "autopay_failed":
      return { mail: emails.autopayFailed({ ...p, graceUntil: new Date(p.graceUntil), link: `${app}/app/billing` }) };
    case "plan_ended":
      return { mail: emails.planEnded({ ...p, link: `${app}/app/billing/checkout` }) };
    case "scan_drop":
    case "scan_report": {
      const link = `${app}/app/projects/${encodeURIComponent(p.projectId)}/check/${encodeURIComponent(p.scanId)}`;
      const settings = `${app}/app/settings?tab=notifications`;
      // One-click unsubscribe (RFC 8058): Gmail and others show an "Unsubscribe" button that POSTs here.
      const token = unsubscribeSigner(ctx).sign(`${to.userId}:${preference[p.kind]}`);
      const headers = {
        "List-Unsubscribe": `<${ctx.env.API_PUBLIC_URL}/api/v1/email/unsubscribe?token=${token}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      };
      return { mail: p.kind === "scan_drop" ? emails.scanDrop({ ...p, link, settings }) : emails.scanReport({ ...p, link, settings }), headers };
    }
  }
}

/**
 * Sends queued emails. Safe to run on several servers at once: each row is claimed before sending.
 * A failed row is retried after 10 minutes, up to 5 times.
 */
export async function dispatchNotices(ctx: AppContext, now = new Date()) {
  const stale = new Date(now.getTime() - RETRY_AFTER_MS);
  const claimable = and(isNull(emailOutbox.sentAt), lt(emailOutbox.attempts, MAX_ATTEMPTS), or(isNull(emailOutbox.claimedAt), lt(emailOutbox.claimedAt, stale)));
  const due = await ctx.db.select({ id: emailOutbox.id }).from(emailOutbox).where(claimable).orderBy(asc(emailOutbox.createdAt)).limit(50);
  let sent = 0;
  for (const { id } of due) {
    const [row] = await ctx.db
      .update(emailOutbox)
      .set({ claimedAt: now, attempts: sql`${emailOutbox.attempts} + 1` })
      .where(and(eq(emailOutbox.id, id), claimable))
      .returning();
    if (!row) continue;
    const to = await recipients(ctx, row);
    // Receipts carry the invoice PDF (the outbox key is the invoice id).
    const attachments = row.kind === "receipt" ? await invoiceAttachment(ctx, row) : undefined;
    const results = await Promise.all(
      to.map((r) => {
        const { mail, headers } = render(ctx, row, r);
        return ctx.mailer.send({ to: r.email, tag: row.kind, idempotencyKey: `${row.id}-${r.email}`, ...mail, ...(headers ? { headers } : {}), ...(attachments ? { attachments } : {}) });
      }),
    );
    const ok = results.every(Boolean);
    await ctx.db
      .update(emailOutbox)
      .set(ok ? { sentAt: new Date(), lastError: null } : { lastError: `Not delivered to ${results.filter((r) => !r).length} of ${to.length} recipient(s)` })
      .where(eq(emailOutbox.id, row.id));
    if (ok) sent++;
  }
  return sent;
}

/** Sends in the background, so a slow mail provider never holds up the caller. */
export function dispatchSoon(ctx: AppContext) {
  void dispatchNotices(ctx).catch((err) => ctx.log.error({ err }, "could not send queued emails"));
}

async function invoiceAttachment(ctx: AppContext, row: Row) {
  try {
    const { pdf, fileName } = await loadInvoicePdf(ctx.db, ctx.env, row.workspaceId, row.key);
    return [{ filename: fileName, content: pdf, contentType: "application/pdf" }];
  } catch (err) {
    // The receipt still goes out; the invoice can be downloaded from Billing.
    ctx.log.error({ err, invoiceId: row.key }, "could not attach the invoice PDF");
    return undefined;
  }
}
