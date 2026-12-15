/** How often each background job runs, in ms. Shared by the scheduler and the alerts (which spot stalled jobs). */
export const JOB_INTERVALS: Record<string, number> = {
  "alerts.check": 60_000,
  "scans.recover": 60_000,
  "scans.schedule": 5 * 60_000,
  billing: 5 * 60_000,
  support: 5 * 60_000,
  announcements: 60_000,
  "images.backfill": 10 * 60_000,
  "db.backup": 60 * 60_000,
  "storage.gc": 60 * 60_000,
  "notifications.prune": 24 * 60 * 60_000,
};
