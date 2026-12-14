import { and, eq, ne, sum, count } from "drizzle-orm";
import { imageInfo, projectAssets } from "../../db/schema/index.ts";
import { badRequest, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { AppContext } from "../../plugins/context.ts";
import * as projectsService from "../projects/service.ts";
import { processImage } from "./images.ts";
import { contentMatches, contentTypeOf, MAX_FILE_BYTES, MAX_PROJECT_ASSET_BYTES, MAX_PROJECT_ASSETS, publicPathProblem, readBlob, sitePathOf, storeBlob } from "./files.ts";

type AssetRow = typeof projectAssets.$inferSelect;

type Size = { width: number | null; height: number | null } | null;
const dto = (a: AssetRow, size?: Size) => ({
  path: a.path,
  sitePath: sitePathOf(a.path),
  bytes: a.bytes,
  contentType: a.contentType,
  createdAt: a.createdAt.toISOString(),
  ...(size?.width && size.height ? { width: size.width, height: size.height } : {}),
});

export async function listAssets(ctx: AppContext, workspaceId: string, projectId: string) {
  const p = await projectsService.get(ctx.db, workspaceId, projectId);
  const rows = await ctx.db
    .select({ a: projectAssets, width: imageInfo.width, height: imageInfo.height })
    .from(projectAssets)
    .leftJoin(imageInfo, eq(imageInfo.sha256, projectAssets.sha256))
    .where(eq(projectAssets.projectId, p.id))
    .orderBy(projectAssets.path);
  return rows.map((r) => dto(r.a, r));
}

export async function uploadAsset(ctx: AppContext, workspaceId: string, userId: string, projectId: string, path: string, body: Buffer) {
  const p = await projectsService.get(ctx.db, workspaceId, projectId);
  const problem = publicPathProblem(path);
  if (problem) throw badRequest(problem);
  if (!body.length) throw badRequest("The file is empty.");
  if (body.length > MAX_FILE_BYTES) throw badRequest("Files can be up to 10 MB. Compress big images first (for example with squoosh.app).");
  if (!contentMatches(path, body)) throw badRequest(`This file is not a real .${path.split(".").pop()} file. Check the file, or rename it to match what it is.`);

  const [others] = await ctx.db
    .select({ n: count(), bytes: sum(projectAssets.bytes) })
    .from(projectAssets)
    .where(and(eq(projectAssets.projectId, p.id), ne(projectAssets.path, path)));
  if ((others?.n ?? 0) >= MAX_PROJECT_ASSETS) throw badRequest(`A project can have up to ${MAX_PROJECT_ASSETS} uploaded files.`);
  if (Number(others?.bytes ?? 0) + body.length > MAX_PROJECT_ASSET_BYTES) throw badRequest("Uploaded files in a project can add up to 100 MB. Delete some first.");

  const contentType = contentTypeOf(path)!;
  const blob = await storeBlob(ctx, body, contentType);
  // Size and WebP versions, once per distinct image (a re-upload of the same file is instant).
  const size = await processImage(ctx, blob.sha, body, contentType);
  const values = { sha256: blob.sha, bytes: blob.bytes, contentType, createdBy: userId, createdAt: new Date() };
  const [row] = await ctx.db
    .insert(projectAssets)
    .values({ id: newId("ast"), projectId: p.id, workspaceId, path, ...values })
    .onConflictDoUpdate({ target: [projectAssets.projectId, projectAssets.path], set: values })
    .returning();
  return dto(row!, size);
}

export async function removeAsset(ctx: AppContext, workspaceId: string, projectId: string, path: string) {
  const p = await projectsService.get(ctx.db, workspaceId, projectId);
  const [gone] = await ctx.db.delete(projectAssets).where(and(eq(projectAssets.projectId, p.id), eq(projectAssets.path, path))).returning();
  if (!gone) throw notFound("File");
}

/** The file's bytes, for the builder's preview. */
export async function rawAsset(ctx: AppContext, workspaceId: string, projectId: string, path: string) {
  const p = await projectsService.get(ctx.db, workspaceId, projectId);
  const [a] = await ctx.db.select().from(projectAssets).where(and(eq(projectAssets.projectId, p.id), eq(projectAssets.path, path))).limit(1);
  if (!a) throw notFound("File");
  const body = await readBlob(ctx, a.sha256);
  if (!body) throw notFound("File");
  return { body, contentType: a.contentType, etag: `"${a.sha256.slice(0, 32)}"` };
}
