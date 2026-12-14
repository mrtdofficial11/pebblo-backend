import { and, desc, eq, inArray, ne } from "drizzle-orm";
import type { AppContext, UserRow } from "../../plugins/context.ts";
import { loginEvents, memberships, sessions, supportAttachments, users, type Appearance, type NotificationPrefs } from "../../db/schema/index.ts";
import { badRequest, conflict, notFound } from "../../lib/errors.ts";
import { checkPassword, hashPassword } from "../../lib/password.ts";
import { resendVerification } from "../auth/service.ts";
import { deleteWorkspace } from "../workspaces/service.ts";
import { emails } from "../email/templates.ts";

export const DEFAULT_PREFS: NotificationPrefs = {
  scan_finished: { inApp: true, email: true, whatsapp: false, slack: false },
  rescan_drop: { inApp: true, email: true, whatsapp: false, slack: false },
  fix_pr: { inApp: true, email: true, whatsapp: false, slack: false },
  credits_low: { inApp: true, email: true, whatsapp: false, slack: false },
  product_news: { inApp: false, email: false, whatsapp: false, slack: false },
};
export const DEFAULT_APPEARANCE: Appearance = { density: "comfortable", reducedMotion: false };

/** The frontend's `Profile` shape. */
export function profileDto(u: UserRow) {
  return {
    name: u.name,
    email: u.email,
    emailVerified: u.emailVerified,
    language: u.language,
    currency: u.currency,
    timeZone: u.timeZone,
    ...(u.avatarUrl ? { avatar: u.avatarUrl } : {}),
  };
}

export async function saveProfile(
  ctx: AppContext,
  user: UserRow,
  input: { name: string; email: string; language: "en" | "hi"; currency: "INR" | "USD"; timeZone: string; password?: string },
) {
  const { password, ...p } = input;
  const emailChanged = p.email !== user.email;
  if (emailChanged) {
    // Changing where sign-in and reset emails go hands over the account, so it needs the password, not just a session.
    if (!password) throw badRequest("Enter your current password to change your email.");
    if (!(await checkPassword(user.passwordHash, password))) throw badRequest("Your current password is not right.");
    const [taken] = await ctx.db.select({ id: users.id }).from(users).where(eq(users.email, p.email)).limit(1);
    if (taken) throw conflict("Another account already uses this email.");
  }
  const [next] = await ctx.db
    .update(users)
    .set({ ...p, ...(emailChanged ? { emailVerified: false } : {}), updatedAt: new Date() })
    .where(eq(users.id, user.id))
    .returning();
  // A new address must be confirmed before it counts as verified.
  if (emailChanged) {
    await resendVerification(ctx, next!);
    await ctx.mailer.send({ to: user.email, ...emails.emailChanged({ name: user.name, to: p.email, contact: ctx.env.SUPPORT_EMAIL }) }).catch((e) => ctx.log.warn({ err: e }, "email-change notice failed"));
  }
  return profileDto(next!);
}

/** Changes the password and signs out every other device. */
export async function changePassword(ctx: AppContext, user: UserRow, currentSessionId: string, current: string, next: string) {
  if (!(await checkPassword(user.passwordHash, current))) throw badRequest("Your current password is not right.");
  if (current === next) throw badRequest("Choose a password you have not used here before.");
  const passwordHash = await hashPassword(next);
  await ctx.db.transaction(async (tx) => {
    await tx.update(users).set({ passwordHash, updatedAt: new Date() }).where(eq(users.id, user.id));
    await tx.delete(sessions).where(and(eq(sessions.userId, user.id), ne(sessions.id, currentSessionId)));
  });
}

export async function listSessions(ctx: AppContext, userId: string, currentId: string) {
  const rows = await ctx.db.select().from(sessions).where(eq(sessions.userId, userId)).orderBy(desc(sessions.lastActiveAt));
  return rows.map((s) => ({ id: s.id, device: s.device, location: s.ip ?? "Unknown", lastActive: s.lastActiveAt.toISOString(), ...(s.id === currentId ? { current: true } : {}) }));
}

export async function signOutSession(ctx: AppContext, userId: string, sessionId: string, currentId: string) {
  if (sessionId === currentId) throw badRequest("Use Log out to end this session.");
  const gone = await ctx.db.delete(sessions).where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId))).returning({ id: sessions.id });
  if (!gone.length) throw notFound("Session");
}

export async function listLogins(ctx: AppContext, userId: string) {
  const rows = await ctx.db.select().from(loginEvents).where(eq(loginEvents.userId, userId)).orderBy(desc(loginEvents.at)).limit(20);
  return rows.map((l) => ({ id: l.id, at: l.at.toISOString(), device: l.device, location: l.ip ?? "Unknown", result: l.result }));
}

export async function savePrefs(ctx: AppContext, userId: string, prefs: NotificationPrefs) {
  await ctx.db.update(users).set({ notificationPrefs: prefs, updatedAt: new Date() }).where(eq(users.id, userId));
  return prefs;
}

export async function saveAppearance(ctx: AppContext, userId: string, a: Appearance) {
  await ctx.db.update(users).set({ appearance: a, updatedAt: new Date() }).where(eq(users.id, userId));
  return a;
}

/**
 * Deletes the account and every workspace the user owns (with its projects and billing rows).
 * Memberships in other people's workspaces go with the user. This cannot be undone.
 */
/**
 * Deletes the person and the workspaces they own (each the same way as "Delete workspace": automatic
 * renewal cancelled at the gateway, members told, invoices kept for tax records), then their support files.
 */
export async function deleteAccount(ctx: AppContext, user: UserRow) {
  const owned = await ctx.db
    .select({ id: memberships.workspaceId })
    .from(memberships)
    .where(and(eq(memberships.userId, user.id), eq(memberships.role, "owner")));
  for (const o of owned) await deleteWorkspace(ctx, o.id, user, { leaveEmpty: true });
  const files = await ctx.db.select({ key: supportAttachments.key }).from(supportAttachments).where(eq(supportAttachments.userId, user.id));
  await ctx.db.delete(users).where(eq(users.id, user.id));
  for (const f of files) await ctx.storage.delete(f.key).catch(() => undefined);
}
