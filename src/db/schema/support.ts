import { boolean, index, integer, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { users } from "./users.ts";
import { workspaces } from "./workspaces.ts";

/** Messages sent from the Help page. Each is emailed to SUPPORT_EMAIL (retried until it goes). */
export const supportTickets = pgTable(
  "support_tickets",
  {
    id: text().primaryKey(),
    /** Short reference shown to the customer and in the email subject, e.g. "SR-4K2X9P". */
    reference: text().notNull().unique(),
    userId: text().references(() => users.id, { onDelete: "set null" }),
    workspaceId: text().references(() => workspaces.id, { onDelete: "set null" }),
    /** Kept so a ticket still says who sent it after the account is deleted. */
    email: text().notNull(),
    name: text().notNull(),
    subject: text().notNull(),
    message: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp({ withTimezone: true }),
    attempts: integer().notNull().default(0),
    lastError: text(),
  },
  (t) => [index().on(t.sentAt, t.createdAt)],
);

/** Files added to a support message. Uploaded first (ticketId null), then attached when the message is sent. */
export const supportAttachments = pgTable("support_attachments", {
  id: text().primaryKey(),
  ticketId: text().references(() => supportTickets.id, { onDelete: "cascade" }),
  userId: text()
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text().notNull(),
  contentType: text().notNull(),
  bytes: integer().notNull(),
  /** Storage key. */
  key: text().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/** "Was this helpful?" on help articles: one answer per person per article (the latest counts). */
export const helpFeedback = pgTable(
  "help_feedback",
  {
    articleId: text().notNull(),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    helpful: boolean().notNull(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.articleId, t.userId] })],
);

