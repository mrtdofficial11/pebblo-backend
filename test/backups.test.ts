import { writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dbBackups } from "../src/db/schema/index.ts";
import { memoryStorage } from "../src/lib/storage.ts";
import { backupDatabase, backupIfDue, decrypt, encrypt, pgEnv, PREFIX, restoreBackup, toPrune } from "../src/ops/backup.ts";
import { setup } from "./helpers.ts";

const KEY = randomBytes(32).toString("base64");
let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup()));
afterAll(() => t.close());

const env = () => ({ ...t.app.ctx.env, DATABASE_URL: "postgres://app:s3cret%21@db.internal:6543/pebblo?sslmode=require", BACKUP_ENCRYPTION_KEY: KEY });
/** Stands in for pg_dump: writes a known "dump". */
const fakeDump = (content: Buffer) => async (_url: string, file: string) => writeFile(file, content);

describe("backups", () => {
  it("dumps, encrypts and uploads, and restores the same bytes", async () => {
    const storage = memoryStorage();
    const dump = Buffer.from("PGDMP fake dump with asha@example.com in it");
    const key = await backupDatabase({ db: t.db, env: env(), storage, dump: fakeDump(dump), now: new Date("2026-12-09T03:00:00Z") });
    expect(key).toBe(`${PREFIX}2026-12-09T03-00-00Z.dump.enc`);
    const stored = storage.objects.get(key)!;
    expect(stored.includes(Buffer.from("asha@example.com"))).toBe(false); // encrypted at rest
    expect(decrypt(stored, KEY).equals(dump)).toBe(true);

    let restored: Buffer | undefined;
    await restoreBackup({ storage, key, url: "postgres://x:y@h/db", encryptionKey: KEY, restore: async (_u, file) => void (restored = await import("node:fs/promises").then((f) => f.readFile(file))) });
    expect(restored?.equals(dump)).toBe(true);
    expect(() => decrypt(stored, randomBytes(32).toString("base64"))).toThrow(/wrong BACKUP_ENCRYPTION_KEY/);
    expect(() => decrypt(stored, undefined)).toThrow(/set BACKUP_ENCRYPTION_KEY/);
    const rows = await t.db.select().from(dbBackups);
    expect(rows.find((r) => r.key === key)).toMatchObject({ status: "ok", bytes: stored.length });
  });

  it("records failures and leaves nothing half-uploaded", async () => {
    const storage = memoryStorage();
    await expect(backupDatabase({ db: t.db, env: env(), storage, dump: async () => { throw new Error("pg_dump failed (1): connection refused"); } })).rejects.toThrow("connection refused");
    expect(storage.objects.size).toBe(0);
    expect((await t.db.select().from(dbBackups)).some((r) => r.status === "failed" && r.error?.includes("connection refused"))).toBe(true);
  });

  it("backs up only when the last good backup is old enough", async () => {
    const storage = memoryStorage();
    const now = new Date("2027-01-10T12:00:00Z");
    expect(await backupIfDue({ db: t.db, env: env(), storage, dump: fakeDump(Buffer.from("a")), now })).toMatch(/2027-01-10T12-00-00Z/);
    expect(await backupIfDue({ db: t.db, env: env(), storage, dump: fakeDump(Buffer.from("b")), now: new Date(now.getTime() + 3_600_000) })).toBeNull();
    expect(await backupIfDue({ db: t.db, env: env(), storage, dump: fakeDump(Buffer.from("c")), now: new Date(now.getTime() + 25 * 3_600_000) })).not.toBeNull();
  });

  it("keeps 7 daily, 5 weekly and 12 monthly backups", () => {
    const now = new Date("2026-12-09T03:00:00Z");
    const keys = Array.from({ length: 400 }, (_, i) => `${PREFIX}${new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10)}T03-00-00Z.dump.enc`);
    const gone = new Set(toPrune(keys, now));
    const kept = keys.filter((k) => !gone.has(k));
    expect(kept.slice(0, 8)).toEqual(keys.slice(0, 8)); // every day of the last week
    expect(kept.length).toBeGreaterThanOrEqual(7 + 3 + 10);
    expect(kept.length).toBeLessThanOrEqual(7 + 5 + 13);
    expect(kept.every((k) => k >= `${PREFIX}2025-12`)).toBe(true); // nothing older than a year
    expect(toPrune([`${PREFIX}2020-01-01T00-00-00Z.dump.enc`], now)).toEqual([]); // the newest is always kept
  });

  it("passes connection details to pg_dump without putting the password on the command line", () => {
    expect(pgEnv("postgres://app:s3cret%21@db.internal:6543/pebblo?sslmode=require")).toEqual({
      PGHOST: "db.internal",
      PGPORT: "6543",
      PGUSER: "app",
      PGPASSWORD: "s3cret!",
      PGDATABASE: "pebblo",
      PGSSLMODE: "require",
    });
  });

  it("passes the CA certificate for a verified connection (Supabase)", () => {
    const env = pgEnv("postgresql://postgres.abc:pw@aws-0-ap-south-1.pooler.supabase.com:5432/postgres?sslmode=verify-full&sslrootcert=/certs/supabase-ca.crt");
    expect(env).toMatchObject({ PGHOST: "aws-0-ap-south-1.pooler.supabase.com", PGUSER: "postgres.abc", PGSSLMODE: "verify-full", PGSSLROOTCERT: "/certs/supabase-ca.crt" });
  });

  it("encrypts with a fresh IV each time", () => {
    const a = encrypt(Buffer.from("same"), KEY);
    const b = encrypt(Buffer.from("same"), KEY);
    expect(a.equals(b)).toBe(false);
  });
});
