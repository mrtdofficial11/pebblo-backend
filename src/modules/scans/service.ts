import { notifyMembers } from "../notifications/service.ts";
import { refreshFromRepo } from "../imports/service.ts";
import { and, asc, desc, eq, lt, ne } from "drizzle-orm";
import type { Db } from "../../db/client.ts";
import { activity, builderStates, findings, projects, rescanSchedules, scans } from "../../db/schema/index.ts";
import { dispatchSoon } from "../email/dispatch.ts";
import { enqueue as enqueueEmail } from "../email/outbox.ts";
import { badRequest, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { AppContext } from "../../plugins/context.ts";
import { refundScan, useScan } from "../billing/service.ts";
import * as projectsService from "../projects/service.ts";
import { categoryScores, countOpen, runChecks, scoreOf, type ScanFile } from "./engine/index.ts";

type ScanRow = typeof scans.$inferSelect;
type FindingRow = typeof findings.$inferSelect;

/** The `ScanRecord` shape the frontend reads. */
export function scanDto(s: ScanRow) {
  return {
    id: s.id,
    projectId: s.projectId,
    projectName: s.projectName,
    source: s.source,
    status: s.status,
    startedAt: s.startedAt.toISOString(),
    ...(s.finishedAt ? { finishedAt: s.finishedAt.toISOString(), durationSec: Math.max(1, Math.round((s.finishedAt.getTime() - s.startedAt.getTime()) / 1000)) } : {}),
    ...(s.score !== null ? { score: s.score } : {}),
    ...(s.counts ? { counts: s.counts } : {}),
    ...(s.categoryScores ? { categoryScores: s.categoryScores } : {}),
    ...(s.publicLink ? { publicLink: true } : {}),
  };
}

export function findingDto(f: FindingRow) {
  return {
    id: f.id,
    scanId: f.scanId,
    category: f.category,
    severity: f.severity,
    title: f.title,
    explanation: f.explanation,
    why: f.why,
    howToFix: f.howToFix,
    status: f.status,
    ...(f.file ? { file: f.file } : {}),
    ...(f.line !== null ? { line: f.line } : {}),
    ...(f.snippet ? { snippet: f.snippet } : {}),
    ...(f.ignoreReason ? { ignoreReason: f.ignoreReason } : {}),
  };
}

export async function list(db: Db, workspaceId: string) {
  return (await db.select().from(scans).where(eq(scans.workspaceId, workspaceId)).orderBy(desc(scans.startedAt)).limit(200)).map(scanDto);
}

async function getRow(db: Db, workspaceId: string, id: string) {
  const [s] = await db.select().from(scans).where(and(eq(scans.id, id), eq(scans.workspaceId, workspaceId))).limit(1);
  if (!s) throw notFound("Launch Check");
  return s;
}

export async function progress(db: Db, workspaceId: string, id: string) {
  const s = await getRow(db, workspaceId, id);
  return { scan: scanDto(s), progress: { done: s.progressDone, found: s.progressFound }, ...(s.error ? { error: s.error } : {}) };
}

export async function report(db: Db, workspaceId: string, id: string) {
  const s = await getRow(db, workspaceId, id);
  const rows = await db.select().from(findings).where(eq(findings.scanId, id)).orderBy(asc(findings.id));
  const history = await db
    .select()
    .from(scans)
    .where(and(eq(scans.projectId, s.projectId), eq(scans.status, "completed")))
    .orderBy(asc(scans.startedAt));
  return { scan: scanDto(s), findings: sortFindings(rows).map(findingDto), history: history.map(scanDto) };
}

const ORDER = { critical: 0, high: 1, medium: 2, low: 3 } as const;
const sortFindings = (rows: FindingRow[]) => [...rows].sort((a, b) => ORDER[a.severity] - ORDER[b.severity] || a.title.localeCompare(b.title));

/** The project's code as the builder saved it. Imports will add their files here too. */
async function projectFiles(db: Db, projectId: string): Promise<ScanFile[]> {
  const [row] = await db.select({ state: builderStates.state }).from(builderStates).where(eq(builderStates.projectId, projectId)).limit(1);
  const files = (row?.state as { files?: { path?: unknown; content?: unknown }[] } | undefined)?.files ?? [];
  return files.filter((f): f is ScanFile => typeof f.path === "string" && typeof f.content === "string");
}

/** Creates a running scan (counted against the plan) and queues it. Returns at once. */
export async function start(ctx: AppContext, workspaceId: string, projectId: string, userId: string | null, trigger: "manual" | "scheduled" = "manual") {
  const p = await projectsService.get(ctx.db, workspaceId, projectId);
  const files = await projectFiles(ctx.db, p.id);
  if (!files.length) throw badRequest("There is no code to check yet. Build the app in the builder first, then run a Launch Check.");
  const running = await ctx.db.select({ id: scans.id }).from(scans).where(and(eq(scans.projectId, p.id), eq(scans.status, "running"))).limit(1);
  if (running.length) throw badRequest("A Launch Check is already running on this project.");
  await useScan(ctx.db, workspaceId);
  const [row] = await ctx.db
    .insert(scans)
    .values({ id: newId("scan"), workspaceId, projectId: p.id, projectName: p.name, source: p.source, trigger, startedBy: userId })
    .returning();
  enqueue(ctx, row!.id);
  return scanDto(row!);
}

/*
 * ---------- Background runner ----------
 * A check runs on the server that started it. While it runs, that server updates its heartbeat every
 * 30 seconds, so any server can tell a check cut off by a crash or redeploy (no heartbeat for 2 minutes)
 * from one still running elsewhere.
 */

const HEARTBEAT_MS = 30_000;
export const STALE_AFTER_MS = 2 * 60_000;

const pending = new Set<Promise<void>>();

function enqueue(ctx: AppContext, scanId: string) {
  const job = new Promise<void>((resolve) => setImmediate(resolve)).then(() => execute(ctx, scanId));
  const tracked = job
    .catch((e) => {
      ctx.log.error({ err: e, scanId }, "Launch Check crashed");
      ctx.errors.capture(e, { scanId });
    }).finally(() => pending.delete(tracked));
  pending.add(tracked);
}

/** Resolves when every queued scan has finished. Used by tests and graceful shutdown. */
export async function whenIdle() {
  while (pending.size) await Promise.all([...pending]);
}

/** Checks whose server stopped updating them can never finish: mark them failed and give the scan back. */
export async function recoverInterrupted(db: Db, now = new Date()) {
  const stuck = await db
    .update(scans)
    .set({ status: "failed", error: "The server restarted during the check.", finishedAt: now })
    .where(and(eq(scans.status, "running"), lt(scans.heartbeatAt, new Date(now.getTime() - STALE_AFTER_MS))))
    .returning();
  for (const s of stuck) await refundScan(db, s.workspaceId);
  return stuck.length;
}

async function execute(ctx: AppContext, scanId: string) {
  const { db } = ctx;
  const [scan] = await db.select().from(scans).where(eq(scans.id, scanId)).limit(1);
  if (!scan) return;
  const beat = setInterval(() => {
    void db.update(scans).set({ heartbeatAt: new Date() }).where(and(eq(scans.id, scanId), eq(scans.status, "running"))).catch(() => {});
  }, HEARTBEAT_MS);
  beat.unref();
  try {
    const [project] = await db.select().from(projects).where(eq(projects.id, scan.projectId)).limit(1);
    if (!project) throw new Error("Project was deleted");
    // Imported from a repository: pull the latest code first, so merged fixes count.
    await refreshFromRepo(ctx, scan.projectId, scan.workspaceId);
    const files = await projectFiles(db, scan.projectId);
    const raw = await runChecks({ files, platform: project.platform }, async (done, found) => {
      await db.update(scans).set({ progressDone: done, progressFound: found }).where(eq(scans.id, scanId));
    });

    // Fixed and ignored findings carry over from the project's last completed scan.
    const [previous] = await db
      .select()
      .from(scans)
      .where(and(eq(scans.projectId, scan.projectId), eq(scans.status, "completed"), ne(scans.id, scanId)))
      .orderBy(desc(scans.startedAt))
      .limit(1);
    const before = previous ? await db.select().from(findings).where(eq(findings.scanId, previous.id)) : [];
    const carried = new Map(before.filter((f) => f.status === "ignored").map((f) => [f.fingerprint, f]));

    const rows = raw.map((f) => {
      const prev = carried.get(f.fingerprint);
      return {
        ...f,
        id: `${scanId}:${f.ruleKey}-${f.fingerprint.slice(0, 6)}`,
        scanId,
        workspaceId: scan.workspaceId,
        status: prev ? ("ignored" as const) : ("open" as const),
        ...(prev?.ignoreReason ? { ignoreReason: prev.ignoreReason } : {}),
      };
    });
    const score = scoreOf(rows);
    const counts = countOpen(rows);
    await db.transaction(async (tx) => {
      if (rows.length) await tx.insert(findings).values(rows);
      await tx
        .update(scans)
        .set({ status: "completed", score, counts, categoryScores: categoryScores(rows), filesScanned: files.length, progressDone: 8, progressFound: rows.length, finishedAt: new Date() })
        .where(and(eq(scans.id, scanId), eq(scans.status, "running")))
        .returning({ id: scans.id })
        .then((r) => {
          // Already marked failed as cut off (and the scan given back): keep it that way.
          if (!r.length) throw new Error("The check was marked as interrupted before it finished");
        });
      await tx
        .update(projects)
        .set({ latestScore: score, status: counts.critical > 0 ? "needs_attention" : project.status === "needs_attention" ? "draft" : project.status })
        .where(eq(projects.id, scan.projectId));
      const dropped = previous?.score != null && score < previous.score;
      await tx.insert(activity).values({
        id: newId("act"),
        workspaceId: scan.workspaceId,
        kind: "scan_finished",
        projectId: scan.projectId,
        text:
          scan.trigger === "scheduled" && dropped
            ? `Weekly Launch Check on ${project.name}: score dropped from ${previous!.score} to ${score}`
            : `Launch Check finished on ${project.name}: ${score}/100`,
      });

      // The bell: a drop on a weekly re-scan follows the "score dropped" setting, everything else "check finished".
      const href = `/app/projects/${encodeURIComponent(scan.projectId)}/check/${encodeURIComponent(scanId)}`;
      if (scan.trigger === "scheduled" && dropped) {
        await notifyMembers(tx, scan.workspaceId, { kind: "rescan_drop", event: "rescan_drop", key: `scan:${scanId}`, href, text: `${project.name}: Launch Check score dropped from ${previous!.score} to ${score}` });
      } else {
        await notifyMembers(tx, scan.workspaceId, { kind: "scan_finished", event: "scan_finished", key: `scan:${scanId}`, href, text: `Launch Check finished on ${project.name}: ${score}/100${counts.critical ? ` (${counts.critical} critical)` : ""}` });
      }

      // Weekly re-scans run while nobody is watching, so they are emailed (to members who want them).
      // Checks someone started by hand are not: that person sees the result on screen.
      if (scan.trigger === "scheduled") {
        const [schedule] = await tx.select({ alertOnDrop: rescanSchedules.alertOnDrop }).from(rescanSchedules).where(eq(rescanSchedules.projectId, scan.projectId)).limit(1);
        const base = { projectId: scan.projectId, projectName: project.name, scanId };
        if (dropped && (schedule?.alertOnDrop ?? true)) {
          const seen = new Set(before.map((f) => f.fingerprint));
          const order = ["critical", "high", "medium", "low", "info"];
          const fresh = rows.filter((f) => f.status === "open" && !seen.has(f.fingerprint)).sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
          await enqueueEmail(tx, scan.workspaceId, scanId, {
            kind: "scan_drop",
            ...base,
            before: previous!.score!,
            after: score,
            newIssues: fresh.slice(0, 5).map((f) => ({ title: f.title, severity: f.severity })),
            moreIssues: Math.max(0, fresh.length - 5),
          });
        } else {
          await enqueueEmail(tx, scan.workspaceId, scanId, { kind: "scan_report", ...base, score, previous: previous?.score ?? null, critical: counts.critical, high: counts.high });
        }
      }
    });
    if (scan.trigger === "scheduled") dispatchSoon(ctx);
  } catch (e) {
    const failed = await db
      .update(scans)
      .set({ status: "failed", error: "The check could not finish.", finishedAt: new Date() })
      .where(and(eq(scans.id, scanId), eq(scans.status, "running")))
      .returning({ id: scans.id });
    if (failed.length) await refundScan(db, scan.workspaceId);
    throw e;
  } finally {
    clearInterval(beat);
  }
}

/* ---------- Changing findings ---------- */

async function getFinding(db: Db, workspaceId: string, id: string) {
  const [f] = await db.select().from(findings).where(and(eq(findings.id, id), eq(findings.workspaceId, workspaceId))).limit(1);
  if (!f) throw notFound("Finding");
  return f;
}

/** Updates a finding, then recomputes its scan's score and the project's latest score. */
export async function setFindingStatus(db: Db, workspaceId: string, id: string, status: FindingRow["status"], reason?: string) {
  const f = await getFinding(db, workspaceId, id);
  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(findings)
      .set({ status, ignoreReason: status === "ignored" ? (reason ?? f.ignoreReason) : null, updatedAt: new Date() })
      .where(eq(findings.id, id))
      .returning();
    const all = await tx.select().from(findings).where(eq(findings.scanId, f.scanId));
    const score = scoreOf(all);
    const [scan] = await tx
      .update(scans)
      .set({ score, counts: countOpen(all), categoryScores: categoryScores(all) })
      .where(eq(scans.id, f.scanId))
      .returning();
    const [latest] = await tx
      .select({ id: scans.id })
      .from(scans)
      .where(and(eq(scans.projectId, scan!.projectId), eq(scans.status, "completed")))
      .orderBy(desc(scans.startedAt))
      .limit(1);
    if (latest?.id === scan!.id) await tx.update(projects).set({ latestScore: score }).where(eq(projects.id, scan!.projectId));
    return { finding: findingDto(updated!), scan: scanDto(scan!) };
  });
}

export async function setPublicLink(db: Db, workspaceId: string, id: string, on: boolean) {
  const s = await getRow(db, workspaceId, id);
  if (on && s.status !== "completed") throw badRequest("Only a finished Launch Check can be shared.");
  await db.update(scans).set({ publicLink: on }).where(eq(scans.id, id));
}

/**
 * The shareable report: score, counts and finding titles only. No code, files or snippets,
 * so sharing never exposes where the weak spots are.
 */
export async function publicReport(db: Db, id: string) {
  const [s] = await db.select().from(scans).where(and(eq(scans.id, id), eq(scans.publicLink, true), eq(scans.status, "completed"))).limit(1);
  if (!s) throw notFound("Report");
  const rows = await db.select().from(findings).where(eq(findings.scanId, id));
  return {
    projectName: s.projectName,
    score: s.score,
    counts: s.counts,
    categoryScores: s.categoryScores,
    checkedAt: (s.finishedAt ?? s.startedAt).toISOString(),
    findings: sortFindings(rows).map((f) => ({ severity: f.severity, category: f.category, title: f.title, status: f.status })),
  };
}
