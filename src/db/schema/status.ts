import { index, integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { users } from "./users.ts";

export const STATUS_COMPONENTS = ["app", "builder", "checks", "sites", "email", "billing"] as const;
export type StatusComponent = (typeof STATUS_COMPONENTS)[number];

/**
 * Minutes each part of the service spent up, degraded or down, one row per part per day (UTC).
 * Written once a minute by the alerts job; minutes nobody recorded (the whole service was down) count as down.
 */
export const statusDays = pgTable(
  "status_days",
  {
    component: text({ enum: STATUS_COMPONENTS }).notNull(),
    /** YYYY-MM-DD (UTC). */
    day: text().notNull(),
    up: integer().notNull().default(0),
    degraded: integer().notNull().default(0),
    down: integer().notNull().default(0),
    firstAt: timestamp({ withTimezone: true }).notNull(),
    lastAt: timestamp({ withTimezone: true }).notNull(),
    /** The state at lastAt. */
    latest: text({ enum: ["up", "degraded", "down"] }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.component, t.day] })],
);

/** Incidents posted by staff (STAFF_EMAILS) on the public status page. */
export const statusIncidents = pgTable(
  "status_incidents",
  {
    id: text().primaryKey(),
    title: text().notNull(),
    impact: text({ enum: ["minor", "major", "critical"] }).notNull(),
    status: text({ enum: ["investigating", "identified", "monitoring", "resolved"] }).notNull(),
    components: jsonb().$type<StatusComponent[]>().notNull().default([]),
    createdBy: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp({ withTimezone: true }),
  },
  (t) => [index().on(t.createdAt)],
);

export const statusUpdates = pgTable(
  "status_updates",
  {
    id: text().primaryKey(),
    incidentId: text()
      .notNull()
      .references(() => statusIncidents.id, { onDelete: "cascade" }),
    status: text({ enum: ["investigating", "identified", "monitoring", "resolved"] }).notNull(),
    body: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.incidentId, t.createdAt)],
);
