import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { workspaces } from "./workspaces.ts";

const ts = () => timestamp({ withTimezone: true });

export type Notice =
  | { kind: "receipt"; item: string; number: string; date: string; amount: number; tax: number; currency: "INR" | "USD"; provider: string }
  /** method: the saved card or mandate that will be charged; absent when the renewal is paid by hand. */
  | { kind: "renewal_soon"; plan: string; renewsAt: string; amount: number; currency: "INR" | "USD"; method?: string; total?: number }
  /** An automatic renewal charge failed; it is tried again daily until graceUntil. */
  | { kind: "autopay_failed"; plan: string; reason: string; method: string; total: number; currency: "INR" | "USD"; graceUntil: string }
  | { kind: "renewal_due"; plan: string; graceUntil: string; amount: number; currency: "INR" | "USD" }
  | { kind: "plan_ended"; plan: string; reason: "unpaid" | "cancelled" | "pause_ended" }
  /** A weekly re-scan scored lower than the check before it. */
  | { kind: "scan_drop"; projectId: string; projectName: string; scanId: string; before: number; after: number; newIssues: { title: string; severity: string }[]; moreIssues: number }
  /** A weekly re-scan finished without a drop. */
  | { kind: "scan_report"; projectId: string; projectName: string; scanId: string; score: number; previous: number | null; critical: number; high: number };

/**
 * Emails waiting to be sent: billing emails go to the workspace's owners, scan alerts to members who
 * turned them on. Rows are written in the same transaction as
 * the change they describe, and (workspace, kind, key) is unique, so each email is queued exactly once.
 */
export const emailOutbox = pgTable(
  "email_outbox",
  {
    id: text().primaryKey(),
    workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text({ enum: ["receipt", "renewal_soon", "renewal_due", "autopay_failed", "plan_ended", "scan_drop", "scan_report"] }).notNull(),
    /** What makes it unique: an invoice id, a renewal date. */
    key: text().notNull(),
    payload: jsonb().$type<Notice>().notNull(),
    attempts: integer().notNull().default(0),
    /** Set while a server is sending it, and after a failure (the next try waits 10 minutes). */
    claimedAt: ts(),
    sentAt: ts(),
    lastError: text(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [uniqueIndex("email_outbox_once_key").on(t.workspaceId, t.kind, t.key), index("email_outbox_pending_idx").on(t.sentAt, t.createdAt)],
);
