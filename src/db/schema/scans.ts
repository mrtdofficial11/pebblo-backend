import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { PROJECT_SOURCES, projects } from "./projects.ts";
import { users } from "./users.ts";
import { workspaces } from "./workspaces.ts";

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const CATEGORIES = ["secrets", "database", "login", "payments", "headers", "packages", "deploy", "performance", "seo", "store", "abuse"] as const;
export type Category = (typeof CATEGORIES)[number];

/** One Launch Check run over a project's code. */
export const scans = pgTable(
  "scans",
  {
    id: text().primaryKey(),
    workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: text().notNull().references(() => projects.id, { onDelete: "cascade" }),
    /** Copied at start so the history still reads well after a rename. */
    projectName: text().notNull(),
    source: text({ enum: PROJECT_SOURCES }).notNull(),
    status: text({ enum: ["running", "completed", "failed"] }).notNull().default("running"),
    trigger: text({ enum: ["manual", "scheduled"] }).notNull().default("manual"),
    score: integer(),
    counts: jsonb().$type<Record<Severity, number>>(),
    categoryScores: jsonb().$type<Record<Category, number>>(),
    /** Check groups finished so far (out of 8) and findings found so far, for the progress bar. */
    progressDone: integer().notNull().default(0),
    progressFound: integer().notNull().default(0),
    filesScanned: integer(),
    publicLink: boolean().notNull().default(false),
    error: text(),
    startedBy: text().references(() => users.id, { onDelete: "set null" }),
    startedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp({ withTimezone: true }),
    /** Updated every 30 seconds by the server running the check; a check that stops updating was cut off. */
    heartbeatAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("scans_workspace_idx").on(t.workspaceId, t.startedAt), index("scans_project_idx").on(t.projectId, t.startedAt)],
);

/**
 * One problem found by a scan. `fingerprint` identifies the same problem across scans
 * (rule + file + matched text), so fixes and ignores carry over to the next scan.
 */
export const findings = pgTable(
  "findings",
  {
    id: text().primaryKey(),
    scanId: text().notNull().references(() => scans.id, { onDelete: "cascade" }),
    workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    ruleKey: text().notNull(),
    fingerprint: text().notNull(),
    category: text({ enum: CATEGORIES }).notNull(),
    severity: text({ enum: SEVERITIES }).notNull(),
    title: text().notNull(),
    explanation: text().notNull(),
    why: text().notNull(),
    howToFix: text().notNull(),
    file: text(),
    line: integer(),
    snippet: text(),
    status: text({ enum: ["open", "fixed", "ignored"] }).notNull().default("open"),
    ignoreReason: text(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("findings_scan_idx").on(t.scanId), uniqueIndex("findings_scan_fingerprint_idx").on(t.scanId, t.fingerprint)],
);

/** Weekly automatic re-scan for one project (Pro and Agency). Runs at 9:00 in the owner's time zone. */
export const rescanSchedules = pgTable("rescan_schedules", {
  projectId: text()
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  enabled: boolean().notNull().default(false),
  /** 0 = Sunday … 6 = Saturday. */
  weekday: integer().notNull().default(1),
  alertOnDrop: boolean().notNull().default(true),
  nextRunAt: timestamp({ withTimezone: true }),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});
