import { boolean, index, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { projects } from "./projects.ts";
import { users } from "./users.ts";
import { workspaces } from "./workspaces.ts";

/** A workspace's connection to GitHub. The token is encrypted (lib/crypto.ts). */
export const connections = pgTable(
  "connections",
  {
    id: text().primaryKey(),
    workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    provider: text({ enum: ["github"] }).notNull(),
    accountLogin: text().notNull(),
    accountId: text().notNull(),
    scopes: jsonb().$type<string[]>().notNull().default([]),
    tokenEnc: text().notNull(),
    connectedBy: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp({ withTimezone: true }),
  },
  (t) => [uniqueIndex("connections_workspace_provider_idx").on(t.workspaceId, t.provider)],
);

/** One-time OAuth state values (stored hashed), so the callback knows who started it. */
export const oauthStates = pgTable("oauth_states", {
  stateHash: text().primaryKey(),
  workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  userId: text().notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text({ enum: ["github"] }).notNull(),
  returnTo: text().notNull(),
  expiresAt: timestamp({ withTimezone: true }).notNull(),
});

/** Where an imported project's code came from, so re-scans can pull the latest and fixes can open pull requests. */
export const repoLinks = pgTable("repo_links", {
  projectId: text().primaryKey().references(() => projects.id, { onDelete: "cascade" }),
  provider: text({ enum: ["github", "gitlab"] }).notNull(),
  repo: text().notNull(),
  defaultBranch: text().notNull(),
  commitSha: text(),
  private: boolean().notNull().default(false),
  importedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/** People waiting for an import source that is not supported yet. */
export const waitlist = pgTable(
  "waitlist",
  {
    id: text().primaryKey(),
    source: text().notNull(),
    email: text().notNull(),
    userId: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("waitlist_source_idx").on(t.source)],
);
