import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertState, dbBackups, emailOutbox, jobLeases } from "../src/db/schema/index.ts";
import { checkAndAlert } from "../src/ops/alerts.ts";
import { runJob } from "../src/jobs/scheduler.ts";
import { isPrivateAddress } from "../src/app.ts";
import { memoryStorage } from "../src/lib/storage.ts";
import { newId } from "../src/lib/ids.ts";
import { setup, signUp } from "./helpers.ts";

/** Records outgoing calls (alert webhook, heartbeat). */
const calls: { url: string; body?: string }[] = [];
const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  calls.push({ url: String(url), body: init?.body as string | undefined });
  return new Response("ok", { status: 200 });
}) as typeof fetch;

const storage = memoryStorage();
let brokenStorage = false;
let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => {
  t = await setup({
    fetch: fakeFetch,
    storage: { ...storage, get: async (k) => (brokenStorage ? Promise.reject(new Error("connect ECONNREFUSED")) : storage.get(k)) },
    env: {
      METRICS_TOKEN: "metrics-test-token-123",
      ALERT_WEBHOOK_URL: "https://hooks.example.com/alert",
      ALERT_EMAILS: "ops@example.com",
      HEARTBEAT_URL: "https://hc.example.com/ping/abc",
    },
  });
  // Backups need a real Postgres to run, but the alerts only read their records.
  (t.app.ctx.env as { BACKUPS: string }).BACKUPS = "on";
});
afterAll(() => t.close());

const scrape = (token?: string) => t.app.inject({ url: "/internal/metrics", headers: token ? { authorization: `Bearer ${token}` } : {} });

describe("metrics", () => {
  it("needs the token, and reports requests by route pattern, never real paths", async () => {
    const s = await signUp(t.app);
    await s.c.get("/projects/prj_secret_id_123");
    expect((await scrape()).statusCode).toBe(401);
    expect((await scrape("wrong")).statusCode).toBe(401);
    const res = await scrape("metrics-test-token-123");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(res.body).toMatch(/pebblo_http_request_duration_seconds_count\{method="GET",route="\/api\/v1\/projects\/:id",status="4xx"\} 1/);
    expect(res.body).not.toContain("prj_secret_id_123");
    expect(res.body).toContain("pebblo_process_cpu_seconds_total");
    expect(res.body).toMatch(/pebblo_workspaces\{plan="\w+"\} \d+/);
    expect(res.body).toContain("pebblo_email_outbox_waiting 0");
  });

  it("counts published-site requests apart from the API", async () => {
    await t.app.inject({ url: "/", headers: { host: "nothing-here.localhost:4000" } });
    expect((await scrape("metrics-test-token-123")).body).toMatch(/pebblo_site_requests_total\{status="4xx"\} 1/);
  });

  it("knows private network addresses", () => {
    for (const ip of ["127.0.0.1", "::1", "::ffff:10.1.2.3", "172.18.0.5", "192.168.1.9", "fd12:3456::1"]) expect(isPrivateAddress(ip)).toBe(true);
    for (const ip of ["8.8.8.8", "172.32.0.1", "::ffff:203.0.113.5", undefined]) expect(isPrivateAddress(ip)).toBe(false);
  });
});

describe("job health", () => {
  it("records failures in a row and resets them on success", async () => {
    let fail = true;
    const job = { name: "test.flaky", every: 60_000, run: async () => { if (fail) throw new Error("upstream timeout"); } };
    for (let i = 0; i < 3; i++) await runJob(t.app.ctx, job);
    let [row] = (await t.db.select().from(jobLeases)).filter((j) => j.name === "test.flaky");
    expect(row).toMatchObject({ failures: 3, lastError: "upstream timeout" });
    fail = false;
    await runJob(t.app.ctx, job);
    [row] = (await t.db.select().from(jobLeases)).filter((j) => j.name === "test.flaky");
    expect(row!.failures).toBe(0);
    expect(row!.lastSuccessAt).toBeTruthy();
    expect((await scrape("metrics-test-token-123")).body).toMatch(/pebblo_job_runs_total\{job_name="test.flaky",result="failed"\} 3/);
  });
});

describe("alerts", () => {
  const webhookMessages = () => calls.filter((c) => c.url.startsWith("https://hooks.")).map((c) => JSON.parse(c.body!).text as string);

  it("tells people once when a problem starts, reminds later, and says when it is fixed", async () => {
    calls.length = 0;
    t.mailer.sent.length = 0;
    const now = new Date();
    // A failed backup and a broken store.
    await t.db.insert(dbBackups).values({ id: newId("bkp"), key: "backups/db/x", status: "failed", error: "pg_dump failed (1): connection refused", startedAt: now });
    brokenStorage = true;

    const first = await checkAndAlert(t.app.ctx, now);
    expect(first.opened.sort()).toEqual(["backup_failed", "storage_unreachable"]);
    expect(webhookMessages()).toHaveLength(2);
    expect(webhookMessages().join("\n")).toContain("The last database backup failed");
    expect(t.mailer.sent.filter((m) => m.to === "ops@example.com")).toHaveLength(2);
    expect(calls.some((c) => c.url === "https://hc.example.com/ping/abc")).toBe(true);

    // A minute later: still broken, nobody is told again.
    calls.length = 0;
    const second = await checkAndAlert(t.app.ctx, new Date(now.getTime() + 60_000));
    expect(second.opened).toEqual([]);
    expect(webhookMessages()).toHaveLength(0);

    // Six hours later: a reminder.
    const later = await checkAndAlert(t.app.ctx, new Date(now.getTime() + 6 * 3_600_000 + 1));
    expect(later.reminded.sort()).toEqual(["backup_failed", "storage_unreachable"]);
    expect(webhookMessages()[0]).toContain("still happening");

    // Fixed: storage answers again and a backup works.
    calls.length = 0;
    brokenStorage = false;
    await t.db.insert(dbBackups).values({ id: newId("bkp"), key: "backups/db/y", status: "ok", startedAt: new Date(now.getTime() + 7 * 3_600_000) });
    const fixed = await checkAndAlert(t.app.ctx, new Date(now.getTime() + 7 * 3_600_000 + 1));
    expect(fixed.resolved.sort()).toEqual(["backup_failed", "storage_unreachable"]);
    expect(webhookMessages().every((m) => m.startsWith("✅"))).toBe(true);
    expect((await t.db.select().from(alertState)).every((a) => !a.firing)).toBe(true);
  });

  it("notices emails that were given up, jobs failing in a row, and stalled jobs", async () => {
    const s = await signUp(t.app);
    const old = new Date(Date.now() - 40 * 60_000);
    await t.db.insert(emailOutbox).values([
      { id: newId("eml"), workspaceId: s.user.workspaceId, kind: "receipt", key: "inv1", payload: {} as never, attempts: 5 },
      { id: newId("eml"), workspaceId: s.user.workspaceId, kind: "receipt", key: "inv2", payload: {} as never, attempts: 1, createdAt: old },
    ]);
    await t.db.insert(jobLeases).values({ name: "billing", holder: "x", until: new Date(0), failures: 4, lastError: "SMTP 535 auth failed", lastSuccessAt: new Date(Date.now() - 2 * 3_600_000) });
    const r = await checkAndAlert(t.app.ctx);
    expect(r.opened).toEqual(expect.arrayContaining(["email_given_up", "email_backlog", "job_failing:billing", "job_stalled:billing"]));
    t.app.ctx.metrics.refresh();
    expect((await scrape("metrics-test-token-123")).body).toMatch(/pebblo_alert_firing\{alert="email_given_up"\} 1/);
  });
});
