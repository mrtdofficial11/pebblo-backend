import { eq } from "drizzle-orm";
import { builderStates, projects, repoLinks, waitlist } from "../../db/schema/index.ts";
import { badRequest } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { AppContext } from "../../plugins/context.ts";
import { tokenFor } from "../github/service.ts";
import * as projectsService from "../projects/service.ts";
import { analyze, type ImportResult } from "./analyze.ts";
import { languageOf, readZip, type CodeFile } from "./unzip.ts";

export const IMPORT_SOURCES = ["github", "gitlab", "zip", "lovable", "bolt", "replit", "v0", "cursor", "emergent", "base44"] as const;
export type ImportSource = (typeof IMPORT_SOURCES)[number];

const projectSource = { github: "github", gitlab: "gitlab", zip: "zip", lovable: "lovable", bolt: "bolt", replit: "replit", v0: "v0", cursor: "github", emergent: "other", base44: "other" } as const;

type OnStep = (index: number, detail: string) => void;

const GITHUB_URL = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;
const GITLAB_URL = /^(?:https?:\/\/)?(?:www\.)?gitlab\.com\/((?:[\w.-]+\/)+[\w.-]+?)(?:\.git)?\/?$/i;

export function parseRepoUrl(url: string): { provider: "github" | "gitlab"; repo: string } {
  const u = url.trim();
  const gh = GITHUB_URL.exec(u);
  if (gh) return { provider: "github", repo: `${gh[1]}/${gh[2]}` };
  const gl = GITLAB_URL.exec(u);
  if (gl) return { provider: "gitlab", repo: gl[1]! };
  throw badRequest("Use a link like github.com/yourname/my-app or gitlab.com/yourteam/my-app.");
}

const prettyName = (raw: string) =>
  raw
    .replace(/\.zip$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim()
    .slice(0, 80) || "Imported app";

/** The builder document for imported code: no chat yet, the files, and the page to preview if there is one. */
function stateFor(files: CodeFile[]) {
  const page = files.find((f) => f.path === "index.html") ?? files.find((f) => f.path.endsWith("/index.html"));
  return { messages: [], files: files.map((f) => ({ ...f, language: languageOf(f.path) })), html: page?.content ?? "", versions: [] };
}

/** Downloads a repository's code at its default branch. */
async function download(ctx: AppContext, workspaceId: string, provider: "github" | "gitlab", repo: string) {
  if (provider === "github") {
    const token = await tokenFor(ctx, workspaceId);
    const info = await ctx.github.repo(repo, token);
    const sha = await ctx.github.branchSha(info.fullName, info.defaultBranch, token);
    const zip = await ctx.github.zipball(info.fullName, sha, token);
    return { info, sha, zip };
  }
  const info = await ctx.gitlab.project(repo);
  return { info, sha: null, zip: await ctx.gitlab.archive(info.fullName, info.defaultBranch) };
}

async function save(ctx: AppContext, workspaceId: string, userId: string, input: { source: ImportSource; name: string; files: CodeFile[]; link?: { provider: "github" | "gitlab"; repo: string; defaultBranch: string; commitSha: string | null; private: boolean } }) {
  const project = await projectsService.create(ctx.db, workspaceId, userId, { name: input.name, source: projectSource[input.source] });
  await ctx.db.insert(builderStates).values({ projectId: project.id, state: stateFor(input.files), revision: 1, updatedBy: userId });
  if (input.link) {
    await ctx.db.insert(repoLinks).values({ projectId: project.id, ...input.link });
    if (input.link.provider === "github") await ctx.db.update(projects).set({ github: { repo: input.link.repo, sync: "synced" } }).where(eq(projects.id, project.id));
  }
  return { ...project, ...(input.link?.provider === "github" ? { github: { repo: input.link.repo, sync: "synced" as const } } : {}) };
}

/** Steps 0-5 match the app's progress list; each sends what was found. */
async function finish(onStep: OnStep, files: ReturnType<typeof readZip>) {
  if (!files.files.length) throw badRequest("We found no code files in it. Check that it has your app's source code.");
  const { result, details } = analyze(files);
  details.forEach((d, i) => onStep(i, d));
  return result;
}

export async function importRepo(ctx: AppContext, workspaceId: string, userId: string, input: { source: ImportSource; repoUrl: string }, onStep: OnStep): Promise<{ project: unknown; result: ImportResult }> {
  const { provider, repo } = parseRepoUrl(input.repoUrl);
  if (input.source === "gitlab" ? provider !== "gitlab" : provider !== "github") throw badRequest(input.source === "gitlab" ? "Use a gitlab.com link." : "Use a github.com link.");
  await projectsService.assertRoom(ctx.db, workspaceId);
  const { info, sha, zip } = await download(ctx, workspaceId, provider, repo);
  const files = readZip(zip);
  const result = await finish(onStep, files);
  const project = await save(ctx, workspaceId, userId, {
    source: input.source,
    name: prettyName(info.fullName.split("/").pop()!),
    files: files.files,
    link: { provider, repo: info.fullName, defaultBranch: info.defaultBranch, commitSha: sha, private: info.private },
  });
  return { project, result };
}

export async function importZip(ctx: AppContext, workspaceId: string, userId: string, input: { source: ImportSource; fileName: string; data: Uint8Array }, onStep: OnStep) {
  await projectsService.assertRoom(ctx.db, workspaceId);
  const files = readZip(input.data);
  const result = await finish(onStep, files);
  const project = await save(ctx, workspaceId, userId, { source: input.source === "gitlab" || input.source === "github" ? "zip" : input.source, name: prettyName(input.fileName), files: files.files });
  return { project, result };
}

/**
 * Before a re-scan of a project imported from a repository, pull the latest code so merged fixes count.
 * Keeps the stored copy if the repository cannot be read right now. Returns whether it refreshed.
 */
export async function refreshFromRepo(ctx: AppContext, projectId: string, workspaceId: string) {
  const [link] = await ctx.db.select().from(repoLinks).where(eq(repoLinks.projectId, projectId)).limit(1);
  if (!link) return false;
  try {
    const { sha, zip } = await download(ctx, workspaceId, link.provider, link.repo);
    if (sha && sha === link.commitSha) return false;
    const files = readZip(zip).files;
    if (!files.length) return false;
    const [row] = await ctx.db.select().from(builderStates).where(eq(builderStates.projectId, projectId)).limit(1);
    const state = { ...((row?.state as object) ?? {}), ...stateFor(files), messages: (row?.state as { messages?: unknown[] })?.messages ?? [], versions: (row?.state as { versions?: unknown[] })?.versions ?? [] };
    await ctx.db.update(builderStates).set({ state, revision: (row?.revision ?? 0) + 1, updatedAt: new Date() }).where(eq(builderStates.projectId, projectId));
    await ctx.db.update(repoLinks).set({ commitSha: sha, importedAt: new Date() }).where(eq(repoLinks.projectId, projectId));
    return true;
  } catch (e) {
    ctx.log.warn({ err: e, projectId }, "Could not pull the latest code; scanning the stored copy");
    return false;
  }
}

export async function joinWaitlist(ctx: AppContext, userId: string, source: string, email: string) {
  await ctx.db.insert(waitlist).values({ id: newId("wl"), source, email: email.trim().toLowerCase(), userId });
}
