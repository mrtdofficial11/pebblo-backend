import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import sharp from "sharp";
import { API_PREFIX } from "../src/app.ts";
import { imageInfo, imageVariants } from "../src/db/schema/index.ts";
import { memoryStorage } from "../src/lib/storage.ts";
import { processPendingImages, WIDTHS } from "../src/modules/sites/images.ts";
import { collectGarbage, sha256, storeBlob } from "../src/modules/sites/files.ts";
import { blobs } from "../src/db/schema/index.ts";
import { forgetHost } from "../src/modules/sites/serve.ts";
import { ORIGIN, setup, signUp } from "./helpers.ts";

const storage = memoryStorage();
let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup({ storage, env: { SITES_DOMAIN: "sites.test" } })));
afterAll(() => t.close());

/** A noisy photo-like image, so encoders cannot shrink it to nothing. */
async function photo(width: number, height: number, format: "png" | "jpeg" = "png") {
  // Smooth gradients plus grain, like a photo: PNG stores it poorly, WebP well.
  const raw = Buffer.alloc(width * height * 3);
  const grain = randomBytes(raw.length);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      raw[i] = (x * 255) / width + (grain[i]! % 24);
      raw[i + 1] = (y * 255) / height + (grain[i + 1]! % 24);
      raw[i + 2] = 128 + (grain[i + 2]! % 24);
    }
  const img = sharp(raw, { raw: { width, height, channels: 3 } });
  return format === "png" ? img.png().toBuffer() : img.jpeg({ quality: 95 }).toBuffer();
}

async function project() {
  const s = await signUp(t.app);
  const p = (await s.c.post("/projects", { name: "Glow Salon" })).body;
  return { ...s, id: p.id as string };
}
const upload = (s: Awaited<ReturnType<typeof project>>, path: string, body: Buffer) =>
  t.app.inject({
    method: "PUT",
    url: `${API_PREFIX}/projects/${s.id}/assets?path=${encodeURIComponent(path)}`,
    headers: { "content-type": "application/octet-stream", origin: ORIGIN, cookie: s.c.cookie() },
    payload: body,
  });
const WEBP = "image/avif,image/webp,*/*";
const visit = (host: string, url: string, accept = WEBP) => t.app.inject({ url, headers: { host, accept } });

describe("image resizing", () => {
  it("records the size and makes WebP versions at the widths below the original", async () => {
    const s = await project();
    const png = await photo(1000, 600);
    const res = await upload(s, "public/images/hero.png", png);
    expect(res.json()).toMatchObject({ sitePath: "/images/hero.png", width: 1000, height: 600 });
    const versions = await t.db.select().from(imageVariants);
    const mine = versions.filter((v) => v.sourceSha256 === sha256(png)).map((v) => v.width);
    expect(mine).toEqual(expect.arrayContaining(WIDTHS.filter((w) => w < 1000)));
    expect(mine.every((w) => w <= 1000)).toBe(true);
    expect((await s.c.get(`/projects/${s.id}/assets`)).body[0]).toMatchObject({ width: 1000, height: 600 });
  });

  it("serves WebP to browsers that take it, the original to others, and sized versions with ?w=", async () => {
    const s = await project();
    const png = await photo(1400, 700);
    await upload(s, "public/hero.png", png);
    await s.c.put(`/projects/${s.id}/builder`, { messages: [], files: [], html: '<img src="/hero.png">', versions: [{ id: "v1", summary: "v1", at: new Date().toISOString(), author: "A", snapshot: {} }] });
    await s.c.post(`/projects/${s.id}/publish`, { target: "subdomain", subdomain: "glow-images" });
    const host = "glow-images.sites.test";

    const old = await visit(host, "/hero.png", "image/png,*/*");
    expect(old.headers["content-type"]).toBe("image/png");
    expect(old.rawPayload.equals(png)).toBe(true);
    expect(old.headers.vary).toContain("Accept");

    const full = await visit(host, "/hero.png");
    expect(full.headers["content-type"]).toBe("image/webp");
    expect((await sharp(full.rawPayload).metadata()).width).toBe(1400);
    expect(full.rawPayload.length).toBeLessThan(png.length);

    const small = await visit(host, "/hero.png?w=600");
    expect((await sharp(small.rawPayload).metadata()).width).toBe(640);
    expect(small.headers.etag).not.toBe(full.headers.etag);
    // Never wider than the original.
    expect((await sharp((await visit(host, "/hero.png?w=3000")).rawPayload).metadata()).width).toBe(1400);
    // Nonsense sizes are ignored.
    expect((await visit(host, "/hero.png?w=-5")).headers["content-type"]).toBe("image/webp");
  });

  it("leaves small, animated, SVG and broken images as they are", async () => {
    const s = await project();
    const tiny = await sharp({ create: { width: 40, height: 40, channels: 3, background: "#7c5cff" } }).png().toBuffer();
    expect((await upload(s, "public/dot.png", tiny)).json()).toMatchObject({ width: 40, height: 40 });
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    expect((await upload(s, "public/logo.svg", svg)).json().width).toBeUndefined();
    // Starts like a PNG (so it passes the type check) but is not a readable image.
    const broken = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 3)]);
    const res = await upload(s, "public/broken.png", broken);
    expect(res.statusCode).toBe(200);
    expect(res.json().width).toBeUndefined();
    const [info] = (await t.db.select().from(imageInfo)).filter((i) => i.sha256 === sha256(broken));
    expect(info).toMatchObject({ width: null });
  });

  it("makes versions for images stored before resizing existed", async () => {
    const s = await project();
    const jpg = await photo(800, 500, "jpeg");
    // Stored the old way: a blob and an upload row with no size or versions.
    const blob = await storeBlob(t.app.ctx, jpg, "image/jpeg");
    await upload(s, "public/old.jpg", jpg); // same bytes, so this processes it; undo that to simulate the old state
    await t.db.delete(imageVariants);
    await t.db.delete(imageInfo);
    expect(await processPendingImages(t.app.ctx, 50)).toBeGreaterThanOrEqual(1);
    const mine = (await t.db.select().from(imageVariants)).filter((v) => v.sourceSha256 === blob.sha);
    expect(mine.map((v) => v.width).sort((a, b) => a - b)).toEqual([320, 640, 800].filter((w) => mine.some((v) => v.width === w)));
    expect(mine.length).toBeGreaterThanOrEqual(2);
    expect(await processPendingImages(t.app.ctx, 50)).toBe(0);
    forgetHost();
  });

  it("keeps WebP versions while their image is used, and cleans them up after", async () => {
    const s = await project();
    const png = await photo(700, 400);
    await upload(s, "public/temp.png", png);
    const versions = (await t.db.select().from(imageVariants)).filter((v) => v.sourceSha256 === sha256(png));
    expect(versions.length).toBeGreaterThan(0);
    const later = new Date(Date.now() + 2 * 86_400_000);
    const stored = async () => new Set((await t.db.select().from(blobs)).map((b) => b.sha256));

    await collectGarbage(t.app.ctx, later);
    expect([...versions.map((v) => v.sha256), sha256(png)].every((x) => storage.objects.has(`blobs/${x.slice(0, 2)}/${x}`))).toBe(true);

    await t.app.inject({ method: "DELETE", url: `${API_PREFIX}/projects/${s.id}/assets?path=public/temp.png`, headers: { cookie: s.c.cookie(), origin: ORIGIN } });
    await collectGarbage(t.app.ctx, later); // the image, and its versions' rows
    await collectGarbage(t.app.ctx, later); // the versions themselves
    const left = await stored();
    expect(left.has(sha256(png))).toBe(false);
    expect(versions.some((v) => left.has(v.sha256))).toBe(false);
  });
});

describe("AI prompt", () => {
  it("lists uploaded images with their sizes", async () => {
    const { userContent } = await import("../src/modules/builder/ai/prompt.ts");
    const text = userContent({
      mode: "build",
      text: "Add our photo",
      projectName: "Glow",
      files: [],
      currency: "INR",
      assets: [
        { sitePath: "/images/hero.jpg", contentType: "image/jpeg", width: 1920, height: 1080 },
        { sitePath: "/fonts/inter.woff2", contentType: "font/woff2" },
      ],
      signal: new AbortController().signal,
    });
    expect(text).toContain("/images/hero.jpg (image/jpeg, 1920x1080)");
    expect(text).toContain("/fonts/inter.woff2 (font/woff2)");
  });
});
