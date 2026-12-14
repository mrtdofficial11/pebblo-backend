import { boolean, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Leases for background jobs, so that with several servers each job runs on one of them at a time.
 * A server takes a lease when it is free or has expired; a crashed holder's lease simply runs out.
 */
export const jobLeases = pgTable("job_leases", {
  name: text().primaryKey(),
  holder: text().notNull(),
  until: timestamp({ withTimezone: true }).notNull(),
  /** Job health, shared by every server: for metrics and alerts. */
  lastSuccessAt: timestamp({ withTimezone: true }),
  lastFailureAt: timestamp({ withTimezone: true }),
  /** Failed runs in a row (0 after a success). */
  failures: integer().notNull().default(0),
  lastError: text(),
});

/** Database backups this server made. Restoring does not need this table: backups are listed from storage. */
export const dbBackups = pgTable("db_backups", {
  id: text().primaryKey(),
  /** Storage key, e.g. backups/db/2026-12-09T16-40-00Z.dump.enc */
  key: text().notNull(),
  status: text({ enum: ["running", "ok", "failed", "pruned"] }).notNull().default("running"),
  bytes: integer(),
  error: text(),
  startedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp({ withTimezone: true }),
});

/** Built-in alerts (src/ops/alerts.ts): whether each is firing, and when people were last told. */
export const alertState = pgTable("alert_state", {
  key: text().primaryKey(),
  firing: boolean().notNull().default(false),
  summary: text().notNull().default(""),
  since: timestamp({ withTimezone: true }).notNull().defaultNow(),
  notifiedAt: timestamp({ withTimezone: true }),
});
