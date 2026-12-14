import { mkdir, readdir, readFile, rm, stat, writeFile, rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { AwsClient } from "aws4fetch";

/** Where uploaded and published files live. Keys look like "blobs/<sha256>". */
export interface Storage {
  name: string;
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** Null when the object does not exist. */
  get(key: string): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
  /** Objects whose key starts with `prefix`, in key order. */
  list(prefix: string): Promise<{ key: string; bytes: number }[]>;
}

const safeKey = (key: string) => {
  if (!/^[a-z0-9][a-z0-9/_.-]{0,200}$/i.test(key) || key.includes("..")) throw new Error(`Bad storage key: ${key}`);
  return key;
};

/** Development: files on disk (backend/.data/storage by default). */
export function diskStorage(root: string): Storage {
  const base = resolve(root);
  const path = (key: string) => join(base, safeKey(key));
  return {
    name: "disk",
    async put(key, body) {
      const p = path(key);
      await mkdir(dirname(p), { recursive: true });
      // Write then rename, so a reader never sees half a file.
      const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, body);
      await rename(tmp, p);
    },
    async get(key) {
      try {
        return await readFile(path(key));
      } catch (e) {
        if ((e as { code?: string }).code === "ENOENT") return null;
        throw e;
      }
    },
    async delete(key) {
      await rm(path(key), { force: true });
    },
    async list(prefix) {
      const dir = join(base, dirname(`${safeKey(prefix)}x`));
      let names: string[];
      try {
        names = (await readdir(dir, { recursive: true })).map(String);
      } catch (e) {
        if ((e as { code?: string }).code === "ENOENT") return [];
        throw e;
      }
      const rel = dirname(`${prefix}x`).replace(/^\.$/, "");
      const out: { key: string; bytes: number }[] = [];
      for (const n of names) {
        const key = [rel, n.replaceAll("\\", "/")].filter(Boolean).join("/");
        if (!key.startsWith(prefix) || key.endsWith(".tmp")) continue;
        const s = await stat(join(base, key));
        if (s.isFile()) out.push({ key, bytes: s.size });
      }
      return out.sort((a, b) => a.key.localeCompare(b.key));
    },
  };
}

/** Production: any S3-compatible store (Cloudflare R2, Amazon S3, Backblaze B2, MinIO). */
export function s3Storage(opts: { fetch: typeof fetch; endpoint: string; bucket: string; region: string; accessKeyId: string; secretAccessKey: string }): Storage {
  const aws = new AwsClient({ accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey, region: opts.region, service: "s3" });
  // Path-style URLs (endpoint/bucket/key) work on every S3-compatible service.
  const url = (key: string) => `${opts.endpoint.replace(/\/$/, "")}/${encodeURIComponent(opts.bucket)}/${safeKey(key).split("/").map(encodeURIComponent).join("/")}`;
  const call = async (key: string, init: RequestInit) => {
    const req = await aws.sign(url(key), init);
    return opts.fetch(req, { signal: AbortSignal.timeout(30_000) });
  };
  return {
    name: "s3",
    async put(key, body, contentType) {
      const res = await call(key, { method: "PUT", body: new Uint8Array(body), headers: { "content-type": contentType } });
      if (!res.ok) throw new Error(`Storage PUT ${key} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
    },
    async get(key) {
      const res = await call(key, { method: "GET" });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Storage GET ${key} failed: ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    },
    async delete(key) {
      const res = await call(key, { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error(`Storage DELETE ${key} failed: ${res.status}`);
    },
    async list(prefix) {
      const out: { key: string; bytes: number }[] = [];
      let token: string | undefined;
      do {
        const q = new URLSearchParams({ "list-type": "2", prefix, ...(token ? { "continuation-token": token } : {}) });
        const req = await aws.sign(`${opts.endpoint.replace(/\/$/, "")}/${encodeURIComponent(opts.bucket)}?${q}`, { method: "GET" });
        const res = await opts.fetch(req, { signal: AbortSignal.timeout(30_000) });
        if (!res.ok) throw new Error(`Storage LIST ${prefix} failed: ${res.status}`);
        const xml = await res.text();
        for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = unxml(/<Key>([\s\S]*?)<\/Key>/.exec(m[1]!)?.[1] ?? "");
          out.push({ key, bytes: Number(/<Size>(\d+)<\/Size>/.exec(m[1]!)?.[1] ?? 0) });
        }
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? unxml(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? "") || undefined : undefined;
      } while (token);
      return out.sort((a, b) => a.key.localeCompare(b.key));
    },
  };
}

const unxml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** Tests: in memory. */
export function memoryStorage(): Storage & { objects: Map<string, Buffer> } {
  const objects = new Map<string, Buffer>();
  return {
    name: "memory",
    objects,
    async put(key, body) {
      objects.set(safeKey(key), Buffer.from(body));
    },
    async get(key) {
      return objects.get(safeKey(key)) ?? null;
    },
    async delete(key) {
      objects.delete(safeKey(key));
    },
    async list(prefix) {
      return [...objects].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, bytes: b.length })).sort((a, b) => a.key.localeCompare(b.key));
    },
  };
}
