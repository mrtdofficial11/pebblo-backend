import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "pg-connection-string";
import { describe, expect, it } from "vitest";
import { dbConnectionIsSafe, loadEnv } from "../src/config/env.ts";

const SUPABASE = "postgresql://postgres.abcd:pw@aws-0-ap-south-1.pooler.supabase.com:5432/postgres";

describe("DATABASE_URL in production", () => {
  it("allows the database on the same machine or Docker network without TLS", () => {
    expect(dbConnectionIsSafe("postgres://pebblo:pw@postgres:5432/pebblo")).toBe(true);
    expect(dbConnectionIsSafe("postgres://u:pw@localhost:5432/db")).toBe(true);
    expect(dbConnectionIsSafe("postgres://u:pw@[::1]:5432/db")).toBe(true);
  });

  it("needs a verified TLS connection to any other host, such as Supabase", () => {
    expect(dbConnectionIsSafe(SUPABASE)).toBe(false);
    expect(dbConnectionIsSafe(`${SUPABASE}?sslmode=require`)).toBe(false);
    expect(dbConnectionIsSafe(`${SUPABASE}?sslmode=verify-ca`)).toBe(false);
    expect(dbConnectionIsSafe(`${SUPABASE}?sslmode=verify-ca&sslrootcert=/certs/supabase-ca.crt`)).toBe(true);
    expect(dbConnectionIsSafe(`${SUPABASE}?sslmode=verify-full&sslrootcert=/certs/supabase-ca.crt`)).toBe(true);
    expect(dbConnectionIsSafe("not a url")).toBe(false);
  });

  it("refuses to start in production with an unverified remote database", () => {
    expect(() => loadEnv({ NODE_ENV: "production", DATABASE_URL: SUPABASE })).toThrow("sslmode=verify-full");
  });

  it("node-postgres reads the CA file and checks the server certificate", () => {
    const dir = mkdtempSync(join(tmpdir(), "pebblo-ca-"));
    try {
      const ca = join(dir, "supabase-ca.crt");
      writeFileSync(ca, "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n");
      const cfg = parse(`${SUPABASE}?sslmode=verify-full&sslrootcert=${encodeURIComponent(ca)}`);
      expect(cfg.ssl).toMatchObject({ ca: expect.stringContaining("BEGIN CERTIFICATE") });
      expect((cfg.ssl as { rejectUnauthorized?: boolean }).rejectUnauthorized).not.toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("S3_ENDPOINT", () => {
  it("refuses an endpoint with the bucket name on the end", () => {
    const base = { NODE_ENV: "test", STORAGE_DRIVER: "s3", S3_BUCKET: "files", S3_ACCESS_KEY_ID: "k", S3_SECRET_ACCESS_KEY: "s" };
    expect(() => loadEnv({ ...base, S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com/files" })).toThrow("without the bucket name");
    expect(() => loadEnv({ ...base, S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com" })).not.toThrow();
    expect(() => loadEnv({ ...base, S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com/" })).not.toThrow();
  });
});
