import sharp from "sharp";
import { eq, inArray, sql } from "drizzle-orm";
import { deployFiles, imageInfo, imageVariants, projectAssets } from "../../db/schema/index.ts";
import type { AppContext } from "../../plugins/context.ts";
import { readBlob, storeBlob } from "./files.ts";

/** Images we make WebP versions of. GIFs (often animated), SVGs and icons are served as they are. */
export const RESIZABLE = ["image/png", "image/jpeg", "image/webp"];
/** Widths offered to browsers (only those smaller than the original). */
export const WIDTHS = [320, 640, 960, 1280, 1920];
/** Refuse images bigger than this many pixels: a small file can decode into gigabytes. */
const MAX_PIXELS = 40_000_000;

export type Variant = { width: number; sha: string; bytes: number };

sharp.concurrency(1);
sharp.cache(false);

/** At most two images are processed at once, so uploads cannot starve the server. */
let active = 0;
const waiting: (() => void)[] = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= 2) await new Promise<void>((r) => waiting.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

/**
 * Reads an image's size and stores its WebP versions. Does nothing if it was done before.
 * Never throws: an image that cannot be read is recorded without a size and served as it is.
 */
export async function processImage(ctx: AppContext, sha: string, body: Buffer, contentType: string): Promise<{ width: number; height: number } | null> {
  const [done] = await ctx.db.select().from(imageInfo).where(eq(imageInfo.sha256, sha)).limit(1);
  if (done) return done.width && done.height ? { width: done.width, height: done.height } : null;
  if (!RESIZABLE.includes(contentType)) return null;

  return slot(async () => {
    let size: { width: number; height: number } | null = null;
    try {
      const image = sharp(body, { limitInputPixels: MAX_PIXELS, failOn: "error" });
      const meta = await image.metadata();
      if ((meta.pages ?? 1) > 1) throw new Error("animated images are served as they are");
      // Photos from phones are often stored sideways with an orientation tag; sizes are as displayed.
      const { width, height } = meta.autoOrient ?? meta;
      if (!width || !height) throw new Error("no size");
      size = { width, height };

      const targets = WIDTHS.filter((w) => w < width);
      if (contentType !== "image/webp") targets.push(width);
      for (const w of targets) {
        const out = await sharp(body, { limitInputPixels: MAX_PIXELS }).rotate().resize({ width: w, withoutEnlargement: true }).webp({ quality: 80, effort: 4 }).toBuffer();
        // A full-size WebP only helps when it is clearly smaller than the original.
        if (w === width && out.length > body.length * 0.9) continue;
        const blob = await storeBlob(ctx, out, "image/webp");
        await ctx.db.insert(imageVariants).values({ sourceSha256: sha, width: w, sha256: blob.sha, bytes: blob.bytes }).onConflictDoNothing();
      }
    } catch (err) {
      ctx.log.info({ err, sha }, "image kept as it is");
      size = null;
    }
    await ctx.db.insert(imageInfo).values({ sha256: sha, width: size?.width ?? null, height: size?.height ?? null }).onConflictDoNothing();
    return size;
  });
}

/** WebP versions of the given images, smallest first. */
export async function variantsFor(ctx: AppContext, shas: string[]) {
  const out = new Map<string, Variant[]>();
  if (!shas.length) return out;
  const rows = await ctx.db.select().from(imageVariants).where(inArray(imageVariants.sourceSha256, shas)).orderBy(imageVariants.width);
  for (const r of rows) out.set(r.sourceSha256, [...(out.get(r.sourceSha256) ?? []), { width: r.width, sha: r.sha256, bytes: r.bytes }]);
  return out;
}

/**
 * Which version of an image to send. Browsers that accept WebP get the WebP version: the full size, or with
 * `?w=640`, the smallest one at least that wide (never wider than the original). Others get the original.
 */
export function pickVersion<T extends { sha: string; bytes: number; width?: number; variants?: Variant[] }>(file: T, acceptsWebp: boolean, w: number | null): Variant | null {
  if (!acceptsWebp || !file.variants?.length || !file.width) return null;
  const want = Math.min(w ?? file.width, file.width);
  return file.variants.find((v) => v.width >= want) ?? null;
}

/** Images uploaded or published before resizing existed, a batch at a time (a background job). */
export async function processPendingImages(ctx: AppContext, limit = 20) {
  const pending = await ctx.db.execute(sql`
    select distinct s.sha256, s.content_type from (
      select sha256, content_type from ${projectAssets}
      union all select sha256, content_type from ${deployFiles}
    ) s
    left join ${imageInfo} i on i.sha256 = s.sha256
    where i.sha256 is null and s.content_type in (${sql.join(RESIZABLE.map((t) => sql`${t}`), sql`, `)})
    limit ${limit}`);
  // Both drivers (node-postgres and PGlite) return { rows }.
  const rows = (pending as unknown as { rows: { sha256: string; content_type: string }[] }).rows;
  let done = 0;
  for (const r of rows) {
    const body = await readBlob(ctx, r.sha256);
    if (!body) continue;
    await processImage(ctx, r.sha256, body, r.content_type);
    done++;
  }
  return done;
}
