import { notifyMembers } from "../notifications/service.ts";
import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/client.ts";
import { activity, builderStates, findings, fixes, projects, repoLinks, scans, type FixFile } from "../../db/schema/index.ts";
import { badRequest, conflict, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { AppContext } from "../../plugins/context.ts";
import { refundAiFix, useAiFix } from "../billing/service.ts";
import { AiError, type AiFile, type FixResult } from "../builder/ai/types.ts";
import { runChecks } from "../scans/engine/index.ts";
import * as scansService from "../scans/service.ts";
import { unifiedDiff } from "./diff.ts";
import { requireToken } from "../github/service.ts";
import { assertAiAllowed } from "../workspaces/bootstrap.ts";

type FixRow = typeof fixes.$inferSelect;
type State = { files: { path: string; content: string; language?: string; changedByAi?: boolean }[]; html: string; versions: unknown[]; currentVersionId?: string; [k: string]: unknown };

/** The steps the app shows: understanding, writing, testing (our checks), ready. */
export type FixStep = 0 | 1 | 2 | 3;

/** The `GeneratedFix` shape the frontend reads. One AI fix from the allowance per fix. */
export function fixDto(f: FixRow, isImported: boolean) {
  const files = f.files ?? [];
  const first = files[0] ?? { path: "", before: "", after: "" };
  return {
    id: f.id,
    findingIds: [f.findingId],
    explanation: f.explanation ?? "",
    risk: f.risk ?? "medium",
    files: files.map((x) => x.path),
    diff: f.diff ?? "",
    credits: 1,
    status: f.status,
    ...(f.prNumber && f.prUrl ? { pullRequest: { number: f.prNumber, url: f.prUrl, status: "open" as const } } : {}),
    plan: { explanation: f.explanation ?? "", risk: f.risk ?? "medium", riskReason: f.riskReason ?? "", file: first.path, before: first.before, after: first.after, credits: 1 },
    isImported,
  };
}

/** Projects imported from GitHub get fixes as pull requests; everything else is fixed in the Pebblo copy. */
async function opensPullRequests(db: Db, projectId: string) {
  const [link] = await db.select({ provider: repoLinks.provider }).from(repoLinks).where(eq(repoLinks.projectId, projectId)).limit(1);
  return link?.provider === "github";
}

const LANG: Record<string, string> = { ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript", html: "html", css: "css", json: "json", md: "markdown", sql: "sql", toml: "toml", yml: "yaml", yaml: "yaml" };
const languageOf = (p: string) => LANG[p.split(".").pop()?.toLowerCase() ?? ""] ?? "plaintext";

async function loadState(db: Db, projectId: string) {
  const [row] = await db.select().from(builderStates).where(eq(builderStates.projectId, projectId)).limit(1);
  return row ? { state: row.state as State, revision: row.revision } : null;
}

/** The files to show the AI: the finding's file first, then the rest, within a size budget. */
function contextFiles(files: AiFile[], focus?: string, budget = 400_000): AiFile[] {
  const sorted = [...files].sort((x, y) => Number(y.path === focus) - Number(x.path === focus) || x.content.length - y.content.length);
  const out: AiFile[] = [];
  let used = 0;
  for (const f of sorted) {
    if (/(^|\/)(node_modules|dist|build)\//.test(f.path) || /\.(lock|lockb)$|package-lock\.json$/.test(f.path)) continue;
    if (used + f.content.length > budget && f.path !== focus) continue;
    out.push(f);
    used += f.content.length;
  }
  return out;
}

/**
 * Our "testing" step: re-run the Launch Check rules on the changed code. The finding must be gone,
 * and no new critical or high finding may appear. Returns a reason when the fix fails.
 */
async function verify(files: AiFile[], changed: AiFile[], fingerprint: string, platform: "web" | "pwa"): Promise<string | null> {
  const before = await runChecks({ files, platform });
  const patched = new Map(files.map((f) => [f.path, f.content]));
  for (const c of changed) patched.set(c.path, c.content);
  const after = await runChecks({ files: [...patched].map(([path, content]) => ({ path, content })), platform });
  if (after.some((f) => f.fingerprint === fingerprint)) return "The problem is still there after the change.";
  const known = new Set(before.map((f) => f.fingerprint));
  const added = after.find((f) => !known.has(f.fingerprint) && (f.severity === "critical" || f.severity === "high"));
  return added ? `The change adds a new problem: ${added.title}.` : null;
}

export async function generate(ctx: AppContext, workspaceId: string, findingId: string, userId: string, signal: AbortSignal, onStep: (s: FixStep) => void) {
  const { db } = ctx;
  const [finding] = await db.select().from(findings).where(and(eq(findings.id, findingId), eq(findings.workspaceId, workspaceId))).limit(1);
  if (!finding) throw notFound("Finding");
  if (finding.status !== "open") throw badRequest("This finding is already fixed or ignored.");
  const [scan] = await db.select().from(scans).where(eq(scans.id, finding.scanId)).limit(1);
  const [project] = await db.select().from(projects).where(eq(projects.id, scan!.projectId)).limit(1);
  if (!project) throw notFound("Project");
  const loaded = await loadState(db, project.id);
  const files: AiFile[] = (loaded?.state.files ?? []).map((f) => ({ path: f.path, content: f.content }));
  if (!files.length) throw badRequest("There is no code for this project on Pebblo yet, so there is nothing to fix.");

  await assertAiAllowed(db, workspaceId);
  await useAiFix(db, workspaceId);
  const id = newId("fix");
  await db.insert(fixes).values({ id, workspaceId, projectId: project.id, scanId: scan!.id, findingId, createdBy: userId });
  onStep(0);

  try {
    let result: FixResult | undefined;
    let note: string | undefined;
    // One retry: if our checks reject the first attempt, the AI gets the reason and tries once more.
    for (let attempt = 0; attempt < 2; attempt++) {
      const proposal = await ctx.ai.fix({
        finding: { ruleKey: finding.ruleKey, severity: finding.severity, title: finding.title, explanation: finding.explanation, why: finding.why, howToFix: finding.howToFix, ...(finding.file ? { file: finding.file } : {}), ...(finding.line ? { line: finding.line } : {}) },
        projectName: project.name,
        files: contextFiles(files, finding.file ?? undefined),
        allPaths: files.map((f) => f.path),
        ...(note ? { retryNote: note } : {}),
        onWriting: () => onStep(1),
        signal,
      });
      onStep(2);
      const changed = proposal.files.filter((c) => files.find((f) => f.path === c.path)?.content !== c.content);
      note = changed.length ? (await verify(files, changed, finding.fingerprint, project.platform)) ?? undefined : "The proposed fix did not change any file.";
      if (!note) {
        result = { ...proposal, files: changed };
        break;
      }
    }
    if (!result) throw new AiError("bad_output", `Our checks did not pass, so we stopped. ${note}`);

    const fileRows: FixFile[] = result.files.map((c) => ({ path: c.path, before: files.find((f) => f.path === c.path)?.content ?? "", after: c.content }));
    const [row] = await db
      .update(fixes)
      .set({
        status: "ready",
        explanation: result.explanation,
        risk: result.risk,
        riskReason: result.riskReason,
        files: fileRows,
        diff: fileRows.map((f) => unifiedDiff(f.path, f.before, f.after)).join("\n"),
        model: result.model,
        ...(result.usage ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens } : {}),
      })
      .where(eq(fixes.id, id))
      .returning();
    onStep(3);
    return fixDto(row!, await opensPullRequests(db, project.id));
  } catch (e) {
    await refundAiFix(db, workspaceId);
    await db.update(fixes).set({ status: "failed", error: e instanceof Error ? e.message.slice(0, 500) : String(e) }).where(eq(fixes.id, id));
    throw e;
  }
}

/**
 * Applies a ready fix to the builder workspace as a new version, then marks the finding fixed.
 * Refuses if any file changed since the fix was written.
 */
export async function apply(ctx: AppContext, workspaceId: string, fixId: string, userId: string) {
  const { db } = ctx;
  const [fix] = await db.select().from(fixes).where(and(eq(fixes.id, fixId), eq(fixes.workspaceId, workspaceId))).limit(1);
  if (!fix) throw notFound("Fix");
  if (fix.status === "applied") return { versionId: fix.versionId! };
  if (fix.status !== "ready") throw badRequest("This fix is not ready to apply.");
  const loaded = await loadState(db, fix.projectId);
  if (!loaded) throw notFound("Builder workspace");
  const [finding] = await db.select({ title: findings.title }).from(findings).where(eq(findings.id, fix.findingId)).limit(1);

  const state = structuredClone(loaded.state);
  for (const change of fix.files ?? []) {
    const current = state.files.find((f) => f.path === change.path);
    if ((current?.content ?? "") !== change.before) throw conflict("The code changed since this fix was written. Generate a new fix.");
    if (current) Object.assign(current, { content: change.after, changedByAi: true });
    else state.files.push({ path: change.path, content: change.after, language: languageOf(change.path), changedByAi: true });
    // The preview shows index.html directly for template and blank pages.
    if (change.path === "index.html" && state.html === change.before) state.html = change.after;
  }
  const versionId = newId("v");
  const now = new Date().toISOString();
  state.versions = [
    { id: versionId, kind: "ai", label: "AI edit", summary: `AI fix: ${finding?.title ?? "Launch Check finding"}`, author: "Pebblo AI", createdAt: now, snapshot: { files: state.files, html: state.html } },
    ...state.versions,
  ];
  state.currentVersionId = versionId;

  // Save only if nobody saved the builder in between (optimistic check on the revision).
  const saved = await db
    .update(builderStates)
    .set({ state, revision: loaded.revision + 1, updatedBy: userId, updatedAt: new Date() })
    .where(and(eq(builderStates.projectId, fix.projectId), eq(builderStates.revision, loaded.revision)))
    .returning({ projectId: builderStates.projectId });
  if (!saved.length) throw conflict("The project was saved by someone else just now. Try applying the fix again.");

  await db.update(fixes).set({ status: "applied", versionId, appliedAt: new Date() }).where(eq(fixes.id, fix.id));
  await scansService.setFindingStatus(db, workspaceId, fix.findingId, "fixed");
  return { versionId };
}

/**
 * Opens a ready fix as a pull request on the project's GitHub repository: a new branch from the
 * default branch, one commit per changed file, then the pull request. Refuses if a file changed on
 * GitHub since the code was imported, so the pull request never undoes newer work.
 */
export async function openPullRequest(ctx: AppContext, workspaceId: string, fixId: string, actorId?: string) {
  const { db } = ctx;
  const [fix] = await db.select().from(fixes).where(and(eq(fixes.id, fixId), eq(fixes.workspaceId, workspaceId))).limit(1);
  if (!fix) throw notFound("Fix");
  if (fix.status === "pr_opened" && fix.prNumber && fix.prUrl) return { number: fix.prNumber, url: fix.prUrl, status: "open" as const };
  if (fix.status !== "ready") throw badRequest("This fix is not ready.");
  const [link] = await db.select().from(repoLinks).where(eq(repoLinks.projectId, fix.projectId)).limit(1);
  if (link?.provider !== "github") throw badRequest("This project is not linked to a GitHub repository.");
  const token = await requireToken(ctx, workspaceId);
  const [finding] = await db.select().from(findings).where(eq(findings.id, fix.findingId)).limit(1);

  const base = link.defaultBranch;
  const baseSha = await ctx.github.branchSha(link.repo, base, token);
  const current = new Map<string, { sha: string } | null>();
  for (const f of fix.files ?? []) {
    const remote = await ctx.github.file(link.repo, f.path, baseSha, token);
    if ((remote?.content ?? "") !== f.before) throw conflict(`${f.path} changed on GitHub since your last import. Run a new Launch Check to pull the latest code, then fix again.`);
    current.set(f.path, remote ? { sha: remote.sha } : null);
  }

  const branch = `pebblo/fix-${fix.id.replace(/^fix_/, "").slice(0, 12)}`;
  const title = `Fix: ${finding?.title ?? "Launch Check finding"}`;
  await ctx.github.createBranch(link.repo, branch, baseSha, token);
  for (const f of fix.files ?? []) await ctx.github.putFile(link.repo, f.path, f.after, `${title} (${f.path})`, branch, current.get(f.path)?.sha, token);
  const body = [
    `**${finding?.title ?? "Launch Check finding"}** (${finding?.severity ?? "unknown"} severity)`,
    "",
    fix.explanation ?? "",
    "",
    `Risk: ${fix.risk ?? "medium"}. ${fix.riskReason ?? ""}`,
    "",
    "Written by Pebblo AI and checked against the Launch Check rules. Please review before merging.",
  ].join("\n");
  const pr = await ctx.github.createPull(link.repo, { title, head: branch, base, body }, token);

  await db.update(fixes).set({ status: "pr_opened", prNumber: pr.number, prUrl: pr.url }).where(eq(fixes.id, fix.id));
  await scansService.setFindingStatus(db, workspaceId, fix.findingId, "fixed");
  const [project] = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, fix.projectId)).limit(1);
  await db.insert(activity).values({ id: newId("act"), workspaceId, kind: "fix_pr_opened", text: `Pull request #${pr.number} opened on ${project?.name ?? link.repo}: ${title}`, projectId: fix.projectId });
  // The person who opened it sees it on screen; the rest of the team gets it in the bell.
  await notifyMembers(db, workspaceId, {
    kind: "fix_pr",
    event: "fix_pr",
    key: `fix_pr:${fix.id}`,
    href: `/app/projects/${encodeURIComponent(fix.projectId)}`,
    text: `Fix pull request #${pr.number} opened on ${project?.name ?? link.repo}: ${title}`,
    ...(actorId ? { except: actorId } : {}),
  });
  return { ...pr, status: "open" as const };
}
