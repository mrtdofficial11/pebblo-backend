import { sql } from "drizzle-orm";
import { index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { projects } from "./projects.ts";
import { users } from "./users.ts";
import { workspaces } from "./workspaces.ts";

const ts = () => timestamp({ withTimezone: true });

/** A project's public address: its subdomain, which deploy is live, and which address is the main one. */
export const sites = pgTable("sites", {
  projectId: text()
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  /** <subdomain>.<SITES_DOMAIN>. Kept while unpublished, so the name is still yours when you publish again. */
  subdomain: text().unique(),
  primary: text({ enum: ["subdomain", "custom"] }).notNull().default("subdomain"),
  /** Null when unpublished. */
  liveDeployId: text(),
  updatedAt: ts().notNull().defaultNow(),
});

/** One publish: the exact files that went live. Rolling back points the site at an older deploy. */
export const deploys = pgTable(
  "deploys",
  {
    id: text().primaryKey(),
    projectId: text().notNull().references(() => projects.id, { onDelete: "cascade" }),
    workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    /** Deploys made before multi-file sites kept their one page here; newer ones list files in deploy_files. */
    html: text(),
    sha256: text().notNull(),
    /** Total size of all files. */
    bytes: integer().notNull(),
    fileCount: integer().notNull().default(1),
    /** The builder version it came from. */
    versionId: text(),
    summary: text(),
    createdBy: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index("deploys_project_idx").on(t.projectId, t.createdAt)],
);

export type DnsCheck = { ownership: "ok" | "missing"; routing: "ok" | "missing" | "wrong"; found?: string; checkedAt: string };

/**
 * A custom domain on a project. Anyone can add a domain, but it only serves once the TXT record proves
 * ownership and the CNAME (or A record) points at us. A verified domain belongs to one project only.
 */
export const domains = pgTable(
  "domains",
  {
    id: text().primaryKey(),
    projectId: text()
      .notNull()
      .unique()
      .references(() => projects.id, { onDelete: "cascade" }),
    workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    /** Lower-case ASCII (punycode for international names). */
    domain: text().notNull(),
    token: text().notNull(),
    status: text({ enum: ["pending", "verified"] }).notNull().default("pending"),
    lastCheck: jsonb().$type<DnsCheck>(),
    verifiedAt: ts(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [uniqueIndex("domains_verified_key").on(t.domain).where(sql`status = 'verified'`)],
);

/**
 * File contents, stored once each in object storage under blobs/<sha256>. Deploys and uploads point at
 * them, so publishing the same image twice, or rolling back, stores nothing new. Unreferenced blobs
 * are deleted after a day.
 */
export const blobs = pgTable("blobs", {
  sha256: text().primaryKey(),
  bytes: integer().notNull(),
  createdAt: ts().notNull().defaultNow(),
});

/** Files people upload into a project (images, fonts...). `path` is inside public/, e.g. public/images/logo.png. */
export const projectAssets = pgTable(
  "project_assets",
  {
    id: text().primaryKey(),
    projectId: text().notNull().references(() => projects.id, { onDelete: "cascade" }),
    workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    path: text().notNull(),
    sha256: text().notNull().references(() => blobs.sha256),
    bytes: integer().notNull(),
    contentType: text().notNull(),
    createdBy: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [uniqueIndex("project_assets_path_key").on(t.projectId, t.path)],
);

/** The files of one deploy, by the path they are served at ("/index.html", "/images/logo.png"). */
export const deployFiles = pgTable(
  "deploy_files",
  {
    deployId: text().notNull().references(() => deploys.id, { onDelete: "cascade" }),
    path: text().notNull(),
    sha256: text().notNull().references(() => blobs.sha256),
    bytes: integer().notNull(),
    contentType: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.deployId, t.path] }), index("deploy_files_sha_idx").on(t.sha256)],
);

/**
 * Size of a stored image, once it has been looked at. `width` is null when the image could not be read
 * (or is animated), so it is not tried again.
 */
export const imageInfo = pgTable("image_info", {
  sha256: text()
    .primaryKey()
    .references(() => blobs.sha256, { onDelete: "cascade" }),
  width: integer(),
  height: integer(),
  processedAt: ts().notNull().defaultNow(),
});

/**
 * WebP versions of a stored image: smaller widths, and the full size when that is smaller than the original.
 * Keyed by the original's content, so every upload and deploy of the same image shares them.
 */
export const imageVariants = pgTable(
  "image_variants",
  {
    sourceSha256: text()
      .notNull()
      .references(() => blobs.sha256, { onDelete: "cascade" }),
    width: integer().notNull(),
    sha256: text()
      .notNull()
      .references(() => blobs.sha256),
    bytes: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.sourceSha256, t.width] }), index("image_variants_sha_idx").on(t.sha256)],
);
