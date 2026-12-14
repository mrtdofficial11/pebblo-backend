import { and, asc, desc, eq, inArray } from "drizzle-orm";
import {
  activity,
  billingDetails,
  builderStates,
  findings,
  invoices,
  loginEvents,
  memberships,
  projects,
  prompts,
  scans,
  sessions,
  subscriptions,
  supportTickets,
  workspaces,
} from "../../db/schema/index.ts";
import type { Role } from "../../db/schema/workspaces.ts";
import { zip } from "../../lib/zip.ts";
import type { AppContext, UserRow } from "../../plugins/context.ts";
import { invoiceFileName, invoicePdf } from "../billing/invoice-pdf.ts";
import { profileDto } from "./service.ts";

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
/** Folder-safe project names: "My Shop!" → "my-shop". Repeats get -2, -3... */
function slugger() {
  const seen = new Map<string, number>();
  return (name: string) => {
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "project";
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}-${n}`;
  };
}
/** Keeps exported code paths inside their folder. */
const safePath = (p: string) => p.split(/[\\/]+/).filter((s) => s && s !== "." && s !== "..").join("/");

/**
 * Everything about the person, plus the workspace they are in: projects with their code, Launch Check
 * reports, and (for owners and admins) billing details and invoice PDFs. Secrets are left out: password
 * and two-factor data, session tokens, GitHub tokens and payment tokens.
 */
export async function exportData(ctx: AppContext, user: UserRow, workspaceId: string, role: Role) {
  const files: { path: string; data: Buffer | string }[] = [];
  const add = (path: string, data: Buffer | string) => files.push({ path, data });
  const now = new Date();

  // You
  add("account/profile.json", json({
    ...profileDto(user),
    createdAt: user.createdAt,
    twoFactor: !!user.totpEnabledAt,
    onboarding: user.onboarding,
    notificationPrefs: user.notificationPrefs,
    appearance: user.appearance,
  }));
  add("account/devices.json", json(await ctx.db.select({ device: sessions.device, ip: sessions.ip, signedIn: sessions.createdAt, lastActive: sessions.lastActiveAt }).from(sessions).where(eq(sessions.userId, user.id))));
  add("account/sign-ins.json", json(await ctx.db.select({ at: loginEvents.at, device: loginEvents.device, ip: loginEvents.ip, result: loginEvents.result }).from(loginEvents).where(eq(loginEvents.userId, user.id)).orderBy(desc(loginEvents.at)).limit(1000)));
  add("account/prompts.json", json(await ctx.db.select({ text: prompts.text, at: prompts.createdAt }).from(prompts).where(eq(prompts.userId, user.id)).orderBy(desc(prompts.createdAt))));
  add("account/support-messages.json", json(await ctx.db.select({ reference: supportTickets.reference, subject: supportTickets.subject, message: supportTickets.message, sentAt: supportTickets.createdAt }).from(supportTickets).where(eq(supportTickets.userId, user.id))));

  // The workspace
  const [ws] = await ctx.db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
  const members = await ctx.db.select({ email: memberships.email, role: memberships.role, status: memberships.status, since: memberships.createdAt }).from(memberships).where(eq(memberships.workspaceId, workspaceId));
  const [sub] = await ctx.db.select({ plan: subscriptions.plan, cycle: subscriptions.cycle, currency: subscriptions.currency, status: subscriptions.status, periodStart: subscriptions.periodStart, renewsAt: subscriptions.renewsAt }).from(subscriptions).where(eq(subscriptions.workspaceId, workspaceId));
  add("workspace/workspace.json", json({ name: ws?.name, createdAt: ws?.createdAt, yourRole: role, members, plan: sub }));
  add("workspace/activity.json", json(await ctx.db.select({ at: activity.at, kind: activity.kind, text: activity.text }).from(activity).where(eq(activity.workspaceId, workspaceId)).orderBy(desc(activity.at)).limit(2000)));

  // Projects, their code and Launch Check reports
  const slug = slugger();
  const list = await ctx.db.select().from(projects).where(eq(projects.workspaceId, workspaceId)).orderBy(asc(projects.createdAt));
  const states = list.length ? await ctx.db.select().from(builderStates).where(inArray(builderStates.projectId, list.map((p) => p.id))) : [];
  const allScans = await ctx.db.select().from(scans).where(eq(scans.workspaceId, workspaceId)).orderBy(desc(scans.startedAt));
  const allFindings = await ctx.db.select().from(findings).where(eq(findings.workspaceId, workspaceId));
  for (const p of list) {
    const dir = `projects/${slug(p.name)}`;
    add(`${dir}/project.json`, json({ name: p.name, source: p.source, status: p.status, platform: p.platform, liveUrl: p.liveUrl, github: p.github?.repo, latestScore: p.latestScore, createdAt: p.createdAt, updatedAt: p.updatedAt, startedFrom: p.startedFrom }));
    const state = states.find((s) => s.projectId === p.id)?.state as { files?: { path: string; content: string }[] } | undefined;
    for (const f of state?.files ?? []) {
      const path = safePath(f.path);
      if (path && typeof f.content === "string") add(`${dir}/code/${path}`, f.content);
    }
    const reports = allScans
      .filter((s) => s.projectId === p.id)
      .map((s) => ({
        startedAt: s.startedAt,
        finishedAt: s.finishedAt,
        status: s.status,
        score: s.score,
        counts: s.counts,
        categoryScores: s.categoryScores,
        findings: allFindings
          .filter((f) => f.scanId === s.id)
          .map((f) => ({ severity: f.severity, category: f.category, title: f.title, explanation: f.explanation, why: f.why, howToFix: f.howToFix, file: f.file, line: f.line })),
      }));
    if (reports.length) add(`${dir}/launch-checks.json`, json(reports));
  }

  // Billing, for the people who can see it in the app
  if (role === "owner" || role === "admin") {
    const [details] = await ctx.db.select().from(billingDetails).where(eq(billingDetails.workspaceId, workspaceId));
    if (details) add("billing/billing-details.json", json({ ...details, workspaceId: undefined }));
    const invs = await ctx.db.select().from(invoices).where(and(eq(invoices.workspaceId, workspaceId))).orderBy(asc(invoices.createdAt));
    add("billing/invoices.json", json(invs.map((i) => ({ number: i.number, date: i.createdAt, item: i.item, amount: i.amount, tax: i.tax, total: i.total ?? i.amount + i.tax, currency: i.currency, status: i.status }))));
    for (const i of invs) add(`billing/invoices/${invoiceFileName(i.number)}`, invoicePdf(ctx.env, i, { workspace: ws?.name ?? "Workspace", email: user.email }));
  }

  add("README.txt", [
    `Pebblo data export for ${user.email}`,
    `Made ${now.toISOString()} from the workspace "${ws?.name ?? ""}".`,
    "",
    "account/    your profile, settings, devices, sign-ins, prompts and support messages",
    "workspace/  the workspace, its members, plan and activity",
    "projects/   each project: details, its code (code/) and Launch Check reports",
    role === "owner" || role === "admin" ? "billing/    billing details, the invoice list and invoice PDFs" : "billing/    not included: billing needs the owner or admin role",
    "",
    "Passwords, two-factor secrets, sign-in tokens, GitHub tokens and payment tokens are never exported.",
    "If you belong to other workspaces, switch to each one and export it too.",
    "",
  ].join("\n"));

  const day = now.toISOString().slice(0, 10);
  return { zip: zip(files.map((f) => ({ ...f, date: now }))), fileName: `pebblo-export-${day}.zip` };
}
