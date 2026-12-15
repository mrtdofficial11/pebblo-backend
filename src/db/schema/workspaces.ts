import { index, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { users } from "./users.ts";

export type Role = "owner" | "admin" | "editor" | "viewer";

export const workspaces = pgTable("workspaces", {
  id: text().primaryKey(),
  name: text().notNull(),
  /** Set by an admin to stop AI use (builder and AI fixes) here, e.g. for abuse or runaway costs. */
  aiPausedAt: timestamp({ withTimezone: true }),
  aiPausedReason: text(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/**
 * Members and pending invites. An invite has an email and no user yet;
 * accepting it (signing up with that email) fills userId and sets status to active.
 */
export const memberships = pgTable(
  "memberships",
  {
    id: text().primaryKey(),
    workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text().references(() => users.id, { onDelete: "cascade" }),
    email: text().notNull(),
    role: text({ enum: ["owner", "admin", "editor", "viewer"] }).notNull(),
    status: text({ enum: ["active", "invited"] }).notNull(),
    invitedBy: text().references(() => users.id, { onDelete: "set null" }),
    invitedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("memberships_workspace_email_key").on(t.workspaceId, t.email),
    index("memberships_user_idx").on(t.userId),
  ],
);

/**
 * The bell in the app. One row per person per event, so each person reads their own. `key` makes an
 * event land once even if the code that raises it runs twice.
 */
export const notifications = pgTable(
  "notifications",
  {
    id: text().primaryKey(),
    userId: text().notNull().references(() => users.id, { onDelete: "cascade" }),
    workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text({ enum: ["scan_finished", "rescan_drop", "fix_pr", "credits_low", "published", "billing", "team"] }).notNull(),
    key: text().notNull(),
    text: text().notNull(),
    /** A path in the app, e.g. /app/projects/prj_1/check/scan_1. */
    href: text().notNull(),
    readAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("notifications_user_key").on(t.userId, t.key), index("notifications_user_ws_idx").on(t.userId, t.workspaceId, t.createdAt)],
);
