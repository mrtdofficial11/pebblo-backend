import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { diskStorage, memoryStorage, s3Storage } from "../src/lib/storage.ts";

describe("listing stored files", () => {
  it("disk: lists by prefix, in key order, without temp files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-storage-"));
    try {
      const s = diskStorage(dir);
      await s.put("backups/db/2026-12-02.dump", Buffer.from("bb"), "x");
      await s.put("backups/db/2026-12-01.dump", Buffer.from("a"), "x");
      await s.put("blobs/ab/abc", Buffer.from("zzz"), "x");
      expect(await s.list("backups/db/")).toEqual([
        { key: "backups/db/2026-12-01.dump", bytes: 1 },
        { key: "backups/db/2026-12-02.dump", bytes: 2 },
      ]);
      expect(await s.list("nothing/here/")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("memory: lists by prefix", async () => {
    const s = memoryStorage();
    await s.put("backups/db/x", Buffer.from("1"), "x");
    await s.put("blobs/y", Buffer.from("1"), "x");
    expect((await s.list("backups/")).map((o) => o.key)).toEqual(["backups/db/x"]);
  });

  it("s3: follows continuation tokens, decodes XML, and signs each request", async () => {
    const seen: string[] = [];
    const fake = (async (req: Request) => {
      const url = new URL(req.url);
      seen.push(`${url.pathname}?${url.searchParams}`);
      expect(req.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=AK\/\d{8}\/auto\/s3\/aws4_request/);
      const page2 = url.searchParams.get("continuation-token") === "next&1";
      const xml = page2
        ? `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>backups/db/b.dump</Key><Size>20</Size></Contents></ListBucketResult>`
        : `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>next&amp;1</NextContinuationToken><Contents><Key>backups/db/a&amp;b.dump</Key><Size>10</Size></Contents></ListBucketResult>`;
      return new Response(xml, { status: 200 });
    }) as unknown as typeof fetch;
    const s = s3Storage({ fetch: fake, endpoint: "https://acct.r2.example.com", bucket: "backups", region: "auto", accessKeyId: "AK", secretAccessKey: "SK" });
    expect(await s.list("backups/db/")).toEqual([
      { key: "backups/db/a&b.dump", bytes: 10 },
      { key: "backups/db/b.dump", bytes: 20 },
    ]);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain("/backups?list-type=2&prefix=backups%2Fdb%2F");
  });
});
