import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { STATUS_COMPONENTS, statusDays, statusIncidents, statusUpdates, type StatusComponent } from "../../db/schema/index.ts";
import type { AppContext } from "../../plugins/context.ts";
import type { Firing } from "../../ops/alerts.ts";
import { newId } from "../../lib/ids.ts";
import { notFound } from "../../lib/errors.ts";

export type Health = "up" | "degraded" | "down";
type Impact = "minor" | "major" | "critical";
type IncidentStatus = "investigating" | "identified" | "monitoring" | "resolved";

export const COMPONENT_NAMES: Record<StatusComponent, string> = {
  app: "Dashboard and API",
  builder: "AI builder",
  checks: "Launch Check",
  sites: "Published apps",
  email: "Email",
  billing: "Billing",
};
const DAYS = 90;
const MIN = 60_000;
const rank: Record<Health, number> = { up: 0, degraded: 1, down: 2 };
const worst = (a: Health, b: Health): Health => (rank[b] > rank[a] ? b : a);
const dayOf = (d: Date) => d.toISOString().slice(0, 10);

/**
 * What each part of the service looks like this minute, from the alert checks plus the AI builder's
 * recent runs. Only problems people would notice count: an internal job failing is the alerts' business.
 */
export async function currentHealth(ctx: AppContext, firing: Firing[], now = new Date()): Promise<Record<StatusComponent, Health>> {
  const h = Object.fromEntries(STATUS_COMPONENTS.map((c) => [c, "up"])) as Record<StatusComponent, Health>;
  const keys = new Set(firing.map((f) => f.key));
  if (keys.has("storage_unreachable")) {
    h.sites = "down";
    h.builder = "degraded";
  }
  if (keys.has("scans_stuck") || keys.has("job_failing:scans.schedule") || keys.has("job_failing:scans.recover")) h.checks = "degraded";
  if (keys.has("email_backlog") || keys.has("email_given_up")) h.email = "degraded";
  if (keys.has("job_failing:billing")) h.billing = "degraded";

  // AI builder: most runs in the last 15 minutes failing (at least 3) is an outage; a third, degraded.
  const [ai] = (
    (await ctx.db.execute(sql`select count(*) filter (where status = 'failed') as failed, count(*) as total
      from ai_runs where created_at > ${new Date(now.getTime() - 15 * MIN).toISOString()} and status <> 'running'`)) as unknown as { rows: { failed: string; total: string }[] }
  ).rows;
  const failed = Number(ai?.failed ?? 0);
  const total = Number(ai?.total ?? 0);
  if (failed >= 3 && failed / total > 0.5) h.builder = "down";
  else if (failed >= 2 && failed / total > 0.33) h.builder = worst(h.builder, "degraded");
  return h;
}

/** Adds this minute to each part's daily tally. Called by the one server running the alerts job. */
export async function recordHealth(ctx: AppContext, health: Record<StatusComponent, Health>, now = new Date()) {
  const day = dayOf(now);
  for (const component of STATUS_COMPONENTS) {
    const state = health[component];
    await ctx.db
      .insert(statusDays)
      .values({ component, day, up: state === "up" ? 1 : 0, degraded: state === "degraded" ? 1 : 0, down: state === "down" ? 1 : 0, firstAt: now, lastAt: now, latest: state })
      .onConflictDoUpdate({
        target: [statusDays.component, statusDays.day],
        set: {
          [state]: sql`${statusDays[state]} + 1`,
          lastAt: now,
          latest: state,
        },
      });
  }
}

const impactHealth: Record<Impact, Health> = { minor: "degraded", major: "degraded", critical: "down" };

/** Everything the public status page shows. */
export async function publicStatus(ctx: AppContext, now = new Date()) {
  const since = dayOf(new Date(now.getTime() - (DAYS - 1) * 86_400_000));
  const rows = await ctx.db.select().from(statusDays).where(gte(statusDays.day, since));
  // Recording started at the first sample we hold; before that there is no data, not downtime.
  const startedAt = rows.reduce<number | null>((m, r) => (m === null || r.firstAt.getTime() < m ? r.firstAt.getTime() : m), null);

  const incidents = await ctx.db
    .select()
    .from(statusIncidents)
    .where(or(isNull(statusIncidents.resolvedAt), gte(statusIncidents.createdAt, new Date(now.getTime() - DAYS * 86_400_000))))
    .orderBy(desc(statusIncidents.createdAt))
    .limit(50);
  const updates = incidents.length
    ? await ctx.db.select().from(statusUpdates).where(inArray(statusUpdates.incidentId, incidents.map((i) => i.id))).orderBy(desc(statusUpdates.createdAt))
    : [];
  const open = incidents.filter((i) => !i.resolvedAt);

  const components = STATUS_COMPONENTS.map((id) => {
    const mine = new Map(rows.filter((r) => r.component === id).map((r) => [r.day, r]));
    let upMinutes = 0;
    let expected = 0;
    const days = Array.from({ length: DAYS }, (_, i) => {
      const date = dayOf(new Date(now.getTime() - (DAYS - 1 - i) * 86_400_000));
      const start = Date.parse(`${date}T00:00:00Z`);
      const from = Math.max(start, startedAt ?? Infinity);
      const to = Math.min(start + 86_400_000, now.getTime());
      const minutes = Math.max(0, Math.floor((to - from) / MIN));
      const r = mine.get(date);
      if (!minutes && !r) return { date, uptime: null as number | null, worst: null as Health | null, minutes: { up: 0, degraded: 0, down: 0 } };
      const up = r?.up ?? 0;
      const degraded = r?.degraded ?? 0;
      const recorded = up + degraded + (r?.down ?? 0);
      // Minutes nobody recorded: the service (or its background jobs) was not running. Allow a couple for clock edges.
      const missing = Math.max(0, minutes - recorded - 2);
      const down = (r?.down ?? 0) + missing;
      const total = up + degraded + down;
      upMinutes += up + degraded;
      expected += total;
      const dayWorst: Health = down > 0 ? "down" : degraded > 0 ? "degraded" : "up";
      return { date, uptime: total ? (up + degraded) / total : null, worst: total ? dayWorst : null, minutes: { up, degraded, down } };
    });
    // Mark days an incident touched this part, even when the automatic checks saw nothing.
    for (const inc of incidents.filter((x) => x.components.includes(id))) {
      const end = inc.resolvedAt ?? now;
      for (const d of days) {
        const s = Date.parse(`${d.date}T00:00:00Z`);
        if (inc.createdAt.getTime() < s + 86_400_000 && end.getTime() >= s) d.worst = worst(d.worst ?? "up", impactHealth[inc.impact]);
      }
    }
    const today = mine.get(dayOf(now));
    const fresh = today && now.getTime() - today.lastAt.getTime() < 5 * MIN;
    let status: Health = fresh ? today.latest : "up";
    for (const inc of open.filter((x) => x.components.includes(id))) status = worst(status, impactHealth[inc.impact]);
    return { id, name: COMPONENT_NAMES[id], status, uptime: expected ? upMinutes / expected : null, days };
  });

  const overall = components.reduce<Health>((w, c) => worst(w, c.status), "up");
  const toDto = (i: (typeof incidents)[number]) => ({
    id: i.id,
    title: i.title,
    impact: i.impact,
    status: i.status,
    components: i.components,
    createdAt: i.createdAt.toISOString(),
    resolvedAt: i.resolvedAt?.toISOString() ?? null,
    updates: updates.filter((u) => u.incidentId === i.id).map((u) => ({ id: u.id, status: u.status, body: u.body, createdAt: u.createdAt.toISOString() })),
  });
  return {
    overall,
    updatedAt: now.toISOString(),
    components,
    active: open.map(toDto),
    past: incidents.filter((i) => i.resolvedAt).map(toDto),
  };
}

export async function createIncident(
  ctx: AppContext,
  userId: string,
  input: { title: string; impact: Impact; status: Exclude<IncidentStatus, "resolved">; components: StatusComponent[]; message: string },
) {
  const id = newId("inc");
  const now = new Date();
  await ctx.db.transaction(async (tx) => {
    await tx.insert(statusIncidents).values({ id, title: input.title, impact: input.impact, status: input.status, components: input.components, createdBy: userId, createdAt: now });
    await tx.insert(statusUpdates).values({ id: newId("upd"), incidentId: id, status: input.status, body: input.message, createdAt: now });
  });
  ctx.log.info({ incident: id, impact: input.impact }, "Status incident opened");
  return id;
}

export async function addUpdate(
  ctx: AppContext,
  incidentId: string,
  input: { status: IncidentStatus; message: string; impact?: Impact; components?: StatusComponent[] },
) {
  const [inc] = await ctx.db.select().from(statusIncidents).where(eq(statusIncidents.id, incidentId)).limit(1);
  if (!inc) throw notFound("That incident");
  const now = new Date();
  await ctx.db.transaction(async (tx) => {
    await tx.insert(statusUpdates).values({ id: newId("upd"), incidentId, status: input.status, body: input.message, createdAt: now });
    await tx
      .update(statusIncidents)
      .set({
        status: input.status,
        ...(input.impact ? { impact: input.impact } : {}),
        ...(input.components ? { components: input.components } : {}),
        // Resolving closes it; a later update re-opens it.
        resolvedAt: input.status === "resolved" ? (inc.resolvedAt ?? now) : null,
      })
      .where(and(eq(statusIncidents.id, incidentId)));
  });
}

export async function deleteIncident(ctx: AppContext, incidentId: string) {
  const gone = await ctx.db.delete(statusIncidents).where(eq(statusIncidents.id, incidentId)).returning({ id: statusIncidents.id });
  if (!gone.length) throw notFound("That incident");
}
