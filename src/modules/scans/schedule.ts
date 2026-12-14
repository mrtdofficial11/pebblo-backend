import { and, eq, lte } from "drizzle-orm";
import type { Db } from "../../db/client.ts";
import { memberships, rescanSchedules, users } from "../../db/schema/index.ts";
import { limitReached } from "../../lib/errors.ts";
import type { AppContext } from "../../plugins/context.ts";
import { getSubscription } from "../billing/service.ts";
import * as projectsService from "../projects/service.ts";
import * as scansService from "./service.ts";

type Row = typeof rescanSchedules.$inferSelect;
const dto = (r: Pick<Row, "projectId" | "enabled" | "weekday" | "alertOnDrop">) => ({ projectId: r.projectId, enabled: r.enabled, weekday: r.weekday, alertOnDrop: r.alertOnDrop });
const off = (projectId: string) => ({ projectId, enabled: false, weekday: 1, alertOnDrop: true });

/** Minutes the time zone is ahead of UTC at that moment. */
function offsetMinutes(timeZone: string, at: number) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(at))
      .map((x) => [x.type, x.value]),
  );
  return (Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!) - at) / 60_000;
}

/** The next 9:00 on `weekday` in `timeZone`, strictly after `from`. */
export function nextRunAt(weekday: number, timeZone: string, from = new Date()): Date {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit" });
  for (let add = 0; add <= 8; add++) {
    const probe = new Date(from.getTime() + add * 86_400_000);
    const p = Object.fromEntries(fmt.formatToParts(probe).map((x) => [x.type, x.value]));
    if (days.indexOf(p.weekday!) !== weekday) continue;
    const local = Date.UTC(+p.year!, +p.month! - 1, +p.day!, 9, 0, 0);
    const at = new Date(local - offsetMinutes(timeZone, local) * 60_000);
    if (at > from) return at;
  }
  throw new Error("Could not compute the next run");
}

async function ownerTimeZone(db: Db, workspaceId: string) {
  const [r] = await db
    .select({ tz: users.timeZone })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.role, "owner")))
    .limit(1);
  return r?.tz ?? "Asia/Kolkata";
}

export async function list(db: Db, workspaceId: string) {
  return (await db.select().from(rescanSchedules).where(eq(rescanSchedules.workspaceId, workspaceId))).map(dto);
}

export async function get(db: Db, workspaceId: string, projectId: string) {
  const p = await projectsService.get(db, workspaceId, projectId);
  const [r] = await db.select().from(rescanSchedules).where(eq(rescanSchedules.projectId, p.id)).limit(1);
  return r ? dto(r) : off(p.id);
}

export async function save(db: Db, workspaceId: string, projectId: string, v: { enabled: boolean; weekday: number; alertOnDrop: boolean }) {
  const p = await projectsService.get(db, workspaceId, projectId);
  const sub = await getSubscription(db, workspaceId);
  if (v.enabled && sub.plan !== "pro" && sub.plan !== "agency") throw limitReached("Weekly re-scans are part of the Pro and Agency plans.");
  const next = v.enabled ? nextRunAt(v.weekday, await ownerTimeZone(db, workspaceId)) : null;
  const values = { ...v, nextRunAt: next, updatedAt: new Date() };
  await db.insert(rescanSchedules).values({ projectId: p.id, workspaceId, ...values }).onConflictDoUpdate({ target: rescanSchedules.projectId, set: values });
  return dto({ projectId: p.id, ...v });
}

/**
 * Starts every scheduled scan that is due. Called every few minutes by the server.
 * A failed start (no code, plan downgraded) moves the schedule on a week rather than retrying all day.
 */
export async function runDue(ctx: AppContext, now = new Date()) {
  const due = await ctx.db.select().from(rescanSchedules).where(and(eq(rescanSchedules.enabled, true), lte(rescanSchedules.nextRunAt, now)));
  let started = 0;
  for (const s of due) {
    const tz = await ownerTimeZone(ctx.db, s.workspaceId);
    await ctx.db.update(rescanSchedules).set({ nextRunAt: nextRunAt(s.weekday, tz, now) }).where(eq(rescanSchedules.projectId, s.projectId));
    try {
      const sub = await getSubscription(ctx.db, s.workspaceId);
      if (sub.plan !== "pro" && sub.plan !== "agency") continue;
      await scansService.start(ctx, s.workspaceId, s.projectId, null, "scheduled");
      started++;
    } catch (e) {
      ctx.log.warn({ err: e, projectId: s.projectId }, "Scheduled Launch Check did not start");
    }
  }
  return started;
}
