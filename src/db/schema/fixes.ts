import { index, integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { findings, scans } from "./scans.ts";
import { projects } from "./projects.ts";
import { users } from "./users.ts";
import { workspaces } from "./workspaces.ts";

export type FixFile = { path: string; before: string; after: string };

/**
 * An AI-written fix for one finding. It holds the full before and after of each changed file, so
 * applying it can refuse when the code has changed since, and the diff can be shown again later.
 */
export const fixes = pgTable(
  "fixes",
  {
    id: text().primaryKey(),
    workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: text().notNull().references(() => projects.id, { onDelete: "cascade" }),
    scanId: text().notNull().references(() => scans.id, { onDelete: "cascade" }),
    findingId: text().notNull().references(() => findings.id, { onDelete: "cascade" }),
    status: text({ enum: ["generating", "ready", "applied", "pr_opened", "failed"] }).notNull().default("generating"),
    explanation: text(),
    risk: text({ enum: ["low", "medium", "high"] }),
    riskReason: text(),
    files: jsonb().$type<FixFile[]>(),
    diff: text(),
    model: text(),
    inputTokens: integer(),
    outputTokens: integer(),
    error: text(),
    /** The builder version the fix was applied as. */
    versionId: text(),
    /** The pull request the fix was opened as, for imported GitHub projects. */
    prNumber: integer(),
    prUrl: text(),
    createdBy: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    appliedAt: timestamp({ withTimezone: true }),
  },
  (t) => [index("fixes_finding_idx").on(t.findingId), index("fixes_workspace_idx").on(t.workspaceId, t.createdAt)],
);
