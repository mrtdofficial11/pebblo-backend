import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, desc, eq, lt } from "drizzle-orm";
import { dbBackups } from "../db/schema/index.ts";
import type { Db } from "../db/client.ts";
import type { Env } from "../config/env.ts";
import { newId } from "../lib/ids.ts";
import { diskStorage, s3Storage, type Storage } from "../lib/storage.ts";

export const PREFIX = "backups/db/";
const MAGIC = Buffer.from("SRBK1\n");
/** Single uploads top out here; past it, use the database host's own backups. */
const MAX_BYTES = 4 * 1024 ** 3;

/** Where backups go: BACKUP_S3_BUCKET when set (recommended: a separate bucket), else the files bucket. */
export function backupStorage(env: Env, fetchImpl: typeof fetch = fetch): Storage {
  if (env.STORAGE_DRIVER !== "s3") return diskStorage(env.STORAGE_DIR);
  return s3Storage({
    fetch: fetchImpl,
    endpoint: env.S3_ENDPOINT!,
    bucket: env.BACKUP_S3_BUCKET ?? env.S3_BUCKET!,
    region: env.S3_REGION,
    accessKeyId: env.S3_ACCESS_KEY_ID!,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY!,
  });
}

/** pg_dump and pg_restore take the connection from PG* variables, so the password never shows in a process list. */
export function pgEnv(url: string): NodeJS.ProcessEnv {
  const u = new URL(url);
  const ssl = u.searchParams.get("sslmode");
  const rootCert = u.searchParams.get("sslrootcert");
  return {
    PGHOST: u.hostname,
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, "")),
    ...(ssl ? { PGSSLMODE: ssl } : {}),
    ...(rootCert ? { PGSSLROOTCERT: rootCert } : {}),
  };
}

export function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
    p.on("error", (e) => reject(new Error(`${cmd} could not start (${e.message}). Install the PostgreSQL client tools.`)));
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} failed (${code}): ${err.trim()}`))));
  });
}

/**
 * Default dump: custom format (compressed, restorable table by table), without owners or grants. Only Pebblo's own
 * schemas: `public` (the tables) and `drizzle` (which migrations ran). A hosted database such as Supabase has its own
 * schemas (auth, storage, ...) that must not be dumped or replaced on restore.
 */
export const pgDump = (url: string, file: string) =>
  run("pg_dump", ["--format=custom", "--no-owner", "--no-privileges", "--schema=public", "--schema=drizzle", `--file=${file}`], pgEnv(url));

/** AES-256-GCM. Layout: "SRBK1\n" | 12-byte IV | 16-byte tag | ciphertext. */
export function encrypt(body: Buffer, keyB64: string) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), iv);
  const data = Buffer.concat([c.update(body), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), data]);
}

export function decrypt(body: Buffer, keyB64: string | undefined) {
  if (!body.subarray(0, MAGIC.length).equals(MAGIC)) return body; // not encrypted
  if (!keyB64) throw new Error("This backup is encrypted: set BACKUP_ENCRYPTION_KEY.");
  const iv = body.subarray(6, 18);
  const tag = body.subarray(18, 34);
  const d = createDecipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), iv);
  d.setAuthTag(tag);
  try {
    return Buffer.concat([d.update(body.subarray(34)), d.final()]);
  } catch {
    throw new Error("Could not decrypt the backup: wrong BACKUP_ENCRYPTION_KEY, or the file is damaged.");
  }
}

export type BackupDeps = { db: Db; env: Env; storage: Storage; dump?: (url: string, file: string) => Promise<void>; now?: Date };

/** Dumps the database, encrypts it, uploads it, then prunes old backups. Returns the storage key. */
export async function backupDatabase({ db, env, storage, dump = pgDump, now = new Date() }: BackupDeps) {
  if (!env.DATABASE_URL) throw new Error("Backups need DATABASE_URL (the embedded development database is not backed up).");
  const stamp = now.toISOString().replace(/[:.]/g, "-").replace(/-\d{3}Z$/, "Z");
  const key = `${PREFIX}${stamp}.dump${env.BACKUP_ENCRYPTION_KEY ? ".enc" : ""}`;
  const id = newId("bkp");
  await db.insert(dbBackups).values({ id, key, startedAt: now });
  const dir = await mkdtemp(join(tmpdir(), "pebblo-backup-"));
  try {
    const file = join(dir, "db.dump");
    await dump(env.DATABASE_URL, file);
    let body = await readFile(file);
    if (body.length > MAX_BYTES) throw new Error("The database is too big for this backup (over 4 GB). Use your database host's backups.");
    if (env.BACKUP_ENCRYPTION_KEY) body = encrypt(body, env.BACKUP_ENCRYPTION_KEY);
    await storage.put(key, body, "application/octet-stream");
    await db.update(dbBackups).set({ status: "ok", bytes: body.length, finishedAt: new Date() }).where(eq(dbBackups.id, id));
  } catch (e) {
    await db.update(dbBackups).set({ status: "failed", error: String((e as Error).message).slice(0, 500), finishedAt: new Date() }).where(eq(dbBackups.id, id));
    throw e;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  await pruneBackups(storage, now);
  return key;
}

/** When a backup was taken, from its key. */
export function backupTime(key: string): Date | null {
  const m = /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z/.exec(key);
  return m ? new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) : null;
}

/**
 * Which backups to delete. Kept: every backup from the last 7 days, the newest of each week for 5 weeks,
 * and the newest of each month for 12 months. The newest backup is always kept.
 */
export function toPrune(keys: string[], now: Date): string[] {
  const dated = keys.map((key) => ({ key, at: backupTime(key) })).filter((b): b is { key: string; at: Date } => !!b.at).sort((a, b) => b.at.getTime() - a.at.getTime());
  const keep = new Set<string>(dated.slice(0, 1).map((b) => b.key));
  const day = 86_400_000;
  const seenWeek = new Set<string>();
  const seenMonth = new Set<string>();
  for (const b of dated) {
    const age = now.getTime() - b.at.getTime();
    if (age <= 7 * day) keep.add(b.key);
    const week = `${Math.floor((b.at.getTime() - 4 * day) / (7 * day))}`; // weeks start on Monday
    if (age <= 35 * day && !seenWeek.has(week)) (seenWeek.add(week), keep.add(b.key));
    const month = b.at.toISOString().slice(0, 7);
    if (age <= 366 * day && !seenMonth.has(month)) (seenMonth.add(month), keep.add(b.key));
  }
  return dated.filter((b) => !keep.has(b.key)).map((b) => b.key);
}

export async function pruneBackups(storage: Storage, now = new Date()) {
  const keys = (await storage.list(PREFIX)).map((o) => o.key);
  const gone = toPrune(keys, now);
  for (const key of gone) await storage.delete(key);
  return gone;
}

/** The scheduler's job: back up when the last good backup is older than BACKUP_EVERY_HOURS. */
export async function backupIfDue(deps: BackupDeps) {
  const now = deps.now ?? new Date();
  const [last] = await deps.db.select().from(dbBackups).where(eq(dbBackups.status, "ok")).orderBy(desc(dbBackups.startedAt)).limit(1);
  if (last && now.getTime() - last.startedAt.getTime() < deps.env.BACKUP_EVERY_HOURS * 3_600_000) return null;
  // A backup cut off by a restart would stay "running" forever.
  await deps.db
    .update(dbBackups)
    .set({ status: "failed", error: "Interrupted", finishedAt: now })
    .where(and(eq(dbBackups.status, "running"), lt(dbBackups.startedAt, new Date(now.getTime() - 6 * 3_600_000))));
  return backupDatabase({ ...deps, now });
}

/** Restores a backup into `url` (pg_restore --clean: existing tables are replaced). */
export async function restoreBackup(opts: { storage: Storage; key: string; url: string; encryptionKey?: string; restore?: (url: string, file: string) => Promise<void> }) {
  const body = await opts.storage.get(opts.key);
  if (!body) throw new Error(`No backup at ${opts.key}`);
  const dir = await mkdtemp(join(tmpdir(), "pebblo-restore-"));
  try {
    const file = join(dir, "db.dump");
    await writeFile(file, decrypt(body, opts.encryptionKey));
    await (opts.restore ?? pgRestore)(opts.url, file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const pgRestore = (url: string, file: string) => run("pg_restore", ["--clean", "--if-exists", "--no-owner", "--no-privileges", "--exit-on-error", `--dbname=${pgEnv(url).PGDATABASE}`, file], pgEnv(url));
