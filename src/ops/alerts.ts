import { eq, sql } from "drizzle-orm";
import { alertState } from "../db/schema/index.ts";
import type { AppContext } from "../plugins/context.ts";
import { JOB_INTERVALS } from "../jobs/intervals.ts";
import { currentHealth, recordHealth } from "../modules/status/service.ts";

export type Firing = { key: string; summary: string };
const rows = <T>(r: unknown) => (r as { rows: T[] }).rows;
const minutes = (ms: number) => Math.round(ms / 60_000);

/** Every check, in plain words. Each returns the problems it sees now. */
export async function runChecks(ctx: AppContext, now = new Date()): Promise<Firing[]> {
  const out: Firing[] = [];
  const { db, env } = ctx;

  if (env.BACKUPS === "on") {
    const [b] = rows<{ last_ok: string | null; newest_status: string | null; newest_error: string | null; first: string | null }>(
      await db.execute(sql`select
        (select max(started_at) from db_backups where status = 'ok') as last_ok,
        (select status from db_backups order by started_at desc limit 1) as newest_status,
        (select error from db_backups order by started_at desc limit 1) as newest_error,
        (select min(started_at) from db_backups) as first`),
    );
    const limit = (2 * env.BACKUP_EVERY_HOURS + 1) * 3_600_000;
    if (b?.newest_status === "failed") out.push({ key: "backup_failed", summary: `The last database backup failed: ${b.newest_error ?? "unknown error"}` });
    const since = b?.last_ok ?? b?.first;
    if (since && now.getTime() - new Date(since).getTime() > limit) {
      out.push({ key: "backup_stale", summary: b?.last_ok ? `No good database backup for ${Math.round((now.getTime() - new Date(b.last_ok).getTime()) / 3_600_000)} hours.` : "No database backup has worked yet." });
    }
  }

  const jobs = rows<{ name: string; last_success: string | null; failures: number; last_error: string | null }>(
    await db.execute(sql`select name, last_success_at as last_success, failures, last_error from job_leases`),
  );
  for (const j of jobs) {
    const every = JOB_INTERVALS[j.name];
    if (!every) continue;
    if (j.failures >= 3) out.push({ key: `job_failing:${j.name}`, summary: `Background job "${j.name}" failed ${j.failures} times in a row: ${j.last_error ?? "unknown error"}` });
    const stalledAfter = Math.max(3 * every, 30 * 60_000);
    const lastGood = j.last_success ? new Date(j.last_success).getTime() : null;
    if (lastGood && now.getTime() - lastGood > stalledAfter) {
      out.push({ key: `job_stalled:${j.name}`, summary: `Background job "${j.name}" has not finished well for ${minutes(now.getTime() - lastGood)} minutes.` });
    }
  }

  const [m] = rows<{ given_up: string; stuck: string; scans_stuck: string }>(
    await db.execute(sql`select
      (select count(*) from email_outbox where sent_at is null and attempts >= 5 and created_at > ${new Date(now.getTime() - 7 * 86_400_000).toISOString()}) as given_up,
      (select count(*) from email_outbox where sent_at is null and attempts < 5 and created_at < ${new Date(now.getTime() - 30 * 60_000).toISOString()}) as stuck,
      (select count(*) from scans where status = 'running' and heartbeat_at < ${new Date(now.getTime() - 10 * 60_000).toISOString()}) as scans_stuck`),
  );
  if (Number(m?.given_up)) out.push({ key: "email_given_up", summary: `${m!.given_up} billing or alert email(s) failed 5 times and were given up this week. Check the mail provider.` });
  const [sup] = rows<{ waiting: string }>(
    await db.execute(sql`select count(*) as waiting from support_tickets where sent_at is null and created_at < ${new Date(now.getTime() - 30 * 60_000).toISOString()} and created_at > ${new Date(now.getTime() - 7 * 86_400_000).toISOString()}`),
  );
  if (Number(sup?.waiting)) out.push({ key: "support_undelivered", summary: `${sup!.waiting} support message(s) from customers have not reached the support inbox. Check SUPPORT_EMAIL and the mail provider.` });
  if (Number(m?.stuck)) out.push({ key: "email_backlog", summary: `${m!.stuck} email(s) have waited over 30 minutes to be sent.` });
  if (Number(m?.scans_stuck)) out.push({ key: "scans_stuck", summary: `${m!.scans_stuck} Launch Check(s) stopped reporting progress over 10 minutes ago and were not cleaned up.` });

  try {
    await ctx.storage.get("health/probe");
  } catch (e) {
    out.push({ key: "storage_unreachable", summary: `File storage is not answering: ${(e as Error).message.slice(0, 200)}` });
  }
  return out;
}

/** Sends one message to the webhook (Slack, Discord, or anything taking JSON) and the alert emails. */
async function notify(ctx: AppContext, subject: string, text: string) {
  const { env } = ctx;
  const sends: Promise<unknown>[] = [];
  if (env.ALERT_WEBHOOK_URL) {
    sends.push(
      ctx
        .fetch(env.ALERT_WEBHOOK_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          // Slack reads `text`, Discord reads `content`.
          body: JSON.stringify({ text: `${subject}\n${text}`, content: `**${subject}**\n${text}` }),
          signal: AbortSignal.timeout(10_000),
        })
        .then((r) => {
          if (!r.ok) throw new Error(`alert webhook answered ${r.status}`);
        }),
    );
  }
  for (const to of env.ALERT_EMAILS) sends.push(ctx.mailer.send({ to, subject, text, tag: "alert" }));
  const results = await Promise.allSettled(sends);
  for (const r of results) if (r.status === "rejected") ctx.log.error({ err: r.reason }, "Could not send an alert");
}

const name = (env: AppContext["env"]) => `Pebblo${env.SENTRY_ENVIRONMENT && env.SENTRY_ENVIRONMENT !== "production" ? ` (${env.SENTRY_ENVIRONMENT})` : ""}`;

/**
 * Runs the checks and tells people about changes: a new problem at once, a continuing one every
 * ALERT_REPEAT_HOURS, and when it is fixed. Then pings HEARTBEAT_URL, so an outside service notices
 * if this stops running at all.
 */
export async function checkAndAlert(ctx: AppContext, now = new Date()) {
  const firing = await runChecks(ctx, now);
  // The status page's uptime record: one sample a minute, written by whichever server runs this job.
  await recordHealth(ctx, await currentHealth(ctx, firing, now), now);
  const known = new Map((await ctx.db.select().from(alertState)).map((a) => [a.key, a]));
  const repeat = ctx.env.ALERT_REPEAT_HOURS * 3_600_000;
  const opened: Firing[] = [];
  const reminded: Firing[] = [];

  for (const f of firing) {
    const prev = known.get(f.key);
    if (!prev?.firing) {
      opened.push(f);
      await ctx.db
        .insert(alertState)
        .values({ key: f.key, firing: true, summary: f.summary, since: now, notifiedAt: now })
        .onConflictDoUpdate({ target: alertState.key, set: { firing: true, summary: f.summary, since: now, notifiedAt: now } });
    } else if (!prev.notifiedAt || now.getTime() - prev.notifiedAt.getTime() >= repeat) {
      reminded.push(f);
      await ctx.db.update(alertState).set({ summary: f.summary, notifiedAt: now }).where(eq(alertState.key, f.key));
    } else if (prev.summary !== f.summary) {
      await ctx.db.update(alertState).set({ summary: f.summary }).where(eq(alertState.key, f.key));
    }
  }
  const now_ = new Set(firing.map((f) => f.key));
  const resolved = [...known.values()].filter((a) => a.firing && !now_.has(a.key));
  for (const a of resolved) await ctx.db.update(alertState).set({ firing: false, since: now }).where(eq(alertState.key, a.key));

  const app = name(ctx.env);
  for (const f of opened) await notify(ctx, `🔴 ${app}: ${f.summary.split(":")[0]!.slice(0, 120)}`, f.summary);
  for (const f of reminded) await notify(ctx, `🔴 ${app}, still happening: ${f.summary.split(":")[0]!.slice(0, 100)}`, f.summary);
  for (const a of resolved) {
    const minutesOn = minutes(now.getTime() - a.since.getTime());
    await notify(ctx, `✅ ${app}, fixed: ${a.summary.split(":")[0]!.slice(0, 120)}`, `Resolved after ${minutesOn} minute(s). It was: ${a.summary}`);
  }

  if (ctx.env.HEARTBEAT_URL) {
    await ctx
      .fetch(ctx.env.HEARTBEAT_URL, { method: "GET", signal: AbortSignal.timeout(10_000) })
      .catch((err) => ctx.log.warn({ err }, "Heartbeat ping failed"));
  }
  return { firing: firing.map((f) => f.key), opened: opened.map((f) => f.key), reminded: reminded.map((f) => f.key), resolved: resolved.map((a) => a.key) };
}
