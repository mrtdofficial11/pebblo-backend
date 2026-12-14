import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withLease } from "../src/jobs/lease.ts";
import { setup } from "./helpers.ts";

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup()));
afterAll(() => t.close());

describe("job leases", () => {
  it("runs a job on one server at a time and frees it afterwards", async () => {
    let release!: () => void;
    const running = new Promise<void>((r) => (release = r));
    let ranA = 0;
    let ranB = 0;
    const a = withLease(t.db, "test.job", 60_000, async () => {
      ranA++;
      await running;
    }, "server-a");
    await new Promise((r) => setTimeout(r, 50));
    expect(await withLease(t.db, "test.job", 60_000, async () => void ranB++, "server-b")).toBe(false);
    release();
    expect(await a).toBe(true);
    expect(await withLease(t.db, "test.job", 60_000, async () => void ranB++, "server-b")).toBe(true);
    expect([ranA, ranB]).toEqual([1, 1]);
  });

  it("frees the lease when the job throws", async () => {
    await expect(withLease(t.db, "test.fails", 60_000, async () => { throw new Error("boom"); }, "server-a")).rejects.toThrow("boom");
    expect(await withLease(t.db, "test.fails", 60_000, async () => {}, "server-b")).toBe(true);
  });
});

describe("request IDs", () => {
  it("keeps a sane proxy ID, makes one otherwise, and returns it", async () => {
    const given = await t.app.inject({ url: "/health", headers: { "x-request-id": "caddy-req-12345678" } });
    expect(given.headers["x-request-id"]).toBe("caddy-req-12345678");
    const junk = await t.app.inject({ url: "/health", headers: { "x-request-id": "<script>" } });
    expect(junk.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });
});
