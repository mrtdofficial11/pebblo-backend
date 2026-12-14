import { index, integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { users } from "./users.ts";
import { workspaces } from "./workspaces.ts";

export const PROJECT_SOURCES = ["built", "github", "gitlab", "zip", "lovable", "bolt", "replit", "v0", "other"] as const;
export type StartedFrom = { kind: "screenshot" | "figma"; fileName: string; prompt?: string; image?: string; link?: string };

export const projects = pgTable(
  "projects",
  {
    id: text().primaryKey(),
    workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    name: text().notNull(),
    source: text({ enum: PROJECT_SOURCES }).notNull().default("built"),
    status: text({ enum: ["draft", "live", "needs_attention"] }).notNull().default("draft"),
    templateId: text(),
    platform: text({ enum: ["web", "pwa"] }).notNull().default("web"),
    startedFrom: jsonb().$type<StartedFrom>(),
    latestScore: integer(),
    liveUrl: text(),
    github: jsonb().$type<{ repo: string; sync: "synced" | "ahead" | "behind" }>(),
    supabase: jsonb().$type<{ projectRef: string; connected: boolean }>(),
    createdBy: text().references(() => users.id, { onDelete: "set null" }),
    /** Taken down by Pebblo (abuse, phishing, a legal request): the site stops being served and cannot be republished. */
    takenDownAt: timestamp({ withTimezone: true }),
    takenDownReason: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("projects_workspace_updated_idx").on(t.workspaceId, t.updatedAt)],
);

/** Prompts people typed on the New app page, for "recent prompts". */
export const prompts = pgTable(
  "prompts",
  {
    id: text().primaryKey(),
    userId: text().notNull().references(() => users.id, { onDelete: "cascade" }),
    text: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("prompts_user_idx").on(t.userId, t.createdAt)],
);

export const activity = pgTable(
  "activity",
  {
    id: text().primaryKey(),
    workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text({ enum: ["scan_finished", "fix_pr_opened", "published", "credits_low", "project_created", "imported"] }).notNull(),
    text: text().notNull(),
    projectId: text().references(() => projects.id, { onDelete: "set null" }),
    at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("activity_workspace_idx").on(t.workspaceId, t.at)],
);
