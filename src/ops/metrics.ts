import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";

/** Numbers read from the database at scrape time (shared by every server, so equal on each). */
export type Snapshot = {
  outboxWaiting: number;
  outboxGivenUp: number;
  scansRunning: number;
  lastBackupAt: number | null;
  publishedSites: number;
  plans: Record<string, number>;
  jobs: { name: string; lastSuccessAt: number | null; failures: number }[];
  alerts: { key: string; firing: boolean }[];
};

const rows = <T>(r: unknown) => (r as { rows: T[] }).rows;

export async function readSnapshot(db: Db): Promise<Snapshot> {
  const [counts] = rows<Record<string, string | null>>(
    await db.execute(sql`select
      (select count(*) from email_outbox where sent_at is null and attempts < 5) as outbox_waiting,
      (select count(*) from email_outbox where sent_at is null and attempts >= 5) as outbox_given_up,
      (select count(*) from scans where status = 'running') as scans_running,
      (select extract(epoch from max(started_at)) from db_backups where status = 'ok') as last_backup,
      (select count(*) from sites where live_deploy_id is not null) as published_sites`),
  );
  const plans = rows<{ plan: string; n: string }>(await db.execute(sql`select plan, count(*) as n from subscriptions group by plan`));
  const jobs = rows<{ name: string; last_success: string | null; failures: number }>(
    await db.execute(sql`select name, extract(epoch from last_success_at) as last_success, failures from job_leases`),
  );
  const alerts = rows<{ key: string; firing: boolean }>(await db.execute(sql`select key, firing from alert_state`));
  const n = (v: string | null | undefined) => Number(v ?? 0);
  return {
    outboxWaiting: n(counts?.outbox_waiting),
    outboxGivenUp: n(counts?.outbox_given_up),
    scansRunning: n(counts?.scans_running),
    lastBackupAt: counts?.last_backup ? Number(counts.last_backup) : null,
    publishedSites: n(counts?.published_sites),
    plans: Object.fromEntries(plans.map((p) => [p.plan, n(p.n)])),
    jobs: jobs.map((j) => ({ name: j.name, lastSuccessAt: j.last_success ? Number(j.last_success) : null, failures: j.failures })),
    alerts,
  };
}

export type Metrics = ReturnType<typeof createMetrics>;

/** One registry per app, so tests (and several apps in one process) do not share counters. */
export function createMetrics(db: Db) {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry, prefix: "pebblo_" });

  // Labels never use "job" or "instance": Prometheus sets those itself for each scrape target.
  const http = new Histogram({
    name: "pebblo_http_request_duration_seconds",
    help: "API request time, by route pattern (never the actual path, so no ids or emails).",
    labelNames: ["method", "route", "status"],
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [registry],
  });
  const siteRequests = new Counter({ name: "pebblo_site_requests_total", help: "Requests to published sites.", labelNames: ["status"], registers: [registry] });
  const jobRuns = new Counter({ name: "pebblo_job_runs_total", help: "Background job runs on this server.", labelNames: ["job_name", "result"], registers: [registry] });
  const jobDuration = new Histogram({ name: "pebblo_job_duration_seconds", help: "Background job run time.", labelNames: ["job_name"], buckets: [0.1, 0.5, 1, 5, 15, 60, 300, 900], registers: [registry] });
  const errorsReported = new Counter({ name: "pebblo_errors_reported_total", help: "Unexpected errors (also sent to Sentry when set up).", registers: [registry] });

  // Read from the database at most every 15 seconds, however often Prometheus scrapes.
  let cached: { at: number; snap: Promise<Snapshot> } | null = null;
  const snapshot = () => {
    if (!cached || Date.now() - cached.at > 15_000) cached = { at: Date.now(), snap: readSnapshot(db) };
    return cached.snap;
  };
  const gauge = (name: string, help: string, labelNames: string[], fill: (g: Gauge, s: Snapshot) => void) =>
    new Gauge({
      name,
      help,
      labelNames,
      registers: [registry],
      async collect() {
        this.reset();
        fill(this, await snapshot());
      },
    });
  gauge("pebblo_email_outbox_waiting", "Billing and alert emails waiting to be sent.", [], (g, s) => g.set(s.outboxWaiting));
  gauge("pebblo_email_outbox_given_up", "Emails that failed 5 times and will not be retried.", [], (g, s) => g.set(s.outboxGivenUp));
  gauge("pebblo_scans_running", "Launch Checks running now.", [], (g, s) => g.set(s.scansRunning));
  gauge("pebblo_db_backup_last_success_timestamp_seconds", "When the last good database backup started (0: never).", [], (g, s) => g.set(s.lastBackupAt ?? 0));
  gauge("pebblo_published_sites", "Sites that are live.", [], (g, s) => g.set(s.publishedSites));
  gauge("pebblo_workspaces", "Workspaces by plan.", ["plan"], (g, s) => Object.entries(s.plans).forEach(([plan, n]) => g.set({ plan }, n)));
  gauge("pebblo_job_last_success_timestamp_seconds", "When each background job last finished well, on any server.", ["job_name"], (g, s) =>
    s.jobs.forEach((j) => g.set({ job_name: j.name }, j.lastSuccessAt ?? 0)),
  );
  gauge("pebblo_job_consecutive_failures", "Failed runs in a row, per background job, on any server.", ["job_name"], (g, s) => s.jobs.forEach((j) => g.set({ job_name: j.name }, j.failures)));
  gauge("pebblo_alert_firing", "Built-in alerts: 1 while firing.", ["alert"], (g, s) => s.alerts.forEach((a) => g.set({ alert: a.key }, a.firing ? 1 : 0)));

  return {
    registry,
    observeRequest(method: string, route: string, statusCode: number, seconds: number) {
      http.observe({ method, route, status: `${Math.floor(statusCode / 100)}xx` }, seconds);
    },
    siteRequest: (statusCode: number) => siteRequests.inc({ status: `${Math.floor(statusCode / 100)}xx` }),
    jobRun(job: string, ok: boolean, seconds: number) {
      jobRuns.inc({ job_name: job, result: ok ? "ok" : "failed" });
      jobDuration.observe({ job_name: job }, seconds);
    },
    errorReported: () => errorsReported.inc(),
    /** Forget the cached database numbers (tests). */
    refresh: () => void (cached = null),
  };
}
