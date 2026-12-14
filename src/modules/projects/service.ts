import { and, count, desc, eq } from "drizzle-orm";
import type { Db } from "../../db/client.ts";
import { activity, projects, prompts } from "../../db/schema/index.ts";
import { plans } from "../../config/plans.ts";
import { limitReached, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { getSubscription } from "../billing/service.ts";

export type ProjectRow = typeof projects.$inferSelect;

/** The `Project` shape the frontend expects. */
export function projectDto(p: ProjectRow) {
  return {
    id: p.id,
    workspaceId: p.workspaceId,
    name: p.name,
    source: p.source,
    status: p.status,
    platform: p.platform,
    updatedAt: p.updatedAt.toISOString(),
    ...(p.templateId ? { templateId: p.templateId } : {}),
    ...(p.startedFrom ? { startedFrom: p.startedFrom } : {}),
    ...(p.latestScore !== null ? { latestScore: p.latestScore } : {}),
    ...(p.liveUrl ? { liveUrl: p.liveUrl } : {}),
    ...(p.github ? { github: p.github } : {}),
    ...(p.supabase ? { supabase: p.supabase } : {}),
  };
}

const ADJ = ["Bright", "Swift", "Quiet", "Lucky", "Sunny", "Bold", "Clever", "Happy"];
const NOUN = ["Mango", "Lotus", "Comet", "Harbor", "Falcon", "Maple", "Pebble", "Orbit"];
const pick = (a: string[]) => a[Math.floor(Math.random() * a.length)]!;
const friendlyName = () => `${pick(ADJ)} ${pick(NOUN)}`;

export async function list(db: Db, workspaceId: string) {
  const rows = await db.select().from(projects).where(eq(projects.workspaceId, workspaceId)).orderBy(desc(projects.updatedAt));
  return rows.map(projectDto);
}

export async function get(db: Db, workspaceId: string, id: string) {
  const [p] = await db.select().from(projects).where(and(eq(projects.id, id), eq(projects.workspaceId, workspaceId))).limit(1);
  if (!p) throw notFound("Project");
  return p;
}

export async function assertRoom(db: Db, workspaceId: string) {
  const sub = await getSubscription(db, workspaceId);
  const [c] = await db.select({ n: count() }).from(projects).where(eq(projects.workspaceId, workspaceId));
  const max = plans[sub.plan].limits.projects;
  if ((c?.n ?? 0) >= max) throw limitReached(`Your ${plans[sub.plan].name} plan includes ${max} project${max > 1 ? "s" : ""}. Upgrade or delete one first.`);
}

export interface CreateInput {
  name?: string;
  templateId?: string;
  prompt?: string;
  platform?: "web" | "pwa";
  source?: ProjectRow["source"];
  startedFrom?: ProjectRow["startedFrom"];
}

export async function create(db: Db, workspaceId: string, userId: string, input: CreateInput) {
  await assertRoom(db, workspaceId);
  const name = input.name?.trim() || friendlyName();
  const [p] = await db
    .insert(projects)
    .values({
      id: newId("prj"),
      workspaceId,
      name,
      source: input.source ?? "built",
      platform: input.platform ?? "web",
      templateId: input.templateId ?? null,
      startedFrom: input.startedFrom ?? null,
      createdBy: userId,
    })
    .returning();
  if (input.prompt?.trim()) await db.insert(prompts).values({ id: newId("pmt"), userId, text: input.prompt.trim() });
  await db.insert(activity).values({ id: newId("act"), workspaceId, kind: input.source && input.source !== "built" ? "imported" : "project_created", text: `${name} was created`, projectId: p!.id });
  return projectDto(p!);
}

/** Fields people may change directly. Publishing and integrations will set status, liveUrl, github and supabase themselves. */
export interface UpdateInput {
  name?: string;
  status?: ProjectRow["status"];
  liveUrl?: string | null;
  github?: ProjectRow["github"];
  supabase?: ProjectRow["supabase"];
}

export async function update(db: Db, workspaceId: string, id: string, patch: UpdateInput) {
  await get(db, workspaceId, id);
  const [p] = await db.update(projects).set({ ...patch, updatedAt: new Date() }).where(eq(projects.id, id)).returning();
  return projectDto(p!);
}

export async function duplicate(db: Db, workspaceId: string, userId: string, id: string) {
  const src = await get(db, workspaceId, id);
  await assertRoom(db, workspaceId);
  const [p] = await db
    .insert(projects)
    .values({ id: newId("prj"), workspaceId, name: `${src.name} (copy)`.slice(0, 80), source: src.source, platform: src.platform, templateId: src.templateId, startedFrom: src.startedFrom, createdBy: userId })
    .returning();
  return projectDto(p!);
}

export async function remove(db: Db, workspaceId: string, id: string) {
  await get(db, workspaceId, id);
  await db.delete(projects).where(eq(projects.id, id));
}

export async function recentPrompts(db: Db, userId: string, limit = 8) {
  const rows = await db.select().from(prompts).where(eq(prompts.userId, userId)).orderBy(desc(prompts.createdAt)).limit(limit);
  return rows.map((r) => ({ id: r.id, text: r.text, at: r.createdAt.toISOString() }));
}

export async function recentActivity(db: Db, workspaceId: string, limit = 8) {
  const rows = await db.select().from(activity).where(eq(activity.workspaceId, workspaceId)).orderBy(desc(activity.at)).limit(limit);
  return rows.map((a) => ({ id: a.id, kind: a.kind, text: a.text, at: a.at.toISOString(), ...(a.projectId ? { projectId: a.projectId } : {}) }));
}
