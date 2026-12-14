import { index, integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { projects } from "./projects.ts";
import { users } from "./users.ts";
import { workspaces } from "./workspaces.ts";

/**
 * The builder workspace for one project: chat, files, preview and version history, saved as one
 * document in the shape the frontend uses (`BuilderState`). `revision` goes up on every save.
 * Split into tables when collaboration or file storage needs it.
 */
export const builderStates = pgTable("builder_states", {
  projectId: text()
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  state: jsonb().$type<Record<string, unknown>>().notNull(),
  revision: integer().notNull().default(1),
  updatedBy: text().references(() => users.id, { onDelete: "set null" }),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/** One AI reply: who asked, what it cost in credits and tokens, and how it ended. */
export const aiRuns = pgTable(
  "ai_runs",
  {
    id: text().primaryKey(),
    workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: text().references(() => projects.id, { onDelete: "set null" }),
    userId: text().references(() => users.id, { onDelete: "set null" }),
    mode: text({ enum: ["plan", "build"] }).notNull(),
    status: text({ enum: ["running", "done", "stopped", "failed"] }).notNull().default("running"),
    credits: integer().notNull(),
    model: text(),
    inputTokens: integer(),
    outputTokens: integer(),
    error: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp({ withTimezone: true }),
  },
  (t) => [index("ai_runs_workspace_idx").on(t.workspaceId, t.createdAt)],
);
