import type { AppContext } from "../plugins/context.ts";
import { runDue } from "../modules/scans/schedule.ts";
import { recoverInterrupted } from "../modules/scans/service.ts";
import { runBillingJobs } from "../modules/billing/notices.ts";
import { collectGarbage } from "../modules/sites/files.ts";
import { processPendingImages } from "../modules/sites/images.ts";
import { eq, sql } from "drizzle-orm";
import { jobLeases } from "../db/schema/index.ts";
import { withLease } from "./lease.ts";
import { JOB_INTERVALS } from "./intervals.ts";
import { sendAnnouncements } from "../modules/admin/extra.ts";
import { checkAndAlert } from "../ops/alerts.ts";
import { supportJobs } from "../modules/support/service.ts";
import { pruneNotifications } from "../modules/notifications/service.ts";
import { backupIfDue, backupStorage } from "../ops/backup.ts";

/** Background jobs, each run by one server per tick. Each job is safe to run late or twice. */
export const JOBS: { name: string; every: number; run: (ctx: AppContext) => Promise<unknown> }[] = [
  // Built-in alerts (failed backups, failing jobs, stuck emails...), then the heartbeat ping.
  { name: "alerts.check", every: JOB_INTERVALS["alerts.check"]!, run: (ctx) => checkAndAlert(ctx) },
  // Checks cut off by a crash or redeploy are marked failed and the scan given back.
  { name: "scans.recover", every: JOB_INTERVALS["scans.recover"]!, run: (ctx) => recoverInterrupted(ctx.db) },
  // Weekly re-scans that are due.
  { name: "scans.schedule", every: JOB_INTERVALS["scans.schedule"]!, run: (ctx) => runDue(ctx) },
  // Ended periods, renewal reminders and queued emails.
  { name: "billing", every: JOB_INTERVALS["billing"]!, run: (ctx) => runBillingJobs(ctx) },
  // Support messages the mail provider did not take, and attachments never sent.
  { name: "support", every: JOB_INTERVALS["support"]!, run: (ctx) => supportJobs(ctx) },
  // Admin announcements, a batch a minute.
  { name: "announcements", every: JOB_INTERVALS["announcements"]!, run: (ctx) => sendAnnouncements(ctx) },
  // WebP versions of images stored before resizing existed (a batch every 10 minutes).
  { name: "images.backfill", every: JOB_INTERVALS["images.backfill"]!, run: (ctx) => processPendingImages(ctx) },
  // Encrypted database backup when the last one is older than BACKUP_EVERY_HOURS (checked hourly).
  {
    name: "db.backup",
    every: JOB_INTERVALS["db.backup"]!,
    run: async (ctx) => {
      if (ctx.env.BACKUPS !== "on") return;
      const key = await backupIfDue({ db: ctx.db, env: ctx.env, storage: backupStorage(ctx.env) });
      if (key) ctx.log.info({ key }, "Database backed up");
    },
  },
  // Stored files nothing uses any more.
  { name: "storage.gc", every: JOB_INTERVALS["storage.gc"]!, run: (ctx) => collectGarbage(ctx) },
  // Bell notifications older than 90 days.
  { name: "notifications.prune", every: JOB_INTERVALS["notifications.prune"]!, run: (ctx) => pruneNotifications(ctx.db) },
];

/**
 * Runs one job if this server gets its lease, and records the outcome in job_leases (shared by every server):
 * last success, failures in a row and the last error, for metrics and alerts.
 */
export async function runJob(ctx: AppContext, job: (typeof JOBS)[number]) {
  const started = performance.now();
  let failure: unknown;
  const ran = await withLease(ctx.db, job.name, Math.max(job.every, 10 * 60_000), async () => {
    try {
      await job.run(ctx);
    } catch (e) {
      failure = e;
    }
  });
  if (!ran) return false;
  const seconds = (performance.now() - started) / 1000;
  ctx.metrics.jobRun(job.name, !failure, seconds);
  const now = new Date();
  if (failure) {
    ctx.log.error({ err: failure, job: job.name }, "Background job failed");
    ctx.errors.capture(failure, { job: job.name });
    await ctx.db
      .update(jobLeases)
      .set({ lastFailureAt: now, failures: sql`${jobLeases.failures} + 1`, lastError: String((failure as Error)?.message ?? failure).slice(0, 500) })
      .where(eq(jobLeases.name, job.name));
  } else {
    await ctx.db.update(jobLeases).set({ lastSuccessAt: now, failures: 0 }).where(eq(jobLeases.name, job.name));
  }
  return true;
}

/** Starts every job on its interval. Returns a function that stops them. */
export function startScheduler(ctx: AppContext) {
  const timers = JOBS.map((job) => {
    const tick = () => void runJob(ctx, job).catch((e) => ctx.log.error({ err: e, job: job.name }, "Could not record a job run"));
    const timer = setInterval(tick, job.every);
    timer.unref();
    return timer;
  });
  return () => timers.forEach(clearInterval);
}
