import { createHash } from "node:crypto";
import { and, eq, lt, sql } from "drizzle-orm";
import type { Db, Tx } from "../../db/client.ts";
import { blobs } from "../../db/schema/index.ts";
import type { AppContext } from "../../plugins/context.ts";

/** Content types for every file a site may serve. Text types may also come from the builder's public/ folder. */
const TYPES: Record<string, { type: string; text?: true }> = {
  html: { type: "text/html; charset=utf-8", text: true },
  htm: { type: "text/html; charset=utf-8", text: true },
  css: { type: "text/css; charset=utf-8", text: true },
  js: { type: "text/javascript; charset=utf-8", text: true },
  mjs: { type: "text/javascript; charset=utf-8", text: true },
  json: { type: "application/json; charset=utf-8", text: true },
  txt: { type: "text/plain; charset=utf-8", text: true },
  xml: { type: "application/xml; charset=utf-8", text: true },
  webmanifest: { type: "application/manifest+json; charset=utf-8", text: true },
  svg: { type: "image/svg+xml", text: true },
  png: { type: "image/png" },
  jpg: { type: "image/jpeg" },
  jpeg: { type: "image/jpeg" },
  gif: { type: "image/gif" },
  webp: { type: "image/webp" },
  avif: { type: "image/avif" },
  ico: { type: "image/x-icon" },
  woff: { type: "font/woff" },
  woff2: { type: "font/woff2" },
  ttf: { type: "font/ttf" },
  otf: { type: "font/otf" },
  pdf: { type: "application/pdf" },
  mp4: { type: "video/mp4" },
  webm: { type: "video/webm" },
  mp3: { type: "audio/mpeg" },
};

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_PROJECT_ASSET_BYTES = 100 * 1024 * 1024;
export const MAX_PROJECT_ASSETS = 300;

export const extOf = (path: string) => /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";
export const contentTypeOf = (path: string) => TYPES[extOf(path)]?.type ?? null;
export const isTextFile = (path: string) => !!TYPES[extOf(path)]?.text;

/** Why a path inside public/ cannot be used, or null. Paths look like public/images/logo.png. */
export function publicPathProblem(path: string): string | null {
  if (!path.startsWith("public/")) return "Files go in the public/ folder.";
  if (path.length > 200) return "Use a shorter path.";
  const parts = path.split("/").slice(1);
  if (!parts.length || parts.some((p) => !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(p))) return "Use letters, numbers, dots, hyphens and underscores in names.";
  if (!contentTypeOf(path)) return `.${extOf(path) || "(no extension)"} files cannot be published. Use images, fonts, PDFs, videos, HTML, CSS, JavaScript or JSON.`;
  return null;
}

/** The address a public/ file is served at: public/images/logo.png → /images/logo.png. */
export const sitePathOf = (publicPath: string) => publicPath.slice("public".length);

const startsWith = (b: Buffer, ...bytes: number[]) => bytes.every((v, i) => b[i] === v);
const ascii = (b: Buffer, at: number, s: string) => b.subarray(at, at + s.length).toString("latin1") === s;

/** Checks an upload really is the kind of file its name says, so a script cannot pose as a picture. */
export function contentMatches(path: string, b: Buffer): boolean {
  const ext = extOf(path);
  if (TYPES[ext]?.text) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(b);
      return true;
    } catch {
      return false;
    }
  }
  switch (ext) {
    case "png": return startsWith(b, 0x89, 0x50, 0x4e, 0x47);
    case "jpg": case "jpeg": return startsWith(b, 0xff, 0xd8, 0xff);
    case "gif": return ascii(b, 0, "GIF8");
    case "webp": return ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP");
    case "avif": case "mp4": return ascii(b, 4, "ftyp");
    case "ico": return startsWith(b, 0, 0, 1, 0);
    case "woff": return ascii(b, 0, "wOFF");
    case "woff2": return ascii(b, 0, "wOF2");
    case "ttf": return startsWith(b, 0, 1, 0, 0) || ascii(b, 0, "true");
    case "otf": return ascii(b, 0, "OTTO");
    case "pdf": return ascii(b, 0, "%PDF");
    case "webm": return startsWith(b, 0x1a, 0x45, 0xdf, 0xa3);
    case "mp3": return ascii(b, 0, "ID3") || (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0);
    default: return false;
  }
}

export const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const keyOf = (sha: string) => `blobs/${sha.slice(0, 2)}/${sha}`;

/**
 * Stores content once. The object is written before its row, so a row always means the object exists.
 * An existing blob gets a fresh createdAt, which keeps the clean-up from taking it mid-publish.
 */
export async function storeBlob(ctx: AppContext, body: Buffer, contentType: string, db: Db | Tx = ctx.db) {
  const sha = sha256(body);
  const [existing] = await db.update(blobs).set({ createdAt: new Date() }).where(eq(blobs.sha256, sha)).returning({ sha: blobs.sha256 });
  if (!existing) {
    await ctx.storage.put(keyOf(sha), body, contentType);
    await db.insert(blobs).values({ sha256: sha, bytes: body.length }).onConflictDoUpdate({ target: blobs.sha256, set: { createdAt: new Date() } });
  }
  return { sha, bytes: body.length };
}

/** Recently read files, so a busy site does not hit storage on every request. */
const cache = new Map<string, Buffer>();
let cachedBytes = 0;
const CACHE_LIMIT = 64 * 1024 * 1024;

export async function readBlob(ctx: AppContext, sha: string): Promise<Buffer | null> {
  const hit = cache.get(sha);
  if (hit) {
    cache.delete(sha);
    cache.set(sha, hit); // most recently used last
    return hit;
  }
  const body = await ctx.storage.get(keyOf(sha));
  if (body && body.length <= 2 * 1024 * 1024) {
    cache.set(sha, body);
    cachedBytes += body.length;
    for (const [k, v] of cache) {
      if (cachedBytes <= CACHE_LIMIT) break;
      cache.delete(k);
      cachedBytes -= v.length;
    }
  }
  return body;
}

/** Deletes blobs no deploy or upload has used for a day. Runs on the scheduler, a batch at a time. */
export async function collectGarbage(ctx: AppContext, now = new Date()) {
  const dayAgo = new Date(now.getTime() - 86_400_000);
  // A blob is in use while a deploy or upload has it, or it is a WebP version of a blob that still exists
  // (deleting the original removes its versions' rows, and the versions go on a later run).
  const unused = sql`select b.sha256 from blobs b
    where b.created_at < ${dayAgo.toISOString()}
      and not exists (select 1 from deploy_files f where f.sha256 = b.sha256)
      and not exists (select 1 from project_assets a where a.sha256 = b.sha256)
      and not exists (select 1 from image_variants v where v.sha256 = b.sha256)
    limit 200`;
  const gone = await ctx.db
    .delete(blobs)
    .where(and(lt(blobs.createdAt, dayAgo), sql`${blobs.sha256} in (${unused})`))
    .returning({ sha: blobs.sha256 });
  for (const { sha } of gone) {
    cache.delete(sha);
    await ctx.storage.delete(keyOf(sha)).catch((err) => ctx.log.warn({ err, sha }, "could not delete a stored file"));
  }
  return gone.length;
}
