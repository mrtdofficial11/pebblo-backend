import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { emails } from "../email/templates.ts";
import type { AppContext, UserRow } from "../../plugins/context.ts";
import { emailTokens, loginEvents, sessions, users } from "../../db/schema/index.ts";
import { badRequest, conflict, tooMany, unauthorized, forbidden } from "../../lib/errors.ts";
import { newCode, newId, newToken, safeEqual, sha256 } from "../../lib/ids.ts";
import { checkPassword, hashPassword } from "../../lib/password.ts";
import { acceptInvites, createPersonalWorkspace } from "../workspaces/bootstrap.ts";
import { issueChallenge } from "./two-factor.ts";
import { SUSPENDED } from "./messages.ts";

export interface ClientMeta {
  device: string;
  ip?: string;
}

const VERIFY_MINUTES = 30;
const RESET_MINUTES = 30;
const MAX_CODE_ATTEMPTS = 5;
const minutesFromNow = (m: number) => new Date(Date.now() + m * 60_000);

export async function createSession(ctx: AppContext, userId: string, meta: ClientMeta) {
  const token = newToken();
  const expiresAt = new Date(Date.now() + ctx.env.SESSION_DAYS * 86_400_000);
  await ctx.db.insert(sessions).values({ id: newId("ses"), userId, tokenHash: sha256(token), device: meta.device, ip: meta.ip, expiresAt });
  return { token, expiresAt };
}

async function sendVerifyCode(ctx: AppContext, user: Pick<UserRow, "id" | "email" | "name">) {
  const code = newCode();
  await ctx.db.update(emailTokens).set({ usedAt: new Date() }).where(and(eq(emailTokens.userId, user.id), eq(emailTokens.kind, "verify_email"), isNull(emailTokens.usedAt)));
  await ctx.db.insert(emailTokens).values({ id: newId("tok"), userId: user.id, kind: "verify_email", codeHash: sha256(code), expiresAt: minutesFromNow(VERIFY_MINUTES) });
  await ctx.mailer.send({ to: user.email, tag: "verify_email", ...emails.verifyCode({ name: user.name, code, minutes: VERIFY_MINUTES }) });
}

export async function signup(ctx: AppContext, input: { name: string; email: string; password: string }, meta: ClientMeta) {
  const passwordHash = await hashPassword(input.password);
  const user = await ctx.db.transaction(async (tx) => {
    const [existing] = await tx.select({ id: users.id }).from(users).where(eq(users.email, input.email)).limit(1);
    if (existing) throw conflict("An account with this email already exists. Log in instead.");
    const [created] = await tx.insert(users).values({ id: newId("usr"), email: input.email, name: input.name, passwordHash }).returning();
    await createPersonalWorkspace(tx, created!);
    await acceptInvites(tx, created!);
    return created!;
  });
  await sendVerifyCode(ctx, user);
  const session = await createSession(ctx, user.id, meta);
  await ctx.db.insert(loginEvents).values({ id: newId("log"), userId: user.id, device: meta.device, ip: meta.ip, result: "success" });
  return { user, session };
}

/**
 * Password step. With two-factor on, no session is made yet: the caller gets a challenge for the code
 * step (completeLogin in two-factor.ts), and the sign-in is logged as a success only after that.
 */
export async function login(ctx: AppContext, input: { email: string; password: string }, meta: ClientMeta) {
  const [user] = await ctx.db.select().from(users).where(eq(users.email, input.email)).limit(1);
  const ok = await checkPassword(user?.passwordHash, input.password);
  if (!user || !ok || !user.totpEnabledAt) {
    await ctx.db.insert(loginEvents).values({ id: newId("log"), userId: user?.id ?? null, device: meta.device, ip: meta.ip, result: ok ? "success" : "failed" });
  }
  if (!user || !ok) throw unauthorized("Email or password is incorrect.");
  if (user.suspendedAt) throw forbidden(SUSPENDED);
  if (user.totpEnabledAt) return { twoFactor: issueChallenge(ctx, user) } as const;
  await ctx.db.transaction((tx) => acceptInvites(tx, user));
  const session = await createSession(ctx, user.id, meta);
  return { user, session };
}

export async function logout(ctx: AppContext, sessionId: string) {
  await ctx.db.delete(sessions).where(eq(sessions.id, sessionId));
}

/** Checks a 6-digit code against the newest open token. Locks the token after 5 wrong tries. */
export async function verifyEmail(ctx: AppContext, user: UserRow, code: string) {
  if (user.emailVerified) return;
  const [tok] = await ctx.db
    .select()
    .from(emailTokens)
    .where(and(eq(emailTokens.userId, user.id), eq(emailTokens.kind, "verify_email"), isNull(emailTokens.usedAt), gt(emailTokens.expiresAt, new Date())))
    .orderBy(desc(emailTokens.createdAt))
    .limit(1);
  if (!tok) throw badRequest("That code has expired. Send a new one.");
  if (tok.attempts >= MAX_CODE_ATTEMPTS) throw tooMany("Too many wrong codes. Send a new one.");
  if (!safeEqual(tok.codeHash, sha256(code))) {
    await ctx.db.update(emailTokens).set({ attempts: tok.attempts + 1 }).where(eq(emailTokens.id, tok.id));
    throw badRequest("That code is not right. Check the email and try again.");
  }
  await ctx.db.update(emailTokens).set({ usedAt: new Date() }).where(eq(emailTokens.id, tok.id));
  await ctx.db.update(users).set({ emailVerified: true, updatedAt: new Date() }).where(eq(users.id, user.id));
}

export async function resendVerification(ctx: AppContext, user: UserRow) {
  if (!user.emailVerified) await sendVerifyCode(ctx, user);
}

/** Always succeeds, so the response never reveals whether an account exists. */
export async function requestPasswordReset(ctx: AppContext, email: string) {
  const [user] = await ctx.db.select().from(users).where(eq(users.email, email)).limit(1);
  if (!user) return;
  const token = newToken();
  await ctx.db.insert(emailTokens).values({ id: newId("tok"), userId: user.id, kind: "reset_password", codeHash: sha256(token), expiresAt: minutesFromNow(RESET_MINUTES) });
  const link = `${ctx.env.APP_ORIGIN[0]}/app/reset-password?token=${encodeURIComponent(token)}`;
  await ctx.mailer.send({ to: user.email, tag: "reset_password", ...emails.passwordReset({ name: user.name, link, minutes: RESET_MINUTES }) });
}

/** Sets a new password from an emailed token and signs out every device. */
export async function resetPassword(ctx: AppContext, token: string, password: string) {
  const [tok] = await ctx.db
    .select()
    .from(emailTokens)
    .where(and(eq(emailTokens.codeHash, sha256(token)), eq(emailTokens.kind, "reset_password"), isNull(emailTokens.usedAt), gt(emailTokens.expiresAt, new Date())))
    .limit(1);
  if (!tok) throw badRequest("This reset link has expired or was already used. Ask for a new one.");
  const passwordHash = await hashPassword(password);
  await ctx.db.transaction(async (tx) => {
    await tx.update(emailTokens).set({ usedAt: new Date() }).where(eq(emailTokens.id, tok.id));
    // The emailed link proves the address, so it also counts as verification.
    await tx.update(users).set({ passwordHash, emailVerified: true, updatedAt: new Date() }).where(eq(users.id, tok.userId));
    await tx.delete(sessions).where(eq(sessions.userId, tok.userId));
  });
}

export async function saveOnboarding(
  ctx: AppContext,
  user: UserRow,
  a: { goal: "build" | "import" | "both"; tools: string[]; country: string; currency: "INR" | "USD"; building?: string },
) {
  const [updated] = await ctx.db
    .update(users)
    .set({ currency: a.currency, onboarding: { goal: a.goal, tools: a.tools, country: a.country, building: a.building }, updatedAt: new Date() })
    .where(eq(users.id, user.id))
    .returning();
  return updated!;
}
