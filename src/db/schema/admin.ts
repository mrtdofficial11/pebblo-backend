import { index, integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { users } from "./users.ts";

/** Every change made from the admin console: who, what, to which record, and from where. Never edited or deleted. */
export const adminAudit = pgTable(
  "admin_audit",
  {
    id: text().primaryKey(),
    actorId: text().references(() => users.id, { onDelete: "set null" }),
    /** Kept as text so the record stays readable if the admin account is later removed. */
    actorEmail: text().notNull(),
    action: text().notNull(),
    targetType: text({ enum: ["user", "workspace", "site", "email", "invoice", "incident", "announcement", "project"] }).notNull(),
    targetId: text().notNull(),
    detail: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    ip: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("admin_audit_created_idx").on(t.createdAt), index("admin_audit_target_idx").on(t.targetType, t.targetId)],
);

export const ANNOUNCEMENT_AUDIENCES = ["all", "paying", "free", "teams"] as const;
export type AnnouncementAudience = (typeof ANNOUNCEMENT_AUDIENCES)[number];

/**
 * Emails sent to many customers from the admin console. "news" goes only to people who turned on product news
 * (off by default); "service" is for things every customer must know (an outage, a policy change) and goes to all.
 */
export const announcements = pgTable("announcements", {
  id: text().primaryKey(),
  kind: text({ enum: ["news", "service"] }).notNull(),
  audience: text({ enum: ANNOUNCEMENT_AUDIENCES }).notNull(),
  subject: text().notNull(),
  body: text().notNull(),
  buttonLabel: text(),
  buttonUrl: text(),
  createdBy: text().references(() => users.id, { onDelete: "set null" }),
  createdByEmail: text().notNull(),
  recipients: integer().notNull().default(0),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/** One row per person an announcement goes to. The announcements job sends them in batches and retries failures. */
export const announcementDeliveries = pgTable(
  "announcement_deliveries",
  {
    announcementId: text()
      .notNull()
      .references(() => announcements.id, { onDelete: "cascade" }),
    userId: text().references(() => users.id, { onDelete: "set null" }),
    email: text().notNull(),
    name: text().notNull(),
    attempts: integer().notNull().default(0),
    sentAt: timestamp({ withTimezone: true }),
    lastError: text(),
  },
  (t) => [primaryKey({ columns: [t.announcementId, t.email] }), index("announcement_deliveries_pending_idx").on(t.sentAt)],
);
